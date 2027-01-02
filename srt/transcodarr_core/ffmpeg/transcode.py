# src/transcodarr_core/ffmpeg/transcode.py
from __future__ import annotations
import os, subprocess, logging, contextlib, json
from dataclasses import dataclass
from ..config import Settings, get_setting
from ..ffmpeg.probe import get_duration_seconds, ffprobe_json, detect_hdr, has_mastering_display
from ..ffmpeg.limits import backend_of_cmd, hw_slot
from ..subtitles.sanitize import sanitize_for_movtext

@dataclass
class Progress:
    percent: float
    seconds: float
    message: str

def format_progress_bar(percent, length=30):
    filled = int(length * percent)
    return "[" + "█" * filled + "░" * (length - filled) + "]"

def bytes_to_gb(bytes_val: int | float) -> float:
    return float(bytes_val) / (1024 ** 3)

# ───────────────────── codec dispatch ─────────────────────

_VIDEO_ENCODER = {
    "h264": "libx264",
    "h265": "libx265",
    "hevc": "libx265",
    "vp9":  "libvpx-vp9",
    "av1":  "libsvtav1",
}

# Hardware encoders per backend. Only codecs we can actually drive are listed —
# capability detection still has the final say per host (a GPU may ship the
# encoder but not the encode entrypoint, e.g. VP9 on Gen9.5).
_HW_VIDEO_ENCODER = {
    "qsv":   {"h264": "h264_qsv",   "h265": "hevc_qsv",   "hevc": "hevc_qsv"},
    "vaapi": {"h264": "h264_vaapi", "h265": "hevc_vaapi", "hevc": "hevc_vaapi"},
    "nvenc": {"h264": "h264_nvenc", "h265": "hevc_nvenc", "hevc": "hevc_nvenc"},
}

# Quality knob per backend. All are ~0-51 quantizer scales like x264's CRF, so the
# configured number carries over unscaled — but a hardware encoder at a given QP
# is generally less efficient than x264 at the same CRF, so expect to spend a few
# points to match software quality.
_HW_QUALITY_FLAG = {"qsv": "-global_quality", "vaapi": "-qp", "nvenc": "-cq"}

# HDR->SDR tonemapping. This is a FILTER, not an encoder setting: it can run on
# the CPU or the GPU independently of where the encode happens. Measured on a
# UHD 630 (3s 1080p HDR10, tonemap+encode): software zscale+hable 8.03s,
# tonemap_vaapi 2.09s, tonemap_opencl 3.27s.
#
# The tonemapper must emit frames the encoder can consume, which constrains the
# pairings: tonemap_vaapi produces VAAPI surfaces and pairs with h264_vaapi;
# OpenCL maps back to VAAPI. QSV/NVENC would need extra hwmap plumbing, so they
# use the software tonemap and still get a hardware *encode* — the CPU-tonemap +
# GPU-encode combination is a real win on its own and works everywhere.
_TONEMAP_BACKENDS = {"vaapi", "opencl"}

# x264-style preset names -> NVENC p-levels (p1 fastest .. p7 slowest).
_NVENC_PRESET_MAP = {
    "ultrafast": "p1", "superfast": "p1", "veryfast": "p2", "faster": "p3",
    "fast": "p4", "medium": "p4", "slow": "p5", "slower": "p6", "veryslow": "p7",
}

# QSV accepts x264-style preset names but has no ultrafast/superfast.
_QSV_PRESET_MAP = {"ultrafast": "veryfast", "superfast": "veryfast"}

_AUDIO_ENCODER = {
    "aac":  "aac",
    "ac3":  "ac3",
    "eac3": "eac3",
    "flac": "flac",
    "opus": "libopus",
}

# SVT-AV1 uses numeric presets (0=slowest/best, 13=fastest). Map our x264-style names.
_SVTAV1_PRESET_MAP = {
    "ultrafast": "12", "superfast": "11", "veryfast": "10", "faster": "9",
    "fast": "8", "medium": "6", "slow": "4", "slower": "3", "veryslow": "2",
}

# libvpx-vp9 uses -cpu-used (0=slowest, 5=fastest).
_VP9_CPU_USED_MAP = {
    "ultrafast": "5", "superfast": "5", "veryfast": "4", "faster": "4",
    "fast": "3", "medium": "2", "slow": "1", "slower": "0", "veryslow": "0",
}


def _video_encoder_args(codec: str, preset: str, profile: str, crf: str, threads: str) -> list[str]:
    """Build per-codec video encoder args. Silently drops params that don't apply."""
    codec = (codec or "h264").lower()
    encoder = _VIDEO_ENCODER.get(codec, "libx264")
    args: list[str] = ["-c:v", encoder]

    if codec == "h264":
        if threads:
            args += ["-x264-params", f"threads={threads}"]
        if preset:
            args += ["-preset", preset]
        if profile:
            args += ["-profile:v", profile]
        if crf:
            args += ["-crf", crf]
    elif codec in ("h265", "hevc"):
        if threads:
            args += ["-x265-params", f"pools={threads}"]
        if preset:
            args += ["-preset", preset]
        if crf:
            args += ["-crf", crf]
    elif codec == "vp9":
        cpu_used = _VP9_CPU_USED_MAP.get((preset or "fast").lower(), "2")
        if threads:
            args += ["-threads", threads]
        if crf:
            args += ["-b:v", "0", "-crf", crf]
        args += ["-cpu-used", cpu_used, "-row-mt", "1"]
    elif codec == "av1":
        svt_preset = _SVTAV1_PRESET_MAP.get((preset or "fast").lower(), "8")
        args += ["-preset", svt_preset]
        if crf:
            args += ["-crf", crf, "-b:v", "0"]
        if threads:
            args += ["-svtav1-params", f"lp={threads}"]
    else:
        if preset:
            args += ["-preset", preset]
        if crf:
            args += ["-crf", crf]

    return args


def _resolve_backend(requested: str | None, codec: str, hdr_action: str,
                     file_path: str) -> tuple[str, str | None]:
    """Pick the encode backend, returning (backend, device).

    Always degrades to software rather than failing a job: an unavailable GPU,
    an unsupported codec, or a failed probe costs speed, not the transcode.
    """
    backend = (requested or "software").lower()
    if backend in ("", "software", "sw", "none"):
        return "software", None

    name = os.path.basename(file_path)

    # HDR passthrough needs 10-bit hardware surfaces end-to-end; not wired up, so
    # it stays on software. Tonemapping no longer forces software — the tonemap
    # filter runs on CPU or GPU and the encode is offloaded either way.
    if hdr_action == "passthrough":
        logging.info("[HW] %s: HDR passthrough not supported on %s yet — using software",
                     name, backend)
        return "software", None

    if backend not in _HW_VIDEO_ENCODER:
        logging.warning("[HW] unknown backend %r — using software", backend)
        return "software", None
    if codec not in _HW_VIDEO_ENCODER[backend]:
        logging.info("[HW] %s: %s has no %s encoder — using software", name, backend, codec)
        return "software", None

    try:
        from .capabilities import get_backend
        info = get_backend(backend)
    except Exception as e:
        logging.warning("[HW] capability probe failed (%s) — using software", e)
        return "software", None

    if not info or not info.get("available"):
        logging.warning("[HW] %s unavailable (%s) — using software",
                        backend, (info or {}).get("reason"))
        return "software", None
    if codec not in info.get("encoders", {}):
        logging.warning("[HW] %s cannot encode %s on this host — using software", backend, codec)
        return "software", None

    return backend, info.get("device")


def _resolve_tonemap(requested: str | None, backend: str, file_path: str) -> str:
    """
    Pick where HDR->SDR tonemapping runs: "software" | "vaapi".

    Never fails a job — anything unusable falls back to the software chain, which
    still pairs with a hardware encode.
    """
    want = (requested or "auto").lower()
    name = os.path.basename(file_path)

    if want in ("", "software", "sw"):
        return "software"

    if backend != "vaapi":
        # Only a VAAPI encoder consumes tonemap_vaapi's surfaces directly; QSV and
        # NVENC would need hwmap plumbing that isn't wired up.
        if want != "auto":
            logging.info("[TONEMAP] %s: GPU tonemap needs a vaapi encode (backend=%s) — "
                         "using software tonemap with hardware encode", name, backend)
        return "software"

    # tonemap_vaapi is ~4x faster than OpenCL here but hard-fails on sources with
    # no HDR10 mastering-display metadata; OpenCL handles those. So the file
    # decides, not just the host.
    has_md = has_mastering_display(file_path)

    if want == "vaapi":
        if _tonemap_usable("vaapi") and has_md:
            return "vaapi"
        logging.info("[TONEMAP] %s: vaapi tonemap unusable (%s) — using software", name,
                     "no mastering-display metadata" if _tonemap_usable("vaapi") else "unavailable")
        return "software"

    if want == "opencl":
        if _tonemap_usable("opencl"):
            return "opencl"
        logging.info("[TONEMAP] %s: opencl tonemap unavailable — using software", name)
        return "software"

    # auto: fastest first, then whatever still works for this file.
    if has_md and _tonemap_usable("vaapi"):
        return "vaapi"
    if _tonemap_usable("opencl"):
        if not has_md:
            logging.info("[TONEMAP] %s: no mastering-display metadata — using opencl "
                         "(tonemap_vaapi requires it)", name)
        return "opencl"
    logging.info("[TONEMAP] %s: no usable GPU tonemapper — using software", name)
    return "software"


def _tonemap_usable(method: str) -> bool:
    """Whether this host can actually run the given GPU tonemapper."""
    try:
        from .capabilities import detect_capabilities
        caps = detect_capabilities()
    except Exception:
        return False
    if not caps.get("hardware_available"):
        return False
    return method in (caps.get("tonemappers") or [])


def _tonemap_device_args(method: str, device: str | None) -> list[str]:
    """
    Extra device init a GPU tonemapper needs, ahead of -i.

    VAAPI reuses the encoder's own -vaapi_device. OpenCL derives from a VAAPI
    parent so frames can hwmap back for the encoder, and that VAAPI device also
    serves h264_vaapi — so these args replace the encoder's own device init.
    """
    if method == "opencl" and device:
        return ["-init_hw_device", f"vaapi=va:{device}",
                "-init_hw_device", "opencl=ocl@va", "-filter_hw_device", "ocl"]
    return []


def _tonemap_filters(method: str) -> list[str]:
    """
    The tonemap chain itself. Input is software frames; output is GPU surfaces the
    VAAPI encoder can consume.
    """
    if method == "vaapi":
        # Self-tagging: emits bt709 primaries/transfer without extra output flags.
        return ["format=p010", "hwupload",
                "tonemap_vaapi=format=nv12:matrix=bt709:primaries=bt709:transfer=bt709"]
    if method == "opencl":
        # hwupload lands straight on the OpenCL device (-filter_hw_device ocl);
        # an extra hwmap=derive_device=opencl here double-maps and breaks it.
        # hable matches the software chain's operator. Unlike tonemap_vaapi this
        # does NOT tag its output — the caller must force bt709.
        return ["format=p010", "hwupload",
                "tonemap_opencl=tonemap=hable:desat=0:format=nv12",
                "hwmap=derive_device=vaapi:reverse=1"]
    return []


def _hw_device_args(backend: str, device: str | None) -> list[str]:
    """Hardware device init. Must precede -i, and is empty for software."""
    if backend == "vaapi" and device:
        return ["-vaapi_device", device]
    if backend == "qsv":
        if device:
            # Pin QSV to a specific render node via a VAAPI parent — a bare
            # "qsv=hw" grabs an arbitrary GPU on multi-GPU hosts.
            return ["-init_hw_device", f"vaapi=va:{device}",
                    "-init_hw_device", "qsv=hw@va", "-filter_hw_device", "hw"]
        return ["-init_hw_device", "qsv=hw", "-filter_hw_device", "hw"]
    return []


def _hw_upload_filters(backend: str) -> list[str]:
    """Filters that move frames onto the GPU. NVENC takes software frames directly."""
    if backend == "vaapi":
        return ["format=nv12", "hwupload"]
    if backend == "qsv":
        return ["format=nv12", "hwupload=extra_hw_frames=64"]
    return []


# Source codec (ffprobe codec_name) -> the QSV decoder to request explicitly. QSV
# HW decode needs the decoder named (unlike VAAPI's generic -hwaccel).
_QSV_DECODER = {
    "h264": "h264_qsv", "hevc": "hevc_qsv", "vp9": "vp9_qsv",
    "mpeg2video": "mpeg2_qsv", "vc1": "vc1_qsv", "av1": "av1_qsv",
}


def _hw_decodable(backend: str, source_codec: str) -> bool:
    """Whether `backend` can hardware-decode `source_codec` on this host.

    Gated on the driver's actual decode (VLD) list — a UHD 630 decodes H.264/HEVC/
    VP9/MPEG-2/VC1 but not AV1, and feeding an undecodable source to -hwaccel fails
    outright rather than falling back.
    """
    if backend not in ("vaapi", "qsv", "nvenc") or not source_codec:
        return False
    try:
        from .capabilities import get_backend
        info = get_backend(backend)
    except Exception:
        return False
    if not info or not info.get("available"):
        return False
    if backend == "qsv" and source_codec not in _QSV_DECODER:
        return False
    return source_codec in (info.get("decode_codecs") or [])


def _hw_decode_args(backend: str, source_codec: str, device: str | None) -> list[str]:
    """Pre-input args to decode on the GPU. Empty = software decode (current path)."""
    if backend == "vaapi" and device:
        return ["-hwaccel", "vaapi", "-hwaccel_output_format", "vaapi", "-vaapi_device", device]
    if backend == "qsv" and device:
        dec = _QSV_DECODER.get(source_codec)
        if not dec:
            return []
        return ["-init_hw_device", f"vaapi=va:{device}", "-init_hw_device", "qsv=hw@va",
                "-filter_hw_device", "hw", "-c:v", dec]
    if backend == "nvenc":
        return ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]
    return []


def _even(n: float) -> int:
    """Round to the nearest even integer (H.264/HEVC need even dimensions)."""
    return int(round(n / 2)) * 2


def _gpu_scale_filter(backend: str, resolution: str, src_w: int, src_h: int) -> str:
    """
    GPU scaling filter for the full-decode pipeline, or "" for no scaling.

    Mirrors the CPU path's aspect-preserving 1080p_max / explicit-WxH / source
    behaviour. QSV's vpp_qsv rejects auto width (w=-1), so the width is computed
    from the source aspect ratio; VAAPI/NVENC accept -2.
    """
    res = (resolution or "").lower()
    if res == "source":
        return ""
    if res == "1080p_max":
        if src_h and src_h <= 1080:
            return ""  # already <=1080p, no downscale
        target_h = 1080
        target_w = _even(src_w * 1080 / src_h) if src_h else 1920
    else:
        try:
            w, h = res.split("x")
            target_w, target_h = int(w), int(h)
        except (ValueError, AttributeError):
            return ""

    if backend == "vaapi":
        return f"scale_vaapi=w={target_w}:h={target_h}:format=nv12"
    if backend == "qsv":
        return f"vpp_qsv=w={target_w}:h={target_h}"
    if backend == "nvenc":
        return f"scale_cuda=w={target_w}:h={target_h}"
    return ""


def _use_full_gpu_decode(enc_backend: str, hdr_action: str, tonemap_method: str,
                         source_codec: str, pix_fmt: str) -> bool:
    """
    Whether to decode on the GPU and keep frames there through encode — the big win
    (measured ~4x faster, far less CPU), but only when the whole chain can consume
    GPU surfaces.

    Anything else uses the existing path (CPU decode -> scale -> hwupload -> HW
    encode), which stays correct and is the fallback, not a regression.
    """
    if enc_backend not in ("vaapi", "qsv", "nvenc"):
        return False
    if not _hw_decodable(enc_backend, source_codec):
        return False
    if hdr_action == "passthrough":
        return False  # encode is software anyway
    if hdr_action == "tonemap":
        # Only the VA-API GPU tonemap keeps everything on the device; QSV/OpenCL
        # tonemap can't cleanly consume/feed the decode surfaces, so those decode
        # on the CPU.
        return enc_backend == "vaapi" and tonemap_method == "vaapi"
    # SDR. QSV's vpp 10->8 handling isn't wired up, so 10-bit SDR uses the CPU path.
    if enc_backend == "qsv" and "10" in (pix_fmt or ""):
        return False
    return True


def _full_gpu_filters(enc_backend: str, hdr_action: str, resolution: str,
                      src_w: int, src_h: int, is_10bit: bool) -> list[str]:
    """Filter chain for the full-decode pipeline. Frames are already GPU surfaces
    (from -hwaccel decode), so there's no hwupload and no software format pass."""
    vf: list[str] = []
    if hdr_action == "tonemap":  # VA-API only; outputs nv12
        vf.append("tonemap_vaapi=format=nv12:matrix=bt709:primaries=bt709:transfer=bt709")
    gpu_scale = _gpu_scale_filter(enc_backend, resolution, src_w, src_h)
    if gpu_scale:
        vf.append(gpu_scale)
    elif enc_backend == "vaapi" and is_10bit and hdr_action != "tonemap":
        # 10-bit SDR with no scaling still needs a 10->8 pass for h264_vaapi.
        vf.append("scale_vaapi=format=nv12")
    return vf


def _hw_video_encoder_args(codec: str, backend: str, preset: str, profile: str,
                           quality: str) -> list[str]:
    """Build hardware video encoder args, mirroring _video_encoder_args' shape."""
    encoder = _HW_VIDEO_ENCODER[backend][codec]
    args: list[str] = ["-c:v", encoder]

    if preset:
        if backend == "qsv":
            args += ["-preset", _QSV_PRESET_MAP.get(preset.lower(), preset)]
        elif backend == "nvenc":
            args += ["-preset", _NVENC_PRESET_MAP.get(preset.lower(), "p4")]
        # VAAPI has no preset knob (it exposes -compression_level instead).

    # Match the software path: profile is only meaningful for h264 here.
    if profile and codec == "h264":
        args += ["-profile:v", profile]

    if quality:
        args += [_HW_QUALITY_FLAG[backend], quality]

    return args


def _audio_encoder_args(codec: str, bitrate: str, channels: str) -> list[str]:
    """Build per-codec audio encoder args. FLAC is lossless so bitrate is skipped."""
    codec = (codec or "aac").lower()
    encoder = _AUDIO_ENCODER.get(codec, "aac")
    args: list[str] = ["-c:a", encoder]
    if channels:
        args += ["-ac", channels]
    if codec == "flac":
        args += ["-compression_level", "5"]
    elif bitrate:
        args += ["-b:a", bitrate]
    return args


def _settings_reader(overrides):
    def read(key, default):
        if overrides and key in overrides:
            return overrides[key]
        return get_setting(key, default)
    return read


def _audio_output_args(read, preserve_layout):
    if read("AUDIO_STREAM_MODE", "encode") == "copy":
        return ["-c:a", "copy"]
    args = []
    if read("TARGET_AUDIO_NORMALIZE", "true").lower() != "false":
        args += ["-af", "loudnorm=I=-14:TP=-1:LRA=11"]
    channels = "" if preserve_layout else read("TARGET_AUDIO_CHANNELS", "6")
    return args + _audio_encoder_args(read("TARGET_AUDIO_CODEC", "aac"),
                                      read("TARGET_AUDIO_BITRATE", "448k"), channels)


def _resolve_hdr_action(hdr_mode: str, video_codec: str) -> str:
    """Return 'tonemap', 'passthrough', or 'none'.

    Auto mode tonemaps only for 8-bit-only codecs (h264) to prevent the
    classic HDR-on-SDR-pipeline grey-washout bug. For AV1/HEVC/VP9 we keep
    HDR so the player can render BT.2020+PQ properly.
    """
    mode = (hdr_mode or "auto").lower()
    codec = (video_codec or "h264").lower()
    if mode == "tonemap":
        return "tonemap"
    if mode == "passthrough":
        return "passthrough"
    return "tonemap" if codec == "h264" else "passthrough"

def _mkv_streams(path):
    """Only claim preservation for the simple MKV layout we can verify."""
    streams = ffprobe_json(path).get("streams", [])
    if (sum(s["codec_type"] == "video" for s in streams) != 1
            or not any(s["codec_type"] == "audio" for s in streams)
            or any(s["codec_type"] not in ("video", "audio", "subtitle", "attachment")
                   or (s["codec_type"] == "subtitle" and s["codec_name"] not in ("subrip", "ass", "hdmv_pgs_subtitle"))
                   for s in streams)):
        raise ValueError("Unsupported MKV tracks or failed probe. Keeping the source.")
    return [s for kind in ("audio", "subtitle") for s in streams if s["codec_type"] == kind]


def _srt_digest(path, index):
    # Compare normalized cues including timing. A different aligned subtitle
    # is an addition, never a replacement for an embedded track.
    import hashlib
    import tempfile
    with tempfile.TemporaryFile() as cues:
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-copyts", "-i", path,
                        "-map", f"0:s:{index}", "-f", "srt", "-"],
                       stdout=cues, check=True, timeout=120)
        if not cues.tell():
            raise ValueError("Missing subtitle cues")
        cues.seek(0)
        digest = hashlib.sha256()
        for chunk in iter(lambda: cues.read(65536), b""):
            digest.update(chunk)
        return digest.digest()


def _extra_srt(path, streams, chosen):
    if not chosen:
        return False
    selected = _srt_digest(chosen, 0)
    embedded = [s for s in streams if s["codec_type"] == "subtitle"]
    return all(_srt_digest(path, i) != selected for i, s in enumerate(embedded)
               if s["codec_name"] != "hdmv_pgs_subtitle")


def _dispositions(stream):
    return sorted(flag for flag, value in stream["disposition"].items() if value)


def _mkv_maps(path, streams, chosen):
    args = ["-copyts", "-xerror"]
    # A command preview with no input file cannot inspect tags or deduplicate cues.
    extra = bool(chosen) if streams is None else _extra_srt(path, streams, chosen)
    if extra:
        args += ["-i", chosen]
    args += ["-map", "0:v:0", "-map", "0:a", "-map", "0:s?", "-c:s", "srt"]
    for i, stream in enumerate(streams or (), 1):
        if stream["codec_type"] == "subtitle":
            # Keep graphics, styling and text in their native formats.
            args += [f"-c:{i}", "copy"]
        # Output stream zero is video. Preserve per-track identity explicitly
        # even though global metadata copying is disabled.
        for tag in ("language", "title"):
            value = stream.get("tags", {}).get(tag)
            if value:
                args += [f"-metadata:s:{i}", f"{tag}={value}"]
        args += [f"-disposition:{i}", "+".join(_dispositions(stream)) or "0"]
    if extra:
        args += ["-map", "1:s:0"]
        if streams is not None:
            args += [f"-disposition:{len(streams)+1}", "0"]
    # Map attached fonts last, so the extra sidecar index is unchanged.
    args += ["-map", "0:t?", "-c:t", "copy"]
    if streams is not None:
        attachments = [s for s in ffprobe_json(path)["streams"] if s["codec_type"] == "attachment"]
        for i, att in enumerate(attachments):
            for tag in ("filename", "mimetype"):
                args += [f"-metadata:s:t:{i}", f"{tag}={att['tags'][tag]}"]
    return args


def _styles(path):
    rows = json.loads(subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_streams", "-show_data_hash", "sha256",
         "-of", "json", path], timeout=60))["streams"]
    values = []
    for s in rows:
        if s["codec_type"] == "attachment" or s.get("codec_name") == "ass":
            tags = s.get("tags", {})
            values.append((s["codec_type"], s["extradata_hash"],
                           tags.get("filename"), tags.get("mimetype")))
    return values


def _track_hashes(path, maps, audio_args=()):
    # Hash each compressed stream separately. A repeated dub with the right
    # tags and channel count must still fail before the input is removed.
    import hashlib
    import re
    output = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-xerror", "-nostdin", "-copyts", "-i", path,
         *maps, "-c", "copy", *audio_args, "-f", "streamhash", "-hash", "sha256", "-"],
        text=True, timeout=900)
    tracks = []
    for i, line in enumerate(output.splitlines()):
        match = re.fullmatch(fr"{i},([as]),SHA256=([a-f0-9]{{64}})", line)
        if not match or match[2] == hashlib.sha256(b"").hexdigest():
            raise ValueError("Missing MKV packet data")
        tracks.append(match.groups())
    return tracks


def _portable_maps(path, sidecar):
    streams = ffprobe_json(path)["streams"]
    if any(s["codec_type"] not in ("video", "audio", "subtitle") or
           (s["codec_type"] == "subtitle" and s["codec_name"] not in ("mov_text", "subrip"))
           for s in streams) or sum(s["codec_type"] == "video" for s in streams) != 1:
        raise ValueError("Cannot preserve these tracks in this container. Try MKV.")
    args = ["-copyts", "-xerror"]
    extra = _extra_srt(path, streams, sidecar)
    if extra:
        args += ["-sub_charenc", "UTF-8", "-i", sidecar]
    args += ["-map", "0:v:0", "-map", "0:a", "-map", "0:s?"]
    for kind, spec in (("audio", "a"), ("subtitle", "s")):
        rows = [s for s in streams if s["codec_type"] == kind]
        for i, stream in enumerate(rows):
            lang = stream.get("tags", {}).get("language", "und")
            args += [f"-metadata:s:{spec}:{i}", f"language={lang}",
                     f"-disposition:{spec}:{i}", "+".join(_dispositions(stream)) or "0"]
    if extra:
        args += ["-map", "1:s:0"]
    return args


def verify_portable_output(source, output, chosen, settings):
    def tracks(path, kind):
        return [s for s in ffprobe_json(path)["streams"] if s["codec_type"] == kind]

    def identity(stream):
        return (stream.get("channels"), stream.get("channel_layout"),
                stream.get("tags", {}).get("language", "und"), _dispositions(stream))

    args = _audio_output_args(_settings_reader(settings), preserve_layout=True)
    audio = tracks(source, "audio")
    if not audio or list(map(identity, audio)) != list(map(identity, tracks(output, "audio"))):
        return False
    mapping = ["-map", "0:a"]
    reference_args = () if args == ["-c:a", "copy"] else [*args, "-flags:a", "+global_header"]
    if _track_hashes(source, mapping, reference_args) != _track_hashes(output, mapping):
        return False
    subs, result = tracks(source, "subtitle"), tracks(output, "subtitle")
    extra = _extra_srt(source, subs, chosen)
    if len(result) != len(subs) + int(extra):
        return False
    for i, sub in enumerate(subs):
        if identity(sub) != identity(result[i]) or _srt_digest(source, i) != _srt_digest(output, i):
            return False
    return not extra or _srt_digest(chosen, 0) == _srt_digest(output, len(subs))


def verify_mkv_copy(source, output, chosen):
    return verify_mkv_output(source, output, chosen, {"AUDIO_STREAM_MODE": "copy"})


def verify_mkv_output(source, output, chosen, settings_override=None):
    audio_args = _audio_output_args(_settings_reader(settings_override), preserve_layout=True)
    copying = audio_args == ["-c:a", "copy"]
    before, after = _mkv_streams(source), _mkv_streams(output)
    extra = _extra_srt(source, before, chosen)
    if len(after) != len(before) + int(extra):
        return False

    def identity(stream):
        tags = stream.get("tags", {})
        audio = stream["codec_type"] == "audio"
        codec = stream["codec_name"] if copying or not audio else None
        return (stream["codec_type"], codec, stream["channels"] if audio else None,
                stream.get("channel_layout"),
                tags.get("language", "und"), tags.get("title"), _dispositions(stream))

    if any(identity(a) != identity(b) for a, b in zip(before, after)):
        return False
    maps = ["-map", "0:a", "-map", "0:s?"]
    # Independently encode each mapped source track with the same audio settings
    # and Matroska's global-header convention. Compare against packets actually muxed.
    reference_args = () if copying else [*audio_args, "-flags:a", "+global_header"]
    expected = _track_hashes(source, maps, reference_args)
    if len(expected) != len(before):
        return False
    subtitle_count = sum(s["codec_type"] == "subtitle" for s in before)
    if _styles(source) != _styles(output):
        return False
    for i, sub in enumerate(before[len(before)-subtitle_count:]):
        if sub["codec_name"] != "hdmv_pgs_subtitle" and _srt_digest(source, i) != _srt_digest(output, i):
            return False
    if extra:
        if (after[-1]["codec_type"] != "subtitle" or _dispositions(after[-1])
                or _srt_digest(chosen, 0) != _srt_digest(output, subtitle_count)):
            return False
        expected += _track_hashes(chosen, ["-map", "0:s:0"])
    return len(expected) == len(after) and expected == _track_hashes(output, maps)


def build_ffmpeg_cmd(file_path: str, srt_path: str, out_temp: str, settings=None,
                     settings_override: dict | None = None,
                     backend: str | None = None, *, strict_mkv: bool = False) -> list[str]:
    """Assemble the ffmpeg command.

    `backend` selects the video encode backend ("software", "qsv", "vaapi",
    "nvenc"); None falls back to the HW_BACKEND setting. Anything hardware is
    validated against this node's detected capabilities and silently degrades to
    software, so callers can ask for hardware without handling absence.
    """
    _get = _settings_reader(settings_override)

    ffmpeg_threads = _get("FFMPEG_THREADS", "1")
    # ENCODER_THREADS supersedes the legacy X264_THREADS. For override dicts
    # we check the new key first and only fall back if it's missing, so an
    # unmigrated preset JSON still supplies a thread count.
    override = settings_override or {}
    if "ENCODER_THREADS" in override:
        encoder_threads = override["ENCODER_THREADS"]
    elif "X264_THREADS" in override:
        encoder_threads = override["X264_THREADS"]
    else:
        encoder_threads = get_setting("ENCODER_THREADS", "4")

    # Read encoding settings (override -> DB -> env -> defaults)
    video_codec = _get("TARGET_VIDEO_CODEC", "h264")
    resolution = _get("TARGET_RESOLUTION", "1920x1080")
    preset = _get("TARGET_PRESET", "fast")
    profile = _get("TARGET_PROFILE", "high")
    crf = _get("TARGET_CRF", "")
    hdr_mode = _get("TARGET_HDR_MODE", "auto")
    video_mode = _get("VIDEO_STREAM_MODE", "encode")

    keep_mkv = (str(file_path).lower().endswith(".mkv")
                and str(out_temp).lower().endswith(".mkv"))
    srt_safe = sanitize_for_movtext(srt_path) if srt_path and not keep_mkv else None

    # Probe and pick the backend before assembling the command: hardware device
    # init has to sit ahead of -i. Only relevant when we're actually encoding.
    hdr_info: dict | None = None
    hdr_action = "none"
    enc_backend = "software"
    hw_device: str | None = None
    tonemap_method = "software"
    full_gpu = False
    source_codec = ""
    src_w = src_h = 0
    is_10bit = False
    if video_mode != "copy":
        hdr_info = detect_hdr(file_path)
        hdr_action = _resolve_hdr_action(hdr_mode, video_codec) if hdr_info["is_hdr"] else "none"
        source_codec = hdr_info.get("codec_name", "")
        src_w, src_h = hdr_info.get("width", 0), hdr_info.get("height", 0)
        is_10bit = "10" in (hdr_info.get("pix_fmt", "") or "")
        requested = backend if backend is not None else _get("HW_BACKEND", "software")
        enc_backend, hw_device = _resolve_backend(
            requested, (video_codec or "h264").lower(), hdr_action, file_path
        )
        if hdr_action == "tonemap" and enc_backend != "software":
            tonemap_method = _resolve_tonemap(_get("TARGET_TONEMAP", "auto"), enc_backend, file_path)
        if enc_backend != "software":
            full_gpu = _use_full_gpu_decode(enc_backend, hdr_action, tonemap_method,
                                            source_codec, hdr_info.get("pix_fmt", ""))

    cmd = [
        "ffmpeg", "-y", "-y", "-threads", ffmpeg_threads,
        "-progress", "pipe:1", "-nostats",
    ]
    if full_gpu:
        # Decode straight onto the GPU; frames never touch the CPU.
        cmd += _hw_decode_args(enc_backend, source_codec, hw_device)
    else:
        # A GPU tonemapper brings its own device chain (OpenCL derives from VAAPI);
        # otherwise the encoder's own device init applies.
        _tm_dev = _tonemap_device_args(tonemap_method, hw_device)
        cmd += _tm_dev if _tm_dev else _hw_device_args(enc_backend, hw_device)
    cmd += ["-i", file_path]
    if keep_mkv:
        streams = _mkv_streams(file_path) if strict_mkv or os.path.exists(file_path) else None
        cmd += _mkv_maps(file_path, streams, srt_path)
    elif strict_mkv or os.path.exists(file_path):
        cmd += _portable_maps(file_path, srt_safe)
    else:
        if srt_safe:
            cmd += ["-sub_charenc", "UTF-8", "-i", srt_safe]
        cmd += ["-map", "0:v:0", "-map", "0:a?"]
        if srt_safe:
            cmd += ["-map", "1:0"]
    if video_mode == "copy":
        cmd += ["-c:v", "copy"]
    elif full_gpu:
        # Full GPU pipeline: decode + tonemap + scale + encode, no CPU frame copies.
        which = "GPU tonemap+" if hdr_action == "tonemap" else ""
        logging.info("[HW] %s: full GPU pipeline (%s decode, %sscale, %s encode)",
                     os.path.basename(file_path), source_codec, which, enc_backend)
        vf_all = _full_gpu_filters(enc_backend, hdr_action, resolution, src_w, src_h, is_10bit)
        if vf_all:
            cmd += ["-vf", ",".join(vf_all)]
        # No -pix_fmt and no hwupload: frames are hardware surfaces already.
        cmd += _hw_video_encoder_args((video_codec or "h264").lower(), enc_backend,
                                      preset, profile, crf)
    else:
        # hdr_info / hdr_action were resolved above (before the device args).

        # Build composable video filter chain
        vf_filters: list[str] = []

        # 1. HDR → SDR tone mapping (must come before scaling)
        if hdr_action == "tonemap" and tonemap_method != "software":
            logging.info("[HDR] Tonemapping HDR→SDR on GPU (%s) for %s",
                         tonemap_method, os.path.basename(file_path))
        elif hdr_action == "tonemap":
            logging.info("[HDR] Tonemapping HDR→SDR for %s", os.path.basename(file_path))
            vf_filters += [
                "zscale=t=linear:npl=100",
                "format=gbrpf32le",
                "zscale=p=bt709",
                "tonemap=hable:desat=0",
                "zscale=t=bt709:m=bt709:r=tv",
                "format=yuv420p",
            ]
        elif hdr_action == "passthrough":
            logging.info("[HDR] Passthrough HDR for %s (codec=%s)",
                         os.path.basename(file_path), video_codec)

        # 2. Resolution scaling (aspect-ratio-preserving)
        if resolution and resolution.lower() == "1080p_max":
            src_h = hdr_info["height"]
            if src_h > 1080 or src_h == 0:
                # src_h == 0 means probe failed; assume downscale needed
                vf_filters.append("scale=-2:1080")
        elif resolution and resolution.lower() != "source":
            w, h = resolution.split("x")
            vf_filters.append(f"scale={w}:{h}")

        # VAAPI/QSV need frames uploaded to the GPU as the last filter step.
        # Scaling stays on the CPU for now — the aspect-preserving scale=-2:1080
        # behaviour is shared with the software path, and encode is the expensive
        # part we're offloading. A full GPU pipeline (hwaccel decode +
        # scale_vaapi) is a later optimisation.
        # A GPU tonemapper already leaves frames on the device, so it replaces the
        # plain hwupload. Scaling stays ahead of it on the CPU — it keeps the
        # shared aspect-preserving scale=-2:1080 behaviour and means the tonemap
        # works on 1080p rather than 4K.
        if tonemap_method != "software":
            upload_filters = _tonemap_filters(tonemap_method)
        else:
            upload_filters = _hw_upload_filters(enc_backend)
        vf_all = vf_filters + upload_filters
        if vf_all:
            cmd += ["-vf", ",".join(vf_all)]

        # Pixel format: tonemap chain already ends with format=yuv420p.
        # HDR passthrough needs 10-bit. SDR encode gets standard 8-bit yuv420p.
        # Skipped when uploading to the GPU — the hwupload chain sets the format
        # and an explicit -pix_fmt fights the hardware frames context.
        if not upload_filters:
            if hdr_action == "passthrough":
                cmd += ["-pix_fmt", "yuv420p10le"]
            elif hdr_action == "none":
                cmd += ["-pix_fmt", "yuv420p"]

        # tonemap_opencl does not tag its output; without this the file carries SDR
        # pixels labelled with the source's BT.2020 transfer and players render it
        # wrong. tonemap_vaapi tags itself.
        if tonemap_method == "opencl":
            cmd += ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"]

        if enc_backend == "software":
            cmd += _video_encoder_args(video_codec, preset, profile, crf, encoder_threads)
        else:
            cmd += _hw_video_encoder_args((video_codec or "h264").lower(), enc_backend,
                                          preset, profile, crf)

        # Preserve source color metadata on HDR passthrough so players render correctly.
        if hdr_action == "passthrough":
            color_primaries = hdr_info.get("color_primaries") or "bt2020"
            color_transfer = hdr_info.get("color_transfer") or "smpte2084"
            cmd += [
                "-color_primaries", color_primaries,
                "-color_trc", color_transfer,
                "-colorspace", "bt2020nc",
            ]

    cmd += _audio_output_args(_get, preserve_layout=True)
    # Decide container-sensitive flags off the actual output extension, not the
    # user setting — the fallback path writes to a forced .mp4 temp regardless.
    out_ext = os.path.splitext(out_temp)[1].lower()
    if not keep_mkv:
        # mov_text is MP4-only. MKV uses srt natively.
        sub_codec = "mov_text" if out_ext == ".mp4" else "srt"
        cmd += ["-c:s", sub_codec]
    cmd += [
        "-map_metadata", "-1",
        "-map_chapters", "-1",
    ]
    # +faststart is MP4-specific (moves moov atom to the front).
    if out_ext == ".mp4":
        cmd += ["-movflags", "+faststart"]
    cmd += [
        "-fflags", "+genpts",
        "-max_muxing_queue_size", "4096",
        "-max_interleave_delta", "0",  # helps with odd interleaving
        "-avoid_negative_ts", "disabled",
        out_temp
    ]

    return cmd

def build_sub_copy_mux_cmd(video_no_subs: str, srt_path: str, out_with_subs: str) -> list[str]:
    ffmpeg_threads = get_setting("FFMPEG_THREADS", "1")
    # Always sanitize for mov_text
    srt_safe = sanitize_for_movtext(srt_path)
    return [
        "ffmpeg","-y", "-threads", ffmpeg_threads,"-loglevel","error",
        "-i", video_no_subs,
        "-sub_charenc","UTF-8","-i", srt_safe,
        "-map","0:v:0","-map","0:a?","-map","0:s?","-map","1:0",
        "-c","copy","-c:s","mov_text",
        "-map_chapters","-1","-movflags","+faststart",
        "-max_muxing_queue_size","4096",
        "-max_interleave_delta", "0",  # helps with odd interleaving
        "-avoid_negative_ts", "make_zero",  # safer timestamps
        out_with_subs
    ]

def _probe_subs(path: str) -> tuple[int, list[str]]:
    try:
        cmd = [
            "ffprobe","-v","error","-select_streams","s",
            "-show_entries","stream=codec_name:stream_tags=language",
            "-of","json", path
        ]
        p = subprocess.run(cmd, capture_output=True, text=True)
        if p.returncode != 0:
            return 0, []
        data = json.loads(p.stdout or "{}")
        streams = data.get("streams", []) or []
        langs = []
        for s in streams:
            t = s.get("tags", {}) or {}
            if s.get("codec_name") == "mov_text":
                langs.append((t.get("language") or "").lower() or "und")
        return len(streams), langs
    except Exception:
        return 0, []

def run_ffmpeg_with_progress(cmd: list[str], total_duration: float | None, progress_file: str | None = None, source_path: str = "", register_path: str = ""):
    from ..worker_pool import register_proc, unregister_proc

    reg_key = register_path or source_path
    proc = subprocess.Popen(
        cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        bufsize=1, universal_newlines=True
    )
    register_proc(proc, reg_key)
    recent: list[str] = []
    last_progress_write = 0.0
    try:
        for line in proc.stdout:  # type: ignore[arg-type]
            line = (line or "").strip()
            if len(recent) > 200:
                recent.pop(0)
            recent.append(line)

            if total_duration and line.startswith("out_time_ms"):
                try:
                    elapsed_sec = int(line.split("=")[1]) / 1_000_000
                except Exception:
                    elapsed_sec = None
                if elapsed_sec is not None and total_duration > 0:
                    pct = max(0.0, min(1.0, elapsed_sec / total_duration))
                    # Write progress to file periodically (every 1%)
                    if progress_file and (pct - last_progress_write) >= 0.01:
                        try:
                            _update_progress_file(progress_file, pct)
                            last_progress_write = pct
                        except Exception:
                            pass
                    yield Progress(percent=pct, seconds=elapsed_sec,
                                   message=f"{pct*100:6.2f}% ({elapsed_sec:.1f}s)")
            else:
                logging.debug(line)
        rc = proc.wait()
        if rc != 0:
            tail = "\n".join(recent[-30:])
            raise RuntimeError(f"ffmpeg exited with {rc}\n--- ffmpeg tail ---\n{tail}\n--- end tail ---")
    finally:
        unregister_proc(proc, reg_key)
        with contextlib.suppress(Exception):
            proc.kill()


def _update_progress_file(progress_file: str, percent: float):
    """Update just the progress field in an existing progress file."""
    import time
    try:
        with open(progress_file, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = {}
    data["progress"] = round(percent * 100, 1)
    data["updated_at"] = time.time()
    with open(progress_file, "w", encoding="utf-8") as f:
        json.dump(data, f)

def run_ffmpeg(file_path: str, srt_path: str, out_path: str, base_name: str, s: Settings, progress_file: str | None = None, register_path: str = "", settings_override: dict | None = None) -> None:
    total_duration = get_duration_seconds(file_path) or 0.0
    total_size_gb = bytes_to_gb(os.path.getsize(file_path))

    def _log_progress(cmd: list[str]):
        # Announce what's actually driving the encode. Read from the built command,
        # not the requested backend — a hardware request may have degraded to
        # software, and the logs should show what really ran.
        encoder = cmd[cmd.index("-c:v") + 1] if "-c:v" in cmd else "?"
        backend = backend_of_cmd(cmd)
        if backend == "software":
            tag = "SW"
            logging.info("[ENCODE] %s — software (%s)", base_name, encoder)
        else:
            tag = backend.upper()
            device = cmd[cmd.index("-vaapi_device") + 1] if "-vaapi_device" in cmd else None
            logging.info("[ENCODE] %s — HARDWARE %s (%s)%s", base_name, tag, encoder,
                         f" on {device}" if device else "")

        last_logged = -1.0
        for prog in run_ffmpeg_with_progress(cmd, total_duration, progress_file, source_path=file_path, register_path=register_path):
            if abs(prog.percent - last_logged) >= 0.0001 and prog.percent <= 1.0:
                bar = format_progress_bar(prog.percent)
                logging.info(
                    f"[TRANSCODING] [{tag}] {base_name} {bar} {prog.percent * 100:6.2f}%  "
                    f"[{total_size_gb * prog.percent:.2f} GB / {total_size_gb:.2f} GB]"
                )
                last_logged = prog.percent

    # 1) Combined encode (v+a+s)
    try:
        logging.info(f"[SUBS] Trying standard trancode with subs.")
        cmd = build_ffmpeg_cmd(file_path, srt_path, out_path, s,
                               settings_override=settings_override, strict_mkv=True)
        # Hardware commands hold a global slot so the auto and manual pools can't
        # jointly exceed the GPU's session ceiling; software passes straight through.
        with hw_slot(cmd):
            _log_progress(cmd)
        if not os.path.exists(out_path):
            raise RuntimeError(f"Expected output not found: {out_path}")
        return
    except Exception as e:
        logging.error(f"[FFMPEG] Combined encode failed: {e}")
        if str(file_path).lower().endswith(".mkv") and str(out_path).lower().endswith(".mkv"):
            # The MP4 fallback cannot carry native MKV tracks.
            raise

    # 2) Fallback: transcode video+audio without subs, then mux subs separately
    tmp_no_subs = out_path + ".nosubs.mp4"
    tmp_with_subs = out_path + ".withsubs.mp4"

    try:
        logging.info("[SUBS] Trying fallback: transcode without subs, then mux subs.")
        cmd_no_subs = build_ffmpeg_cmd(file_path, None, tmp_no_subs, s, settings_override=settings_override)
        with hw_slot(cmd_no_subs):
            _log_progress(cmd_no_subs)
        if not os.path.exists(tmp_no_subs):
            raise RuntimeError(f"Fallback transcode produced no output: {tmp_no_subs}")
    except Exception as e:
        logging.error(f"[FFMPEG] Fallback transcode (no subs) also failed: {e}")
        raise

    # 3) Mux sanitized subs into that video (skip if no subs provided)
    if not srt_path:
        os.replace(tmp_no_subs, out_path)
        return

    try:
        logging.info("[SUBS] Muxing subs into fallback transcode output.")
        cmd = build_sub_copy_mux_cmd(tmp_no_subs, srt_path, tmp_with_subs)
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f"Sub copy-mux failed (rc={proc.returncode}): {proc.stderr or proc.stdout}")
        cnt, langs = _probe_subs(tmp_with_subs)
        logging.info(f"[SUBS] muxed subtitle tracks: {cnt} (langs={langs})")
        with contextlib.suppress(Exception):
            if os.path.exists(out_path):
                os.remove(out_path)
        os.replace(tmp_with_subs, out_path)
    finally:
        with contextlib.suppress(Exception):
            if os.path.exists(tmp_no_subs):
                os.remove(tmp_no_subs)
        with contextlib.suppress(Exception):
            if os.path.exists(tmp_with_subs):
                os.remove(tmp_with_subs)