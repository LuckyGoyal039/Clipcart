"""The SAPI child process (Windows only). Run by clipcart_core.talking.sapi, never imported by the worker.

    python -I -m clipcart_core.talking.sapi_child <tmp>/tts-in.json   # speak <tmp>/script.txt into <tmp>/<out>
    python -I -m clipcart_core.talking.sapi_child --list               # JSON {"voices": [descriptions]} on stdout

argv holds only the interpreter, this module and one tmp path. The script is read from `script.txt` (UTF-8)
next to the job file. `tts-in.json` is {"voiceSlot", "rate", "out"}; the slot is looked up in SLOT_NATIVE
(never used raw) and `out` must be a bare file name inside the same folder.

Safety: Speak(text, SVSFIsNotXML) reads the text as plain text, so SAPI XML or SSML in a script is spoken,
never obeyed (measured: `<silence msec="4000"/>` is read aloud at flag 16 but obeyed at flag 0, pyttsx3's
default). SVSFIsFilename is never set, so a script that is a path is spoken, not opened. The output goes to
the file stream: without `voice.AudioOutputStream = stream` SAPI talks through the speakers and the wav
stays empty.

Exit codes: 0 ok; 2 the voice is not installed; 3 comtypes or COM is unavailable; 4 bad input; 1 anything
else. On failure only the exception's type name goes to stderr (never the script, never a traceback).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

# Matched in SpObjectToken.GetDescription(). == sapi.SLOT_NATIVE (every female slot -> Zira, every male -> David);
# spelled out here so the child imports nothing of the worker.
SLOT_NATIVE = {
    "en_us_female": "Zira", "en_us_male": "David", "en_us_female_2": "Zira", "en_us_female_3": "Zira",
    "en_gb_female": "Zira", "en_gb_female_2": "Zira", "en_us_male_2": "David", "en_us_male_3": "David",
    "en_gb_male": "David", "en_gb_male_2": "David", "en_narrator": "David",
}
SVSF_IS_NOT_XML = 16
SSFM_CREATE_FOR_WRITE = 3
SAFT_22KHZ_16BIT_MONO = 22

EXIT_OK, EXIT_FAILED, EXIT_NO_VOICE, EXIT_NO_SAPI, EXIT_BAD_INPUT = 0, 1, 2, 3, 4


def _sapi():
    import comtypes.client as cc  # noqa: PLC0415 - Windows only, and only in this child

    return cc


def _tokens(voice) -> list:
    toks = voice.GetVoices()
    return [toks.Item(i) for i in range(toks.Count)]


def list_voices() -> int:
    try:
        cc = _sapi()
        voice = cc.CreateObject("SAPI.SpVoice", dynamic=True)
        names = [str(t.GetDescription()) for t in _tokens(voice)]
    except Exception as exc:  # noqa: BLE001
        print(type(exc).__name__, file=sys.stderr)
        return EXIT_NO_SAPI
    print(json.dumps({"voices": names}))
    return EXIT_OK


def speak(job_file: Path) -> int:
    try:
        job = json.loads(job_file.read_text(encoding="utf-8"))
        text = (job_file.parent / "script.txt").read_text(encoding="utf-8")
        native = SLOT_NATIVE[str(job["voiceSlot"])]
        out_name = str(job["out"])
        if Path(out_name).name != out_name or not out_name.endswith(".wav"):
            raise ValueError("out")
        rate = int(job.get("rate", 0))
        if not -10 <= rate <= 10:
            raise ValueError("rate")
    except Exception as exc:  # noqa: BLE001
        print(type(exc).__name__, file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        cc = _sapi()
        voice = cc.CreateObject("SAPI.SpVoice", dynamic=True)
        token = next((t for t in _tokens(voice) if native in str(t.GetDescription())), None)
        fmt = cc.CreateObject("SAPI.SpAudioFormat", dynamic=True)
        stream = cc.CreateObject("SAPI.SpFileStream", dynamic=True)
    except Exception as exc:  # noqa: BLE001
        print(type(exc).__name__, file=sys.stderr)
        return EXIT_NO_SAPI
    if token is None:
        return EXIT_NO_VOICE
    try:
        fmt.Type = SAFT_22KHZ_16BIT_MONO
        stream.Format = fmt
        stream.Open(str(job_file.parent / out_name), SSFM_CREATE_FOR_WRITE, False)
        try:
            voice.AudioOutputStream = stream  # into the file, never the speakers
            voice.Voice = token
            voice.Rate = rate
            voice.Volume = 100
            voice.Speak(text, SVSF_IS_NOT_XML)  # synchronous; never SVSFIsFilename (4), IsXML (8) or NLPSpeakPunc (64)
        finally:
            stream.Close()
    except Exception as exc:  # noqa: BLE001
        print(type(exc).__name__, file=sys.stderr)
        return EXIT_FAILED
    return EXIT_OK


def main(argv: list[str]) -> int:
    if argv == ["--list"]:
        return list_voices()
    if len(argv) != 1:
        return EXIT_BAD_INPUT
    return speak(Path(argv[0]))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
