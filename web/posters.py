"""Small library images and non-blocking poster discovery for pending media."""
import logging
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from threading import BoundedSemaphore, Lock, Thread
from time import monotonic
from urllib.parse import quote

from PIL import Image, ImageOps

from transcodarr_core.posters import ensure_poster


_SIZES = {"row": (128, 192), "tile": (384, 576)}
_decoders = BoundedSemaphore(2)


@lru_cache(maxsize=512)
def poster_thumbnail(path: Path, size: str, version: str) -> bytes:
    """Cache compressed bytes only. The file version is part of the cache key."""
    bounds = _SIZES[size]
    with _decoders:
        try:
            with Image.open(path, formats=("JPEG", "PNG", "WEBP", "GIF")) as source:
                if source.width * source.height > 32_000_000:
                    raise ValueError("Poster exceeds thumbnail pixel limit")
                source.draft("RGB", bounds)
                source.thumbnail(bounds, Image.Resampling.LANCZOS)
                image = ImageOps.exif_transpose(source).convert("RGB")
                output = BytesIO()
                image.save(output, format="JPEG", quality=82)
                return output.getvalue()
        except Image.DecompressionBombError as exc:
            raise ValueError("Poster exceeds thumbnail pixel limit") from exc


# REST, stream refreshes and multiple episodes can all request the same poster.
# Limit provider traffic and retry failed lookups only after a cooldown.
_lock = Lock()
_in_progress: set[Path] = set()
_retry_after: dict[Path, float] = {}


def _download(folder: Path, kind: str, meta: dict) -> None:
    try:
        ensure_poster(str(folder), kind=kind, meta=meta, create_dir=False)
    except Exception:
        logging.debug("Pending poster lookup failed", exc_info=True)
    finally:
        with _lock:
            _in_progress.discard(folder)
            _retry_after[folder] = monotonic() + 300
            if len(_retry_after) > 1024:
                _retry_after.pop(next(iter(_retry_after)))


def pending_poster_url(root: Path, folder: Path, kind: str, meta: dict) -> str | None:
    """Return available art immediately. A later scan picks up a completed download."""
    path = folder / "poster.jpg"
    try:
        relative = path.relative_to(root)
    except ValueError:
        return None
    if path.is_file():
        return f"/api/media/poster/watch/{quote(str(relative), safe='/')}"
    if not any(meta.values()):
        return None
    with _lock:
        if len(_in_progress) >= 2 or folder in _in_progress or _retry_after.get(folder, 0) > monotonic():
            return None
        _in_progress.add(folder)
    Thread(target=_download, args=(folder, kind, meta), daemon=True, name="pending-poster").start()
    return None
