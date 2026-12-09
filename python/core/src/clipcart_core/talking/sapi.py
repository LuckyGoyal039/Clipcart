"""The `sapi` TTS placeholder: the offline Windows desktop voices (Zira, David) through a child process.

Why a child (clipcart_core.talking.sapi_child): COM calls cannot be interrupted, so a hung Speak() is only
stoppable by killing a process. The parent never imports comtypes.

Rules (security and privacy):
- argv = [python, -I, -m, sapi_child, <tmp>/tts-in.json]. The script goes in <tmp>/script.txt (UTF-8).
- The child runs with CREATE_NO_WINDOW (no console, so the worker's first Ctrl-C "finish the current job" is
  not delivered to it), stdin closed, stdout/stderr to files in tmp that are never logged verbatim.
- script.txt and tts-in.json are deleted in a `finally` right after the child exits or is killed, not left to
  the TemporaryDirectory cleanup (which ignores errors on Windows), so a script never outlives its job.
- A venv's python.exe on Windows is a launcher that starts the real interpreter as ITS child, so a kill takes
  the whole tree (taskkill /T), otherwise a hung grandchild would survive.
- Logs carry the voice slot, code-point length and audio ms only; never the script.
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
import wave
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from clipcart_core.log import get_logger
from clipcart_core.talking import voices as V
from clipcart_core.talking.api import AudioFile, RunContext, TtsSettings, Voice, VoiceUnavailable
from clipcart_core.video.api import EngineFailed, EngineUnavailable, VideoStopped, VideoTimeout

log = get_logger(component="clipcart-tts")

SLOT_NATIVE = {"en_us_female": "Zira", "en_us_male": "David"}  # == sapi_child.SLOT_NATIVE
CHILD_MODULE = "clipcart_core.talking.sapi_child"
SPEAK_CAP_S = 90.0  # Speak() returned in under 1.5 s in every measured case; this is for a hung COM call
LIST_TIMEOUT_S = 30.0
POLL_S = 0.25
_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if sys.platform == "win32" else 0

Popen = Callable[..., Any]


def kill_tree(proc: Any) -> None:
    """Kill the child and everything it started (best effort), then reap it."""
    if sys.platform == "win32":
        try:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=10, creationflags=_CREATE_NO_WINDOW, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=5)
    except Exception:  # noqa: BLE001 - the OS reaps it
        pass


def _sapi_rate(rate: float) -> int:
    return max(-10, min(10, round((float(rate) - 1.0) * 10)))


class SapiTts:
    name = "sapi"
    version = "1"
    needs_gpu = False

    def __init__(self, *, python: str | None = None, child_module: str = CHILD_MODULE, popen: Popen = subprocess.Popen,
                 cap_s: float = SPEAK_CAP_S) -> None:
        self._python = python or sys.executable
        self._module = child_module
        self._popen = popen
        self._cap_s = cap_s
        self._present: tuple[str, ...] | None = None  # slots found by check(); None = not checked yet

    def _argv(self, *args: str) -> list[str]:
        return [self._python, "-I", "-m", self._module, *args]

    # ------------------------------------------------------------------ startup
    def check(self) -> None:
        """Raises EngineUnavailable('tts_unavailable') when SAPI or comtypes is missing, ('no_voices') when no
        catalogue voice is installed. Some missing -> warning tts_voice_missing; only those jobs fail."""
        if sys.platform != "win32":
            raise EngineUnavailable("tts_unavailable", "The Windows voices are only available on Windows.")
        try:
            r = subprocess.run(self._argv("--list"), stdin=subprocess.DEVNULL, capture_output=True,
                               timeout=LIST_TIMEOUT_S, creationflags=_CREATE_NO_WINDOW, check=False)
            names = [str(n) for n in json.loads((r.stdout or b"{}").decode("utf-8", "replace")).get("voices", [])]
        except (OSError, subprocess.TimeoutExpired, ValueError, AttributeError):
            raise EngineUnavailable("tts_unavailable", "The Windows voices could not be listed.") from None
        if r.returncode != 0:
            raise EngineUnavailable("tts_unavailable", "The Windows voices could not be listed.")
        present = tuple(slot for slot in V.VOICES if any(SLOT_NATIVE[slot] in n for n in names))
        if not present:
            raise EngineUnavailable("no_voices", "No supported Windows voice is installed.")
        missing = [slot for slot in V.VOICES if slot not in present]
        if missing:
            log.warning("tts_voice_missing", engine="sapi@1", missing=missing)
        log.info("tts_engine_ready", engine="sapi@1", voices=list(present))
        self._present = present

    def voices(self) -> tuple[Voice, ...]:
        slots = self._present if self._present is not None else V.VOICES
        return tuple(Voice(id=s, label=V.LABELS[s], lang=V.LANG, gender=V.GENDERS[s],
                           native=f"Microsoft {SLOT_NATIVE[s]} Desktop") for s in slots)

    # ------------------------------------------------------------------ speak
    def speak(self, text: str, voice: str, settings: TtsSettings, out_path: Path, ctx: RunContext) -> AudioFile:
        if voice not in SLOT_NATIVE or (self._present is not None and voice not in self._present):
            raise VoiceUnavailable("voice_missing")
        tmp = ctx.tmp_dir
        script, job = tmp / "script.txt", tmp / "tts-in.json"
        out_name = "speech.wav"
        produced = tmp / out_name
        ctx.on_progress("speaking", 0.0)
        try:
            script.write_text(text, encoding="utf-8")
            job.write_text(json.dumps({"voiceSlot": voice, "rate": _sapi_rate(settings.rate), "out": out_name}),
                           encoding="utf-8")
            code = self._run(self._argv(str(job)), tmp, ctx)
        finally:
            for p in (script, job):
                p.unlink(missing_ok=True)
        if code == 2:
            raise VoiceUnavailable("voice_missing")
        if code == 3:
            raise EngineUnavailable("sapi_unavailable", "The Windows voices are not available right now. It will be retried.")
        if code == 4:
            raise EngineFailed("tts_bad_input", "The voice engine could not read its input.")
        if code != 0:
            raise EngineFailed("tts_failed", "The voice could not be made.")
        if produced != out_path:
            produced.replace(out_path)
        try:
            with wave.open(str(out_path), "rb") as w:
                rate, channels, frames = w.getframerate(), w.getnchannels(), w.getnframes()
        except (wave.Error, EOFError, OSError):
            raise EngineFailed("bad_audio", "The voice engine made an invalid audio file.") from None
        ctx.on_progress("speaking", 1.0)
        return AudioFile(path=out_path, sample_rate=rate, channels=channels,
                         duration_ms=frames * 1000 // rate if rate else 0)

    def _run(self, argv: Sequence[str], tmp: Path, ctx: RunContext) -> int:
        """The ffmpeg runner's loop: poll every 0.25 s; stop -> VideoStopped, min(deadline, 90 s) -> VideoTimeout;
        any exit while the child still runs (a second Ctrl-C included) kills it."""
        limit = min(ctx.deadline.remaining(), self._cap_s)
        if limit <= 0:
            raise VideoTimeout()
        started = time.monotonic()
        with open(tmp / "tts-stdout.txt", "wb") as out, open(tmp / "tts-stderr.txt", "wb") as err:
            try:
                proc = self._popen(list(argv), stdin=subprocess.DEVNULL, stdout=out, stderr=err, cwd=str(tmp),
                                   creationflags=_CREATE_NO_WINDOW)
            except OSError:
                raise EngineUnavailable("tts_unavailable", "The voice engine could not be started.") from None
            try:
                while True:
                    try:
                        return int(proc.wait(timeout=POLL_S))
                    except subprocess.TimeoutExpired:
                        pass
                    if ctx.should_stop():
                        kill_tree(proc)
                        raise VideoStopped()
                    if ctx.deadline.expired() or time.monotonic() - started >= limit:
                        kill_tree(proc)
                        raise VideoTimeout("tts_timeout", "Making the voice took too long. It will be retried.")
            finally:
                if proc.poll() is None:
                    kill_tree(proc)
