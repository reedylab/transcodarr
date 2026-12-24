"""Subtitle selection regressions. No network, database, GPU or video required."""
from datetime import timedelta
from pathlib import Path
from unittest.mock import Mock

import numpy as np
import pytest
import srt

from transcodarr_core.subtitles import select, sync


def _fixture(tmp_path, shift=0):
    """A minute of irregular cues, with matching audio activity at 100 Hz."""
    rng = np.random.default_rng(451)
    speech = np.zeros(6000, dtype=np.uint8)
    cues = []
    for start in range(250, 5650, 300):
        start += int(rng.integers(0, 90))
        end = start + int(rng.integers(70, 200))
        speech[start:end] = 1
        cues.append(srt.Subtitle(
            index=len(cues) + 1, start=timedelta(seconds=start / 100 + shift),
            end=timedelta(seconds=end / 100 + shift), content="This is a test cue.",
        ))
    original = tmp_path / "Movie.en.srt"
    original.write_text(srt.compose(cues))
    return original, speech


def _pick(path, initial=None, retries=2):
    return select.pick_working_sub(
        str(path.parent / "Movie.mp4"), initial, max_offset=0.5,
        max_retries=retries, min_improvement=0.5, output_dir=str(path.parent),
    )


@pytest.fixture(autouse=True)
def isolated_picker(monkeypatch):
    monkeypatch.setattr(select, "MIN_SRT_SIZE_KB", 0)
    monkeypatch.setattr(select, "_ffmpeg_dry_mux_ok", lambda *args: True)
    monkeypatch.setattr(select, "_is_tv_episode", lambda *args: False)
    monkeypatch.setattr(select, "get_duration_seconds", lambda _: 60)
    monkeypatch.setattr(select, "fetch_extra_subs", Mock(return_value=[]))


def test_failed_trials_cannot_crowd_out_original(tmp_path, monkeypatch):
    original, speech = _fixture(tmp_path)
    for i in range(12):
        stale = tmp_path / ("Movie.en" + ".synced" * (i + 1) + ".srt")
        stale.write_text("stale")
    (tmp_path / "Movie.en.ffsubsync_probe.srt").write_text("stale")
    assert select.list_local_subtitle_candidates(str(tmp_path / "Movie.mp4")) == [str(original)]
    extract = Mock(return_value=speech)
    monkeypatch.setattr(sync, "_speech_track", extract)
    assert _pick(original, str(stale)) == str(original)
    assert extract.call_count == 1
    select.fetch_extra_subs.assert_not_called()


def test_negative_fit_with_small_offset_restarts_from_original(tmp_path, monkeypatch):
    original, speech = _fixture(tmp_path)
    extract = Mock(side_effect=[1 - speech, speech])
    monkeypatch.setattr(sync, "_speech_track", extract)
    from ffsubsync import ffsubsync
    run = ffsubsync.run

    def weak_primary(args):
        if Path(args.reference).stem == "mode-3":
            Path(args.srtout).write_text("untrusted output")
            return dict(retval=0, sync_was_successful=False, offset_seconds=0.06,
                        framerate_scale_factor=1.0)
        assert args.srtin == [str(original)]
        return run(args)

    monkeypatch.setattr(ffsubsync, "run", weak_primary)
    assert _pick(original) == str(original)
    assert [c.args[1] for c in extract.call_args_list] == [3, 1]
    assert list(tmp_path.iterdir()) == [original]


def test_real_shift_is_corrected_once_then_reprobed(tmp_path, monkeypatch):
    original, speech = _fixture(tmp_path, shift=1.5)
    before = original.read_bytes()
    extract = Mock(return_value=speech)
    monkeypatch.setattr(sync, "_speech_track", extract)
    chosen = Path(_pick(original))
    assert chosen != original
    assert original.read_bytes() == before
    first_cue = next(srt.parse(chosen.read_text()))
    assert first_cue.start.total_seconds() == pytest.approx(np.argmax(speech) / 100, abs=0.02)
    assert extract.call_count == 1
    assert sorted(tmp_path.iterdir()) == sorted([original, chosen])


def test_fallback_rejects_local_drift_and_flat_signal(tmp_path):
    original, speech = _fixture(tmp_path)
    assert sync._consistent_timing(speech, original, 0.5)
    assert not sync._consistent_timing(np.ones_like(speech), original, 0.5)
    # The first two sections agree, but most of the file is a second late.
    speech[2400:] = np.roll(speech[2400:], 100)
    assert not sync._consistent_timing(speech, original, 0.5)


def test_rejected_retries_leave_no_sidecars_or_repeat_decoding(tmp_path, monkeypatch):
    original, speech = _fixture(tmp_path)
    other = tmp_path / "Movie.en2.srt"
    other.write_text(original.read_text().replace("test cue", "second cue"))
    extract = Mock(return_value=speech)
    monkeypatch.setattr(sync, "_speech_track", extract)
    # Oscillating frame rates must fail even if each offset looks fine.
    def bad_rate(ref, src, out):
        out.write_bytes(src.read_bytes())
        return 0.01, 0.96
    align = Mock(side_effect=bad_rate)
    monkeypatch.setattr(sync, "_align", align)
    select.fetch_extra_subs.return_value = [str(original)]
    assert _pick(original) is None
    assert sorted(tmp_path.iterdir()) == sorted([original, other])
    assert [c.args[1] for c in extract.call_args_list] == [3, 1]
    assert align.call_count == 8  # 2 sources, 2 modes, stop on no improvement


def test_rejected_sanity_check_does_not_publish_correction(tmp_path, monkeypatch):
    original, speech = _fixture(tmp_path, shift=1)
    monkeypatch.setattr(sync, "_speech_track", lambda *_: speech)
    monkeypatch.setattr(select, "srt_basic_sanity", lambda *_: (False, {"reason": "missing_end"}))
    assert _pick(original) is None
    assert list(tmp_path.iterdir()) == [original]
