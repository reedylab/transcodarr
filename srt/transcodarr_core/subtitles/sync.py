"""Per-title audio references and confidence-aware subtitle alignment."""
from __future__ import annotations

import logging
import math
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import srt
import webrtcvad

# ffsubsync represents one second as 100 speech decisions. Keep its original
# 48 kHz downmix and aggressive WebRTC detector for the first pass.
_HZ = 100
_SAMPLE_RATE = 48000
_FRAME_BYTES = 2 * _SAMPLE_RATE // _HZ


def _speech_track(video: str, mode: int) -> np.ndarray:
    """Stream mono PCM. Only the 10 ms decisions are kept in memory."""
    detector = webrtcvad.Vad(mode)
    frames = bytearray()
    cmd = [
        "ffmpeg", "-nostdin", "-v", "error", "-i", video, "-map", "0:a:0",
        "-af", "aresample=async=1", "-ac", "1", "-ar", str(_SAMPLE_RATE),
        "-f", "s16le", "-",
    ]
    with subprocess.Popen(cmd, stdout=subprocess.PIPE) as proc:
        while chunk := proc.stdout.read(_FRAME_BYTES * 1000):
            for i in range(0, len(chunk) - _FRAME_BYTES + 1, _FRAME_BYTES):
                frames.append(detector.is_speech(chunk[i:i + _FRAME_BYTES], _SAMPLE_RATE))
        if proc.wait() != 0 or not frames:
            raise ValueError("Could not decode the first audio stream")
    return np.frombuffer(frames, dtype=np.uint8)


def _consistent_timing(speech: np.ndarray, path: Path, max_offset: float) -> bool:
    """Check for local peaks near zero. Dense music can score well by chance."""
    cues = np.zeros(len(speech), dtype=np.uint8)
    for cue in srt.parse(path.read_text(encoding="utf-8-sig", errors="replace")):
        start = max(0, round(cue.start.total_seconds() * _HZ))
        end = max(0, round(cue.end.total_seconds() * _HZ))
        cues[start:end] = 1

    matches = 0
    for audio, sub in zip(np.array_split(speech, 5), np.array_split(cues, 5)):
        # Mean centering prevents a nearly constant stream from dominating.
        x = audio - audio.mean()
        y = sub - sub.mean()
        norm = len(x) * x.std() * y.std()
        radius = min(10 * _HZ, len(x) // 4)
        if not norm or not radius:
            continue
        n = 1 << (2 * len(x) - 1).bit_length()
        cross = np.fft.rfft(x, n) * np.fft.rfft(y, n).conj()
        corr = np.fft.irfft(cross, n)
        window = np.concatenate((corr[-radius:], corr[:radius + 1])) / norm
        peak = int(window.argmax())
        lag = abs(peak - radius) / _HZ
        # Require a distinct peak over the surrounding +/-10 s baseline.
        if lag < max_offset and window[peak] - np.median(window) >= 0.04:
            matches += 1
    logging.info("[SUBCHECK] Fallback timing matches in %d/5 sections", matches)
    return matches >= 3


def _align(reference: Path, source: Path, output: Path) -> tuple[float, float] | None:
    """A zero CLI exit status can still mean that ffsubsync rejected the fit."""
    from ffsubsync import ffsubsync

    args = ffsubsync.make_parser().parse_args([str(reference), "-i", str(source), "-o", str(output)])
    result = ffsubsync.run(args)
    offset = result.get("offset_seconds")
    scale = result.get("framerate_scale_factor")
    logging.info("[SUBCHECK] %s offset=%s scale=%s success=%s",
                 reference.stem, offset, scale, result.get("sync_was_successful"))
    if (result.get("retval") != 0 or not result.get("sync_was_successful")
            or offset is None or scale is None or not math.isfinite(offset)
            or not math.isfinite(scale) or scale <= 0
            or not output.is_file() or not output.stat().st_size):
        return None
    return offset, scale


class SyncSession:
    """Reuse private speech tracks for all local and fetched candidates in one job."""

    def __init__(self, video_path: str, directory: Path):
        self.video = video_path
        self.directory = directory
        self.tracks: dict[int, Path | None] = {}

    def reference(self, mode: int) -> Path | None:
        if mode not in self.tracks:
            self.tracks[mode] = None
            track = _speech_track(self.video, mode)
            logging.info("[SUBCHECK] WebRTC mode %d detected speech in %.1f%% of audio",
                         mode, track.mean() * 100)
            if track.any() and not track.all():
                path = self.directory / f"mode-{mode}.npz"
                np.savez_compressed(path, speech=track)
                self.tracks[mode] = path
        return self.tracks[mode]

    def align(self, source: Path, *, max_offset: float, max_retries: int,
              min_improvement: float) -> tuple[Path, float] | None:
        for mode in (3, 1):
            reference = self.reference(mode)
            if reference is None:
                continue
            # Always restart from the original if the first detector failed.
            current = source
            previous_error = math.inf
            for attempt in range(max_retries + 1):
                output = self.directory / f"trial-{mode}-{attempt}.srt"
                output.unlink(missing_ok=True)
                fit = _align(reference, current, output)
                if fit is None:
                    break
                offset, scale = fit
                error = abs(offset)
                # A small intercept alone cannot rule out progressive drift.
                if error < max_offset and math.isclose(scale, 1.0):
                    if mode == 1:
                        with np.load(reference) as data:
                            if not _consistent_timing(data["speech"], current, max_offset):
                                break
                    return current, error
                if previous_error - error < min_improvement:
                    break
                previous_error, current = error, output
        return None


def save_correction(chosen: Path, source: Path, output_dir: str | None) -> str:
    """Keep only the validated result, without overwriting a sidecar."""
    if chosen == source:
        return str(source)
    with tempfile.NamedTemporaryFile(dir=output_dir or source.parent, prefix=source.stem + ".",
                                     suffix=".synced.srt", delete=False) as dest:
        try:
            with chosen.open("rb") as src:
                shutil.copyfileobj(src, dest)
        except Exception:
            Path(dest.name).unlink(missing_ok=True)
            raise
    return dest.name


# Standalone helpers remain available to callers outside the movie picker.
def ffsubsync_offset_seconds(video_path, srt_path):
    with tempfile.TemporaryDirectory() as tmp:
        session = SyncSession(video_path, Path(tmp))
        reference = session.reference(3)
        fit = _align(reference, Path(srt_path), Path(tmp) / "probe.srt") if reference else None
        return fit[0] if fit else None


def try_autosync_until_ok(video_path: str, srt_path: str, *, max_offset: float,
                          max_retries: int, min_improvement: float) -> tuple[bool, float, str]:
    if srt_path and Path(srt_path).is_file():
        with tempfile.TemporaryDirectory() as tmp:
            session = SyncSession(video_path, Path(tmp))
            fit = session.align(Path(srt_path), max_offset=max_offset, max_retries=max_retries,
                                min_improvement=min_improvement)
            if fit:
                chosen, error = fit
                return True, error, save_correction(chosen, Path(srt_path), None)
    return False, math.inf, srt_path


def try_autosync_sub(video_path, srt_path):
    ok, _, result = try_autosync_until_ok(video_path, srt_path, max_offset=0.5,
                                          max_retries=1, min_improvement=0.5)
    return result if ok else None
