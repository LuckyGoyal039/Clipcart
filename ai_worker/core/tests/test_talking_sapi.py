"""The SAPI engine. Runner tests use a fake child script (they run everywhere, CI included, and never touch
SAPI); `sapi`-marked tests use the real Windows voices (laptop: -m sapi with CLIPCART_REQUIRE_SAPI=1)."""

from __future__ import annotations

import ctypes
import json
import subprocess
import sys
import textwrap
import time
from pathlib import Path

import pytest

from clipcart_core.talking import sapi as S
from clipcart_core.talking import sapi_child
from clipcart_core.talking import voices as V
from clipcart_core.talking.api import RunContext, TtsSettings, VoiceUnavailable
from clipcart_core.timing import Deadline
from clipcart_core.video.api import EngineFailed, EngineUnavailable, VideoStopped, VideoTimeout

FAKE_CHILD = textwrap.dedent('''
    import json, os, sys, time, wave, math, struct
    from pathlib import Path
    mode = Path(__file__).with_suffix(".mode").read_text().strip()
    if sys.argv[1:] == ["--list"]:
        if mode == "list_none":
            print(json.dumps({"voices": ["Microsoft Hazel Desktop - English (Great Britain)"]}))
        elif mode == "list_one":
            print(json.dumps({"voices": ["Microsoft Zira Desktop - English (United States)"]}))
        elif mode == "list_fail":
            sys.exit(3)
        else:
            print(json.dumps({"voices": ["Microsoft David Desktop - English (United States)",
                                         "Microsoft Zira Desktop - English (United States)"]}))
        sys.exit(0)
    job_file = Path(sys.argv[1])
    job = json.loads(job_file.read_text(encoding="utf-8"))
    text = (job_file.parent / "script.txt").read_text(encoding="utf-8")
    (job_file.parent / "seen.json").write_text(json.dumps({"job": job, "text": text, "cwd": os.getcwd()}), encoding="utf-8")
    if mode == "slow":
        (job_file.parent / "child.pid").write_text(str(os.getpid()))
        time.sleep(60)
    if mode.startswith("exit"):
        sys.exit(int(mode[4:]))
    with wave.open(str(job_file.parent / job["out"]), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(22050)
        w.writeframes(b"".join(struct.pack("<h", int(8000 * math.sin(i / 10))) for i in range(22050)))
''')


def _ctx(tmp: Path, seconds: float = 30.0, stop=lambda: False, seen: list | None = None) -> RunContext:
    seen = seen if seen is not None else []
    return RunContext(on_progress=lambda s, f: seen.append((s, f)), deadline=Deadline(seconds), should_stop=stop,
                      tmp_dir=tmp)


class FakeSapi(S.SapiTts):
    def __init__(self, script: Path, **kw) -> None:
        super().__init__(**kw)
        self._script = script

    def _argv(self, *args: str) -> list[str]:
        return [sys.executable, "-I", str(self._script), *args]


@pytest.fixture
def fake(tmp_path):
    d = tmp_path / "child"
    d.mkdir()
    script = d / "fake_child.py"
    script.write_text(FAKE_CHILD, encoding="utf-8")

    def make(mode: str = "ok", **kw) -> FakeSapi:
        script.with_suffix(".mode").write_text(mode)
        return FakeSapi(script, **kw)

    work = tmp_path / "work"
    work.mkdir()
    return make, work


def _alive(pid: int) -> bool:
    if sys.platform != "win32":
        try:
            import os

            os.kill(pid, 0)
            return True
        except OSError:
            return False
    k32 = ctypes.windll.kernel32
    h = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return False
    code = ctypes.c_ulong()
    try:
        k32.GetExitCodeProcess(h, ctypes.byref(code))
        return code.value == 259  # STILL_ACTIVE
    finally:
        k32.CloseHandle(h)


def _leftovers(work: Path) -> list[str]:
    return sorted(p.name for p in work.iterdir() if p.name in ("script.txt", "tts-in.json"))


# ---------------------------------------------------------------------------- runner (fake child, no SAPI)
def test_speak_success_writes_the_wav_and_cleans_up(fake):
    make, work = fake
    seen: list = []
    a = make().speak("Hello <b>there</b>", "en_us_female", TtsSettings(), work / "speech.wav", _ctx(work, seen=seen))
    assert (a.sample_rate, a.channels, a.duration_ms) == (22050, 1, 1000)
    got = json.loads((work / "seen.json").read_text("utf-8"))
    assert got["text"] == "Hello <b>there</b>"  # the script travels in a UTF-8 file, as typed
    assert got["job"] == {"voiceSlot": "en_us_female", "rate": 0, "out": "speech.wav"}
    assert Path(got["cwd"]).resolve() == work.resolve()
    assert seen == [("speaking", 0.0), ("speaking", 1.0)]
    assert _leftovers(work) == []


def test_speak_moves_the_wav_to_out_path(fake):
    make, work = fake
    out = work / "other.wav"
    assert make().speak("Hi", "en_us_male", TtsSettings(), out, _ctx(work)).path == out
    assert out.is_file() and not (work / "speech.wav").exists()


def test_argv_holds_no_script(fake):
    make, work = fake
    calls: list = []

    def popen(argv, **kw):
        calls.append((argv, kw))
        return subprocess.Popen(argv, **kw)

    make(popen=popen).speak("SECRET-SCRIPT-SENTINEL", "en_us_female", TtsSettings(), work / "s.wav", _ctx(work))
    (argv, kw), = calls
    assert not any("SENTINEL" in a for a in argv)
    assert argv[-1] == str(work / "tts-in.json") and argv[1] == "-I"
    assert kw["stdin"] == subprocess.DEVNULL and kw["creationflags"] == S._CREATE_NO_WINDOW


@pytest.mark.parametrize(("code", "err", "reason", "retryable"), [
    (2, VoiceUnavailable, "voice_missing", False),
    (3, EngineUnavailable, "sapi_unavailable", True),
    (4, EngineFailed, "tts_bad_input", False),
    (1, EngineFailed, "tts_failed", False),
    (7, EngineFailed, "tts_failed", False),
])
def test_child_exit_codes(fake, code, err, reason, retryable):
    make, work = fake
    with pytest.raises(err) as e:
        make(f"exit{code}").speak("Hi", "en_us_female", TtsSettings(), work / "s.wav", _ctx(work))
    assert e.value.reason == reason and e.value.retryable is retryable
    assert _leftovers(work) == []


def test_a_hung_child_is_killed_with_its_whole_tree(fake):
    make, work = fake
    t0 = time.monotonic()
    with pytest.raises(VideoTimeout) as e:
        make("slow", cap_s=1.5).speak("Hi", "en_us_female", TtsSettings(), work / "s.wav", _ctx(work))
    assert e.value.retryable and time.monotonic() - t0 < 20
    pid = int((work / "child.pid").read_text())
    for _ in range(40):  # taskkill is synchronous, but give the OS a moment
        if not _alive(pid):
            break
        time.sleep(0.05)
    assert not _alive(pid), "the real interpreter behind the venv launcher survived"
    assert _leftovers(work) == []


def test_the_job_deadline_beats_the_cap(fake):
    make, work = fake
    with pytest.raises(VideoTimeout):
        make("slow").speak("Hi", "en_us_female", TtsSettings(), work / "s.wav", _ctx(work, seconds=1.0))
    assert _leftovers(work) == []
    fresh = work / "expired"
    fresh.mkdir()
    expired = _ctx(fresh, seconds=0.01)
    time.sleep(0.05)
    with pytest.raises(VideoTimeout):
        make("slow").speak("Hi", "en_us_female", TtsSettings(), fresh / "s.wav", expired)
    assert not (fresh / "seen.json").exists()  # an expired deadline never starts a child
    assert _leftovers(fresh) == []


def test_stop_kills_the_child(fake):
    make, work = fake
    calls = {"n": 0}

    def stop():
        calls["n"] += 1
        return (work / "child.pid").exists()

    with pytest.raises(VideoStopped):
        make("slow").speak("Hi", "en_us_female", TtsSettings(), work / "s.wav", _ctx(work, stop=stop))
    assert not _alive(int((work / "child.pid").read_text()))


def test_a_second_ctrl_c_kills_the_child_and_removes_the_script(fake):
    make, work = fake

    def stop():
        if (work / "child.pid").exists():
            raise KeyboardInterrupt
        return False

    with pytest.raises(KeyboardInterrupt):
        make("slow").speak("Hi", "en_us_female", TtsSettings(), work / "s.wav", _ctx(work, stop=stop))
    pid = int((work / "child.pid").read_text())
    for _ in range(40):
        if not _alive(pid):
            break
        time.sleep(0.05)
    assert not _alive(pid)
    assert _leftovers(work) == []


def test_an_interpreter_that_cannot_start_is_unavailable(fake):
    make, work = fake

    def popen(argv, **kw):
        raise FileNotFoundError(argv[0])

    with pytest.raises(EngineUnavailable, match="tts_unavailable"):
        make(popen=popen).speak("Hi", "en_us_female", TtsSettings(), work / "s.wav", _ctx(work))
    assert _leftovers(work) == []


def test_unknown_slot_never_reaches_the_child(fake):
    make, work = fake
    with pytest.raises(VoiceUnavailable):
        make().speak("Hi", "Zira", TtsSettings(), work / "s.wav", _ctx(work))
    assert not (work / "seen.json").exists()


@pytest.mark.skipif(sys.platform != "win32", reason="check() needs Windows")
def test_check_finds_the_catalogue_voices(fake):
    make, _ = fake
    eng = make("list_all")
    eng.check()
    assert [v.id for v in eng.voices()] == list(V.VOICES)


@pytest.mark.skipif(sys.platform != "win32", reason="check() needs Windows")
def test_check_with_one_voice_fails_only_the_other(fake):
    make, work = fake
    eng = make("list_one")
    eng.check()
    assert [v.id for v in eng.voices()] == [v for v in V.VOICES if V.GENDERS[v] == "female"]
    with pytest.raises(VoiceUnavailable):
        eng.speak("Hi", "en_us_male", TtsSettings(), work / "s.wav", _ctx(work))


@pytest.mark.skipif(sys.platform != "win32", reason="check() needs Windows")
@pytest.mark.parametrize(("mode", "reason"), [("list_none", "no_voices"), ("list_fail", "tts_unavailable")])
def test_check_failures(fake, mode, reason):
    make, _ = fake
    with pytest.raises(EngineUnavailable) as e:
        make(mode).check()
    assert e.value.reason == reason


@pytest.mark.skipif(sys.platform != "win32", reason="check() needs Windows")
def test_check_with_a_child_module_that_cannot_import():
    with pytest.raises(EngineUnavailable, match="tts_unavailable"):
        S.SapiTts(child_module="clipcart_core.talking.no_such_child").check()


def test_check_off_windows(monkeypatch):
    monkeypatch.setattr(S.sys, "platform", "linux")
    with pytest.raises(EngineUnavailable, match="tts_unavailable"):
        S.SapiTts().check()


def test_the_parent_never_imports_comtypes():
    code = ("import sys; import clipcart_core.talking.sapi, clipcart_core.talking.tts_registry as r; "
            "r.load_engine('sapi'); print('comtypes' in sys.modules)")
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True, timeout=60)
    assert out.stdout.strip() == "False"


def test_child_rejects_bad_input(tmp_path):
    job = tmp_path / "tts-in.json"
    (tmp_path / "script.txt").write_text("hi", encoding="utf-8")
    for bad in ({"voiceSlot": "Zira", "rate": 0, "out": "speech.wav"},
                {"voiceSlot": "en_us_female", "rate": 0, "out": "..\\evil.wav"},
                {"voiceSlot": "en_us_female", "rate": 0, "out": "speech.exe"},
                {"voiceSlot": "en_us_female", "rate": 99, "out": "speech.wav"}):
        job.write_text(json.dumps(bad), encoding="utf-8")
        assert sapi_child.main([str(job)]) == sapi_child.EXIT_BAD_INPUT
    assert sapi_child.main([]) == sapi_child.EXIT_BAD_INPUT
    assert sapi_child.SLOT_NATIVE == S.SLOT_NATIVE


def test_every_catalogue_slot_maps_to_a_windows_voice_by_gender():
    assert set(S.SLOT_NATIVE) == set(V.VOICES)
    assert all(S.SLOT_NATIVE[v] == ("Zira" if V.GENDERS[v] == "female" else "David") for v in V.VOICES)


def test_rate_mapping():
    assert S._sapi_rate(1.0) == 0 and S._sapi_rate(5) == 10 and S._sapi_rate(0) == -10


# ---------------------------------------------------------------------------- real SAPI (laptop only)
@pytest.mark.sapi
def test_real_voices_are_both_present():
    eng = S.SapiTts()
    eng.check()
    assert [v.id for v in eng.voices()] == list(V.VOICES)


@pytest.mark.sapi
@pytest.mark.parametrize("voice", ["en_us_female", "en_us_male"])
def test_real_hello_goes_into_the_file(tmp_path, voice):
    from clipcart_core.talking.wav import check_wav

    a = S.SapiTts().speak("Hello", voice, TtsSettings(), tmp_path / "speech.wav", _ctx(tmp_path))
    # Frames in the file prove AudioOutputStream is set: without it SAPI talks through the speakers instead.
    checked = check_wav(a.path)
    assert (checked.sample_rate, checked.channels) == (22050, 1) and checked.duration_ms > 300
    assert _leftovers(tmp_path) == []


@pytest.mark.sapi
@pytest.mark.parametrize("text", ["مرحبا بالعالم",
                                  "नमस्ते", "\U0001F600\U0001F600\U0001F600"])
def test_real_non_english_gives_no_speech(tmp_path, text):
    from clipcart_core.talking.api import NoSpeech
    from clipcart_core.talking.wav import check_wav

    a = S.SapiTts().speak(text, "en_us_female", TtsSettings(), tmp_path / "speech.wav", _ctx(tmp_path))
    with pytest.raises(NoSpeech):
        check_wav(a.path)


@pytest.mark.sapi
def test_real_emoji_with_words_speaks(tmp_path):
    from clipcart_core.talking.wav import check_wav

    a = S.SapiTts().speak("Good morning \U0001F600 friends", "en_us_male", TtsSettings(), tmp_path / "s.wav",
                          _ctx(tmp_path))
    assert check_wav(a.path).duration_ms > 500


@pytest.mark.sapi
def test_real_unknown_slot():
    with pytest.raises(VoiceUnavailable):
        S.SapiTts().speak("Hi", "en_gb_robot", TtsSettings(), Path("x.wav"), _ctx(Path(".")))
