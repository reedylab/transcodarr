from __future__ import annotations
import os, subprocess, logging

def strip_image_based_subs(file_path):
    """Compatibility helper: leave the source intact and report no removal."""
    logging.info(f"Leaving embedded subtitles intact: {file_path}")
    return False

def extract_embedded_subtitles(file_path):
    """Reuse an existing SRT or extract the first supported text subtitle."""
    try:
        base_name = os.path.splitext(file_path)[0]
        srt_output = base_name + ".srt"

        if os.path.isfile(srt_output):
            return srt_output
        if os.path.lexists(srt_output):
            return None

        probe = subprocess.run([
            "ffprobe", "-v", "error",
            "-select_streams", "s",
            "-show_entries", "stream=codec_name",
            "-of", "csv=p=0", file_path
        ], capture_output=True, text=True)

        if probe.returncode != 0:
            logging.warning(f"Subtitle probe failed for: {file_path}")
            return None

        for sub_index, codec in enumerate(probe.stdout.splitlines()):
            if codec.strip() in ("subrip", "ass", "ssa", "webvtt", "mov_text"):
                break
        else:
            logging.info(f"No supported text subtitle found in: {file_path}")
            return None

        # Run ffmpeg and capture errors for visibility
        process = subprocess.run([
            "ffmpeg", "-n", "-i", file_path,
            "-map", f"0:s:{sub_index}", srt_output
        ], capture_output=True, text=True)

        if process.returncode != 0:
            logging.error(f"FFmpeg subtitle extraction failed for {file_path}")
            logging.error(process.stderr)  # <-- This gives you the actual reason
            return None

        if os.path.exists(srt_output):
            logging.info(f"Extracted embedded subtitles: {srt_output}")
            return srt_output

        logging.warning(f"Subtitle extraction reported success but no file created: {srt_output}")
        return None

    except Exception as e:
        logging.error(f"Subtitle extraction crashed for {file_path}: {e}")
        logging.error(traceback.format_exc())
        return None