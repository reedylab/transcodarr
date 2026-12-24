# srt/transcodarr_core/subtitles/select.py
from __future__ import annotations
import hashlib, logging, os, re, subprocess, tempfile
from pathlib import Path
from typing import List, Optional, Tuple

from .fetch import fetch_extra_subs
from .sync import SyncSession, save_correction
from ..ffmpeg.probe import get_duration_seconds
from ..meta import load_unified_meta
from ..subtitles.sanitize import sanitize_for_movtext

# -------------------------------------------------------------------
# Basic SRT timestamp sanity
# -------------------------------------------------------------------
_TS = re.compile(
    r"(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2}),(\d{3})"
)

def _ts_to_sec(h, m, s, ms) -> float:
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000.0

def srt_basic_sanity(srt_path: str, video_seconds: float):
    """
    Fast sanity checks on SRT timing vs video length.
    Returns (ok: bool, info: dict)
    """
    first_start = None
    last_end = 0.0
    total_on = 0.0
    n = 0
    prev_end = -1.0
    monotonic = True
    try:
        with open(srt_path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                m = _TS.search(line)
                if not m:
                    continue
                s_h, s_m, s_s, s_ms, e_h, e_m, e_s, e_ms = m.groups()
                s = _ts_to_sec(s_h, s_m, s_s, s_ms)
                e = _ts_to_sec(e_h, e_m, e_s, e_ms)
                if s < 0 or e < 0 or e <= s or (
                    video_seconds and (s > video_seconds or e > video_seconds + 2.0)
                ):
                    monotonic = False
                total_on += max(0.0, e - s)
                if first_start is None or s < first_start:
                    first_start = s
                if e > last_end:
                    last_end = e
                if prev_end > e:
                    monotonic = False
                prev_end = e
                n += 1
    except Exception as ex:
        return False, {"error": f"read_fail:{ex}"}

    if not n or not video_seconds or video_seconds <= 0:
        return False, {
            "error": "no_cues_or_bad_video_len",
            "n_cues": n,
            "video_seconds": video_seconds,
        }

    coverage = total_on / video_seconds
    head_gap = (first_start or 0.0)
    tail_gap = max(0.0, video_seconds - last_end)

    info = {
        "n_cues": n,
        "coverage": round(coverage, 3),
        "first_start_s": round(first_start or 0.0, 2),
        "last_end_s": round(last_end, 2),
        "head_gap_s": round(head_gap, 2),
        "tail_gap_s": round(tail_gap, 2),
        "monotonic": monotonic,
    }

    # Soft-accept long-credit gaps when overall coverage is reasonable
    long_credit_cap = max(600.0, 0.10 * video_seconds)  # 10 min or 20% of film, whichever larger

    if not monotonic:
        return False, {**info, "reason": "non_monotonic_or_out_of_bounds"}
    if coverage < 0.12:
        return False, {**info, "reason": "low_coverage"}
    if head_gap > 300:
        return False, {**info, "reason": "missing_beginning"}
    if tail_gap > long_credit_cap:
        return False, {**info, "reason": "missing_end"}  # large gap and low coverage → reject
    if video_seconds >= 5400 and n < 150:
        return False, {**info, "reason": "too_few_cues"}

    return True, info

MIN_SRT_SIZE_KB = int(os.getenv("MIN_SRT_SIZE_KB", "5"))  # 1..10 typical

# -------------------------------------------------------------------
# Episode helpers: parse from name; fall back to unified meta
# -------------------------------------------------------------------
_EP_PATTERNS = [
    re.compile(r"[Ss](\d{1,2})[ ._-]?[Ee](\d{1,3})"),  # S01E02 / S1E2 / S01-E02
    re.compile(r"\b(\d{1,2})[xX](\d{1,3})\b"),         # 1x02 / 01x002
]

def _parse_season_episode(text: str) -> Optional[Tuple[int, int]]:
    name = os.path.basename(text)
    for rx in _EP_PATTERNS:
        m = rx.search(name)
        if m:
            s, e = m.groups()
            try:
                return int(s), int(e)
            except Exception:
                pass
    return None

def _episode_key_from_meta(video_path: str) -> Optional[Tuple[int, int]]:
    """
    Prefer *.meta.json sidecar; else use filename.
    """
    meta = load_unified_meta(video_path) or {}
    if (meta.get("kind") or "").lower() == "episode":
        season = meta.get("season")
        eps = meta.get("episodes") or []
        ep = eps[0] if isinstance(eps, list) and eps else None
        if isinstance(season, int) and isinstance(ep, int):
            return season, ep
    return _parse_season_episode(video_path)

def _is_tv_episode(video_path: str) -> bool:
    meta = load_unified_meta(video_path) or {}
    if (meta.get("kind") or "").lower() == "episode":
        return True
    return _parse_season_episode(video_path) is not None

def _same_episode(video_path: str, srt_path: str) -> bool:
    """
    True if the SRT filename (or inference) matches the video's episode key.
    Movies (no ep key) return True to avoid filtering.
    """
    v_key = _episode_key_from_meta(video_path)
    if not v_key:
        return True  # treat as movie
    s_key = _parse_season_episode(srt_path)
    return bool(s_key and s_key == v_key)

# -------------------------------------------------------------------
# Candidate quality gates
# -------------------------------------------------------------------
def _ffmpeg_dry_mux_ok(video_path, srt_path):
    safe = sanitize_for_movtext(srt_path)
    cmd = [
        "ffmpeg","-v","error","-nostdin","-y",
        "-i", video_path,
        "-sub_charenc","UTF-8","-i", safe,
        "-map","0:v:0","-map","0:a:0?","-map","1:0",
        "-c:v","copy","-c:a","copy","-c:s","mov_text",
        "-t","5","-f","mp4","-movflags","frag_keyframe+empty_moov",
        "/dev/null"
    ]
    try:
        return subprocess.run(cmd, capture_output=True).returncode == 0
    finally:
        Path(safe).unlink(missing_ok=True)

def _generated_srt(path: Path) -> bool:
    return path.name.lower().endswith((".synced.srt", ".ffsubsync_probe.srt"))


def _score_srt_name(srt: Path, video_stem: str) -> float:
    n = srt.name.lower()
    kb = max(0, srt.stat().st_size // 1024)
    if kb < MIN_SRT_SIZE_KB:
        return -999  # hard-reject tiny stubs

    # Legacy retries left rejected outputs next to their inputs.
    if _generated_srt(srt):
        return -999

    score = 0.0
    if re.search(r"\b(eng|english|en)\b", n): score += 3
    if re.search(r"\b(cc|sdh)\b", n):        score += 2
    if "forced" in n:                         score -= 2

    if n.startswith(video_stem.lower()):      score += 1
    score += min(kb / 50.0, 2.0)              # gentle size bonus (<= +2)

    return score

# -------------------------------------------------------------------
# Pickers
# -------------------------------------------------------------------
def find_subtitle_file(file_path: str) -> Optional[str]:
    """
    Choose the best SRT in the same folder as the video.
    Returns path (str) or None.
    """
    v = Path(file_path)
    folder = v.parent
    cands = list(folder.glob("*.srt"))
    if not cands:
        return None

    # TV: restrict to same-episode SRTs
    if _is_tv_episode(file_path):
        before = len(cands)
        cands = [p for p in cands if _same_episode(file_path, str(p))]
        if not cands:
            logging.info("[SRT PICK] %d local SRTs found, none matched episode %s", before, _episode_key_from_meta(file_path))
            return None

    scored = sorted(
        ((p, _score_srt_name(p, v.stem)) for p in cands),
        key=lambda t: (-t[1], t[0].name.casefold()),
    )
    scored = [t for t in scored if t[1] > -500]
    if not scored:
        return None

    for p, _ in scored[:3]:
        if _ffmpeg_dry_mux_ok(str(v), str(p)):
            logging.info(f"[SRT PICK] Selected: {p.name}")
            return str(p)

    logging.warning("[SRT PICK] No suitable subtitle candidate found.")
    return None

def list_local_subtitle_candidates(
    file_path: str,
    limit: int = 10,
    quick_verify_top_k: int = 5,
) -> List[str]:
    """
    Return an ordered list of local .srt candidates in the same folder as the video.
    """
    v = Path(file_path)
    folder = v.parent
    cands = list(folder.glob("*.srt"))
    if not cands:
        return []

    # TV: restrict to same-episode SRTs up front
    if _is_tv_episode(file_path):
        before = len(cands)
        cands = [p for p in cands if _same_episode(file_path, str(p))]
        if not cands:
            logging.info("[SRT PICK] %d local SRTs found, none matched episode %s", before, _episode_key_from_meta(file_path))
            return []

    scored = sorted(
        ((p, _score_srt_name(p, v.stem)) for p in cands),
        key=lambda t: (-t[1], t[0].name.casefold()),
    )
    scored = [t for t in scored if t[1] > -500]
    if not scored:
        return []

    # Quick parseability check for the top K
    verified: List[str] = []
    top = scored[:quick_verify_top_k]
    rest = scored[quick_verify_top_k:]

    for p, _ in top:
        if _ffmpeg_dry_mux_ok(str(v), str(p)):
            verified.append(str(p))
        else:
            logging.info(f"[SRT PICK] Dropped (dry-mux failed): {p.name}")

    verified.extend(str(p) for p, _ in rest)

    out = verified[:limit]
    if out:
        logging.info("[SRT PICK] Local candidates (best-first): %s", ", ".join(Path(x).name for x in out))
    else:
        logging.info("[SRT PICK] No local candidates survived scoring/verification")
    return out

def pick_working_sub(
    video_path: str,
    initial_srt: Optional[str],
    *,
    max_offset: float,
    max_retries: int,
    min_improvement: float,
    meta_override: dict | None = None,
    output_dir: str | None = None,
) -> Optional[str]:
    """Try originals before fetching, sharing audio analysis across candidates."""
    def candidates():
        if initial_srt and os.path.isfile(initial_srt):
            yield initial_srt
        yield from list_local_subtitle_candidates(video_path, limit=10, quick_verify_top_k=5)

        logging.info("[SUBPICK] Local candidates exhausted — trying Subliminal providers...")
        try:
            extras = fetch_extra_subs(video_path, lang="en", max_downloads=5,
                                      meta_override=meta_override) or []
        except Exception as exc:
            logging.warning("[SUBPICK] Subliminal fetch failed: %s", exc)
            return
        is_tv = _is_tv_episode(video_path)
        for extra in extras:
            if not is_tv or _same_episode(video_path, extra):
                yield extra

    duration = get_duration_seconds(video_path)
    seen = set()
    with tempfile.TemporaryDirectory(prefix="transcodarr-sync-") as tmp:
        session = SyncSession(video_path, Path(tmp))
        for candidate in candidates():
            source = Path(candidate)
            if _generated_srt(source):
                continue
            try:
                # A provider may overwrite the same path with a different version.
                digest = hashlib.sha256(source.read_bytes()).digest()
                if digest in seen:
                    continue
                seen.add(digest)
                logging.info("[SUBPICK] Testing candidate: %s", source.name)
                fit = session.align(source, max_offset=max_offset, max_retries=max_retries,
                                    min_improvement=min_improvement)
                if fit is None:
                    logging.warning("[SUBPICK] Alignment failed for %s", source.name)
                    continue

                chosen, error = fit
                ok, meta = srt_basic_sanity(chosen, duration)
                if not ok:
                    logging.warning("[SUBSANITY] Rejected %s: %s", source.name, meta)
                    continue
                result = save_correction(chosen, source, output_dir)
                logging.info("[SUBPICK] Accepted %s (residual %.3fs)", source.name, error)
                return result
            except Exception:
                logging.exception("[SUBPICK] Could not validate %s", source.name)

    logging.warning("[SUBPICK] All candidates (local + fetched) failed alignment and/or sanity.")
    return None
