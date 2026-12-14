"""Audio helpers for talking videos: ffmpeg capability checks and the audio-stream probe.

Kept out of clipcart_core.video.ffmpeg on purpose (V4 does not edit the V2 module); it reuses that module's
tool discovery and its no-console process flag. Same argument rule: argv holds only paths and constants.
"""

from __future__ import annotations

import json
import re
import subprocess
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from clipcart_core.video import ffmpeg
from clipcart_core.video.api import EngineFailed, EngineUnavailable

AUDIO_CODEC = "aac"
AUDIO_RATE = 48000
AUDIO_CHANNELS = 1
AUDIO_TOLERANCE_S = 0.1


def check_filters(tools: ffmpeg.Tools, names: Iterable[str]) -> None:
    """Raises EngineUnavailable('ffmpeg_missing_filter') when a filter or the native aac encoder is missing."""
    filters = ffmpeg._run_text([tools.ffmpeg, "-hide_banner", "-filters"])
    encoders = ffmpeg._run_text([tools.ffmpeg, "-hide_banner", "-encoders"])
    missing = [n for n in names if not re.search(rf"^\s*\S+\s+{re.escape(n)}\s", filters, re.MULTILINE)]
    if not re.search(r"^\s*A\S*\s+aac\s", encoders, re.MULTILINE):
        missing.append("aac")
    if missing:
        raise EngineUnavailable("ffmpeg_missing_filter", f"This ffmpeg build lacks: {', '.join(missing)}.")


def probe_audio(path: Path, tools: ffmpeg.Tools | None = None) -> dict[str, Any] | None:
    """The first audio stream (codec, sample rate, channels, duration), or None when the file has none.
    Raises EngineFailed('probe_failed') when ffprobe cannot read the file."""
    tools = tools or ffmpeg.find_tools()
    try:
        r = subprocess.run(
            [tools.ffprobe, "-v", "error", "-select_streams", "a:0",
             "-show_entries", "stream=codec_name,sample_rate,channels,duration", "-of", "json", str(path)],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=30, creationflags=ffmpeg._CREATE_NO_WINDOW,
            check=False)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        raise EngineFailed("probe_failed", "The video could not be checked.") from None
    if r.returncode != 0:
        raise EngineFailed("probe_failed", "The video could not be checked.")
    try:
        streams = json.loads((r.stdout or b"{}").decode("utf-8", "replace")).get("streams") or []
        if not streams:
            return None
        s = streams[0]
        return {
            "codec": s.get("codec_name"),
            "sample_rate": int(s.get("sample_rate") or 0),
            "channels": int(s.get("channels") or 0),
            "duration_s": float(s["duration"]) if s.get("duration") not in (None, "N/A") else None,
        }
    except (ValueError, TypeError, AttributeError):
        raise EngineFailed("probe_failed", "The video could not be checked.") from None


def audio_problems(ainfo: dict[str, Any] | None, duration_s: float) -> list[str]:
    """Why a talking mp4's audio is not valid (empty = valid): present, aac, mono, 48 kHz, and within
    0.1 s of the video's planned length."""
    if ainfo is None:
        return ["no_audio"]
    problems = []
    if ainfo.get("codec") != AUDIO_CODEC:
        problems.append(f"audio_codec={ainfo.get('codec')}")
    if ainfo.get("channels") != AUDIO_CHANNELS:
        problems.append(f"audio_channels={ainfo.get('channels')}")
    if ainfo.get("sample_rate") != AUDIO_RATE:
        problems.append(f"audio_rate={ainfo.get('sample_rate')}")
    dur = ainfo.get("duration_s")
    if dur is None or abs(float(dur) - float(duration_s)) > AUDIO_TOLERANCE_S:
        problems.append(f"audio_duration={dur}")
    return problems
