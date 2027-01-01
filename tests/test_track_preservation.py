"""Regression tests for #8. No media library, database or FFmpeg required."""
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

import pytest

from transcodarr_core.ffmpeg import transcode
from transcodarr_core.subtitles import extract


def _command(tmp_path, streams, container, audio_mode):
    source = tmp_path / "movie.mkv"
    source.touch()
    settings = {
        "VIDEO_STREAM_MODE": "copy",
        "AUDIO_STREAM_MODE": audio_mode,
        "TARGET_AUDIO_CHANNELS": "6",
    }
    with patch.object(transcode, "ffprobe_json", return_value={"streams": streams}), \
         patch.object(transcode, "get_setting", side_effect=lambda key, default=None: default):
        return transcode.build_ffmpeg_cmd(
            str(source), None, str(tmp_path / f"out.{container}"), settings_override=settings
        )


def _values(cmd, option):
    return [cmd[i + 1] for i, arg in enumerate(cmd) if arg == option]


@pytest.mark.parametrize("audio_mode", ["copy", "encode"])
@pytest.mark.parametrize("container", ["mp4", "mkv"])
def test_map_all_audio_and_keep_channel_layout(tmp_path, container, audio_mode):
    streams = [{"codec_type": "video"}] + [
        {"codec_type": "audio", "codec_name": "aac", "channels": 2,
         "tags": {"language": lang}, "disposition": {"default": int(i == 1)}}
        for i, lang in enumerate(["fra", "eng", "eng"])
    ]
    cmd = _command(tmp_path, streams, container, audio_mode)
    assert "0:a" in _values(cmd, "-map")
    assert "-ac" not in cmd
    if container == "mkv":
        assert _values(cmd, "-metadata:s:1") == ["language=fra"]
        assert _values(cmd, "-metadata:s:2") == ["language=eng"]
        assert _values(cmd, "-disposition:2") == ["default"]


def test_mkv_keeps_native_subtitles_and_attachments(tmp_path):
    streams = [
        {"codec_type": "video"},
        {"codec_type": "audio", "disposition": {}},
        {"codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle", "disposition": {"forced": 1}},
        {"codec_type": "subtitle", "codec_name": "ass", "disposition": {"hearing_impaired": 1}},
        {"codec_type": "attachment", "tags": {"filename": "font.ttf", "mimetype": "font/ttf"}},
    ]
    cmd = _command(tmp_path, streams, "mkv", "copy")
    assert "0:s?" in _values(cmd, "-map")
    assert "0:t?" in _values(cmd, "-map")
    assert _values(cmd, "-c:2") == _values(cmd, "-c:3") == ["copy"]
    assert _values(cmd, "-disposition:2") == ["forced"]
    assert _values(cmd, "-disposition:3") == ["hearing_impaired"]
    assert "filename=font.ttf" in _values(cmd, "-metadata:s:t:0")


def test_incompatible_mp4_fails_before_encoding(tmp_path):
    streams = [
        {"codec_type": "video"},
        {"codec_type": "audio", "disposition": {}},
        {"codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle", "disposition": {}},
    ]
    with pytest.raises(ValueError, match="MKV"):
        _command(tmp_path, streams, "mp4", "copy")


def test_extract_text_after_graphics_without_rewriting_source(tmp_path):
    source = tmp_path / "movie.mkv"
    source.write_bytes(b"original")
    sidecar = source.with_suffix(".srt")

    def run(cmd, **kwargs):
        if cmd[0] == "ffprobe":
            codecs = "hdmv_pgs_subtitle\n"
            if cmd[cmd.index("-select_streams") + 1] == "s":
                codecs += "subrip\n"
            return CompletedProcess(cmd, 0, stdout=codecs)
        Path(cmd[-1]).write_bytes(b"extracted")
        return CompletedProcess(cmd, 0)

    with patch.object(extract.subprocess, "run", side_effect=run) as runner:
        result = extract.extract_embedded_subtitles(str(source))
    assert source.read_bytes() == b"original"
    assert result == str(sidecar)
    assert _values(runner.call_args.args[0], "-map") == ["0:s:1"]


def test_existing_sidecar_is_never_overwritten(tmp_path):
    source = tmp_path / "movie.mkv"
    source.touch()
    sidecar = source.with_suffix(".srt")
    sidecar.write_bytes(b"owner subtitles")

    def run(cmd, **kwargs):
        if cmd[0] == "ffprobe":
            return CompletedProcess(cmd, 0, stdout="subrip\n")
        if "-y" in cmd:
            Path(cmd[-1]).write_bytes(b"replaced")
        return CompletedProcess(cmd, 0)

    with patch.object(extract.subprocess, "run", side_effect=run) as runner:
        result = extract.extract_embedded_subtitles(str(source))
    assert sidecar.read_bytes() == b"owner subtitles"
    assert result == str(sidecar)
    runner.assert_not_called()
