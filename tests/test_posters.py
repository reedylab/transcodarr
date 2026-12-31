from io import BytesIO
from threading import Event

import pytest
from PIL import Image

from web import posters


@pytest.mark.parametrize("prefix,setting", [
    ("", "OUTPUT_FOLDER"), ("watch/", "WATCH_FOLDER"), ("temp/", "MEDIA_TEMP_FOLDER"),
])
def test_poster_variants_and_revalidation(client, tmp_path, monkeypatch, prefix, setting):
    monkeypatch.setattr(client.app.state.settings, setting, str(tmp_path))
    folder = tmp_path / "Film & TV"
    folder.mkdir()
    path = folder / "poster.jpg"
    Image.new("RGB", (1000, 1500), "red").save(path)
    original = path.read_bytes()
    url = f"/api/media/poster/{prefix}Film%20%26%20TV/poster.jpg"
    assert client.get(url).content == original

    row = client.get(url + "?thumb=row")
    tile = client.get(url + "?thumb=tile")
    assert row.headers["content-type"] == "image/jpeg"
    assert "private" in row.headers["cache-control"]
    assert Image.open(BytesIO(row.content)).size == (128, 192)
    assert Image.open(BytesIO(tile.content)).size == (384, 576)
    assert len(row.content) < len(tile.content) < len(original)
    assert row.headers["etag"] != tile.headers["etag"]
    assert path.read_bytes() == original

    hits = posters.poster_thumbnail.cache_info().hits
    assert client.get(url + "?thumb=row").content == row.content
    assert posters.poster_thumbnail.cache_info().hits == hits + 1
    headers = {"If-None-Match": row.headers["etag"]}
    assert client.get(url + "?thumb=row", headers=headers).status_code == 304
    Image.new("RGB", (40, 60), "blue").save(path)
    changed = client.get(url + "?thumb=row", headers=headers)
    assert changed.status_code == 200
    assert changed.headers["etag"] != row.headers["etag"]
    assert Image.open(BytesIO(changed.content)).size == (40, 60)
    path.unlink()
    assert client.get(url + "?thumb=row").status_code == 404


def test_poster_rejects_invalid_size_bad_image_and_escape(client, tmp_path, monkeypatch):
    root = tmp_path / "library"
    root.mkdir()
    monkeypatch.setattr(client.app.state.settings, "OUTPUT_FOLDER", str(root))
    url = "/api/media/poster/poster.jpg"
    path = root / "poster.jpg"
    path.write_bytes(b"invalid")
    assert client.get(url + "?thumb=huge").status_code == 422
    assert client.get(url + "?thumb=tile").status_code == 404
    path.unlink()
    outside = tmp_path / "poster.jpg"
    Image.new("RGB", (20, 30)).save(outside)
    path.symlink_to(outside)
    assert client.get(url + "?thumb=row").status_code == 403
    assert client.get(url).status_code == 403


def test_pending_poster_is_nonblocking_and_shared_between_episodes(tmp_path, monkeypatch):
    folder = tmp_path / "A Show"
    folder.mkdir()
    started, release, finished = Event(), Event(), Event()
    calls = []

    def fetch(dest, **kwargs):
        calls.append((dest, kwargs["kind"]))
        started.set()
        if release.wait(3):
            (folder / "poster.jpg").write_bytes(b"saved")
        finished.set()

    monkeypatch.setattr(posters, "ensure_poster", fetch)
    args = (tmp_path, folder, "tv", {"sonarr_series_id": 123})
    try:
        assert posters.pending_poster_url(*args) is None
        assert started.wait(1) and not finished.is_set()
        assert posters.pending_poster_url(*args) is None
    finally:
        release.set()
    assert finished.wait(1)
    assert posters.pending_poster_url(*args) == "/api/media/poster/watch/A%20Show/poster.jpg"
    assert calls == [(str(folder), "tv")]


def test_pending_poster_does_not_recreate_moved_folder_or_overwrite(tmp_path, monkeypatch):
    from transcodarr_core import posters as provider

    monkeypatch.setattr(provider, "get_setting", lambda key: "mock" if key == "OMDB_API_KEY" else None)
    monkeypatch.setattr(provider, "_get_json", lambda *a, **kw: {"Poster": "test"})
    monkeypatch.setattr(provider, "_get_img", lambda *a: b"download")
    folder = tmp_path / "moved"
    options = dict(kind="movie", meta={"imdb_id": "tt123"}, create_dir=False)
    assert provider.ensure_poster(str(folder), **options) is None
    assert not folder.exists()
    folder.mkdir()
    (folder / "poster.jpg").write_bytes(b"another worker")
    provider.ensure_poster(str(folder), **options)
    assert (folder / "poster.jpg").read_bytes() == b"another worker"
