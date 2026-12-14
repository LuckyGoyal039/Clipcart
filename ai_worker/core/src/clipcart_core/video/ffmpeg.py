"""ffmpeg helpers shared by every video plug-in and the worker (find, check, run, probe, poster).

Argument rule (security): callers pass an argv of numbers, enum-mapped strings and paths inside
the run's tmp dir only. Nothing here ever builds a shell string (no shell=True).

Progress goes to a FILE (`-progress <tmp>/progress.txt`), not a pipe: on Windows a blocking
readline() on a pipe cannot be polled, so the deadline / stop checks would stall until ffmpeg
printed. The loop is `proc.wait(timeout=0.25)`; on each timeout it reads the last `frame=N`.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from clipcart_core.video.api import EngineFailed, EngineUnavailable, RunContext, VideoStopped, VideoTimeout

FFMPEG_TIMEOUT_CAP_S = 120.0
POLL_S = 0.25
_FRAME_RE = re.compile(r"^frame=(\d+)\s*$", re.MULTILINE)
_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if sys.platform == "win32" else 0

Popen = Callable[..., Any]


@dataclass(frozen=True)
class Tools:
    ffmpeg: str
    ffprobe: str


def find_tools(environ: Any = None) -> Tools:
    """CLIPCART_FFMPEG / CLIPCART_FFPROBE, else PATH. Raises EngineUnavailable('ffmpeg_missing')."""
    env = os.environ if environ is None else environ

    def one(var: str, name: str) -> str:
        explicit = env.get(var)
        if explicit:
            if not Path(explicit).is_file():
                raise EngineUnavailable("ffmpeg_missing", f"{name} was not found at the configured path.")
            return explicit
        found = shutil.which(name)
        if not found:
            raise EngineUnavailable("ffmpeg_missing", f"{name} is not installed on this worker.")
        return found

    return Tools(ffmpeg=one("CLIPCART_FFMPEG", "ffmpeg"), ffprobe=one("CLIPCART_FFPROBE", "ffprobe"))


def _run_text(argv: Sequence[str], timeout: float = 30.0) -> str:
    try:
        r = subprocess.run(list(argv), stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout,
                           creationflags=_CREATE_NO_WINDOW, check=False)
    except FileNotFoundError:
        raise EngineUnavailable("ffmpeg_missing", "ffmpeg is not installed on this worker.") from None
    except subprocess.TimeoutExpired:
        raise EngineUnavailable("ffmpeg_hung", "ffmpeg did not answer in time.") from None
    return (r.stdout or b"").decode("utf-8", "replace") + (r.stderr or b"").decode("utf-8", "replace")


def check_ffmpeg(tools: Tools | None = None) -> str:
    """Startup check. Returns the H.264 encoder to use (libx264, else libopenh264)."""
    tools = tools or find_tools()
    encoders = _run_text([tools.ffmpeg, "-hide_banner", "-encoders"])
    filters = _run_text([tools.ffmpeg, "-hide_banner", "-filters"])
    if re.search(r"\blibx264\b", encoders):
        encoder = "libx264"
    elif re.search(r"\blibopenh264\b", encoders):
        encoder = "libopenh264"
    else:
        raise EngineUnavailable("no_h264_encoder", "This ffmpeg build has no H.264 encoder.")
    if not re.search(r"\bzoompan\b", filters):
        raise EngineUnavailable("no_zoompan", "This ffmpeg build has no zoompan filter.")
    return encoder


_FILTER_LINE = re.compile(r"^\s*[A-Z.]{2,3}\s+(\w+)\s")


def parse_filters(text: str) -> frozenset[str]:
    """Filter names from `ffmpeg -filters` output: the NAME column only (a description such as "Correct the
    perspective of video." never counts as the `perspective` filter)."""
    return frozenset(m.group(1) for line in text.splitlines() if (m := _FILTER_LINE.match(line)))


def list_filters(tools: Tools | None = None) -> frozenset[str]:
    """The filters this ffmpeg build has (V3 capabilities: zoompan, xfade, tmix, perspective...)."""
    tools = tools or find_tools()
    return parse_filters(_run_text([tools.ffmpeg, "-hide_banner", "-filters"]))


def last_frame(progress_file: Path) -> int | None:
    """The last `frame=N` ffmpeg wrote to its -progress file (None before the first block)."""
    try:
        text = progress_file.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    found = _FRAME_RE.findall(text)
    return int(found[-1]) if found else None


def run_ffmpeg(args: Sequence[str], total_frames: int, ctx: RunContext, *, tools: Tools | None = None,
               popen: Popen = subprocess.Popen, cap_s: float = FFMPEG_TIMEOUT_CAP_S) -> None:
    """Run ffmpeg with `args` (everything after the global options), reporting rendering progress.

    Kills ffmpeg and raises VideoTimeout when min(deadline, cap_s) passes, VideoStopped when
    ctx.should_stop() turns true, EngineFailed on a non-zero exit.
    """
    tools = tools or find_tools()
    progress_file = ctx.tmp_dir / "progress.txt"
    stderr_file = ctx.tmp_dir / "ffmpeg-stderr.txt"
    argv = [tools.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
            "-progress", str(progress_file), "-nostats", *[str(a) for a in args]]
    limit = min(ctx.deadline.remaining(), cap_s)
    if limit <= 0:
        raise VideoTimeout()
    import time

    started = time.monotonic()
    with open(stderr_file, "wb") as err:
        try:
            proc = popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err,
                         creationflags=_CREATE_NO_WINDOW)
        except FileNotFoundError:
            raise EngineUnavailable("ffmpeg_missing", "ffmpeg is not installed on this worker.") from None
        last = -1
        try:
            while True:
                try:
                    code = proc.wait(timeout=POLL_S)
                    break
                except subprocess.TimeoutExpired:
                    pass
                frame = last_frame(progress_file)
                if frame is not None and frame > last and total_frames > 0:
                    last = frame
                    ctx.on_progress("rendering", min(1.0, frame / total_frames))
                stop = ctx.should_stop()
                expired = ctx.deadline.expired() or time.monotonic() - started >= limit
                if stop or expired:
                    if stop:
                        raise VideoStopped()
                    raise VideoTimeout()
        finally:
            # Whatever ends the wait (deadline, stop, a second Ctrl-C, a bug in a progress callback), ffmpeg never
            # outlives this call: the whole process tree is killed.
            if proc.poll() is None:
                kill_tree(proc)
    if code != 0:
        tail = _tail(stderr_file)
        raise EngineFailed("encode_failed", "The video could not be encoded.") from RuntimeError(tail)
    ctx.on_progress("rendering", 1.0)


def kill_tree(proc: Any) -> None:
    """Kill a process and its children (on Windows `taskkill /T /F`), then reap it. Best effort, never raises."""
    if sys.platform == "win32":
        try:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
                           creationflags=_CREATE_NO_WINDOW, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass
    try:
        if proc.poll() is None:
            proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=5)
    except Exception:  # noqa: BLE001 - best effort; the OS reaps it
        pass


def _tail(path: Path, n: int = 2048) -> str:
    try:
        data = path.read_bytes()
    except OSError:
        return ""
    return data[-n:].decode("utf-8", "replace")


def probe(path: Path, tools: Tools | None = None) -> dict[str, Any]:
    """ffprobe the first video stream. Raises EngineFailed('probe_failed') when the file is not a video."""
    tools = tools or find_tools()
    try:
        r = subprocess.run(
            [tools.ffprobe, "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=codec_name,pix_fmt,width,height,nb_frames,r_frame_rate"
             ":format=duration,format_name,size",
             "-of", "json", str(path)],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=30, creationflags=_CREATE_NO_WINDOW, check=False)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        raise EngineFailed("probe_failed", "The video could not be checked.") from None
    try:
        data = json.loads((r.stdout or b"{}").decode("utf-8", "replace"))
        stream = (data.get("streams") or [])[0]
        fmt = data.get("format") or {}
        num, _, den = str(stream.get("r_frame_rate") or "0/1").partition("/")
        fps = float(num) / float(den or 1) if float(den or 1) else 0.0
        return {
            "codec": stream.get("codec_name"),
            "pix_fmt": stream.get("pix_fmt"),
            "width": int(stream["width"]),
            "height": int(stream["height"]),
            "frames": int(stream["nb_frames"]) if str(stream.get("nb_frames", "")).isdigit() else None,
            "fps": fps,
            "duration_s": float(fmt["duration"]),
            "size": int(fmt.get("size") or path.stat().st_size),
            "format_name": fmt.get("format_name"),
        }
    except (ValueError, KeyError, IndexError, TypeError, ZeroDivisionError):
        raise EngineFailed("probe_failed", "The video could not be checked.") from None


def moov_before_mdat(path: Path) -> bool:
    """True when the top-level `moov` box comes before `mdat` (faststart). Pure Python box walk."""
    with open(path, "rb") as f:
        size_total = os.fstat(f.fileno()).st_size
        pos = 0
        while pos + 8 <= size_total:
            f.seek(pos)
            header = f.read(8)
            if len(header) < 8:
                return False
            size = int.from_bytes(header[:4], "big")
            kind = header[4:8]
            if size == 1:
                ext = f.read(8)
                if len(ext) < 8:
                    return False
                size = int.from_bytes(ext, "big")
            elif size == 0:
                size = size_total - pos
            if kind == b"moov":
                return True
            if kind == b"mdat":
                return False
            if size < 8:
                return False
            pos += size
    return False


def first_box(data: bytes) -> bytes:
    return data[4:8] if len(data) >= 8 else b""


def output_problems(info: dict[str, Any], width: int, height: int, fps: int, duration_s: float, faststart: bool,
                    max_bytes: int) -> list[str]:
    """Why a probed mp4 is not a valid output (empty = valid): h264, yuv420p, the planned size,
    |duration - D| <= 1/F + 0.05, moov before mdat, at most max_bytes."""
    problems = []
    if info.get("codec") != "h264":
        problems.append(f"codec={info.get('codec')}")
    if info.get("pix_fmt") != "yuv420p":
        problems.append(f"pix_fmt={info.get('pix_fmt')}")
    if (info.get("width"), info.get("height")) != (width, height):
        problems.append(f"size={info.get('width')}x{info.get('height')}")
    if abs(float(info.get("duration_s") or 0) - float(duration_s)) > 1.0 / fps + 0.05:
        problems.append(f"duration={info.get('duration_s')}")
    if not faststart:
        problems.append("moov_after_mdat")
    size = int(info.get("size") or 0)
    if not 0 < size <= max_bytes:
        problems.append(f"bytes={size}")
    return problems


def extract_poster(mp4: Path, png: Path, tools: Tools | None = None) -> None:
    """The first frame as a PNG."""
    tools = tools or find_tools()
    try:
        r = subprocess.run(
            [tools.ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-i", str(mp4), "-frames:v", "1", "-c:v", "png",
             str(png)],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=60, creationflags=_CREATE_NO_WINDOW, check=False)
    except FileNotFoundError:
        raise EngineUnavailable("ffmpeg_missing", "ffmpeg is not installed on this worker.") from None
    except subprocess.TimeoutExpired:
        raise EngineFailed("poster_failed", "The video poster could not be made.") from None
    if r.returncode != 0 or not png.is_file():
        raise EngineFailed("poster_failed", "The video poster could not be made.")
