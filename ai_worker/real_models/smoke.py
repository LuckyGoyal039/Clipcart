"""One real call to a deployed real-model engine, outside the worker and the DB. TEST ONLY: costs money.

Needs CLIPCART_REAL_MODELS=1 and `modal deploy ai_worker/real_models/rm_app.py` first. Prints one JSON line
(ok, wall seconds, the remote timings, an ffprobe summary). Never prints the prompt or the script.

    python ai_worker/real_models/smoke.py ltx --image face.png --seconds 2 --long-side 512 --out out.mp4
    python ai_worker/real_models/smoke.py ltx --image a.png --end-image b.png --seconds 3 --out kf.mp4
    python ai_worker/real_models/smoke.py kokoro --text "Hello there" --voice en_us_female --out hi.wav
    python ai_worker/real_models/smoke.py ditto --image face.png --wav hi.wav --out talk.mp4
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
from pathlib import Path


def _ctx(tmp: Path, seconds: float, notes: list) -> object:
    from clipcart_core.timing import Deadline
    from clipcart_core.video.api import RunContext

    return RunContext(on_progress=lambda s, p: notes.append((s, round(p, 2))), deadline=Deadline(seconds),
                      should_stop=lambda: False, tmp_dir=tmp)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    lt = sub.add_parser("ltx")
    lt.add_argument("--image", required=True)
    lt.add_argument("--end-image")
    lt.add_argument("--prompt", default="")
    lt.add_argument("--seconds", type=int, default=3)
    lt.add_argument("--aspect", default="source")
    lt.add_argument("--motion", default="auto")
    lt.add_argument("--long-side", type=int, default=768)
    lt.add_argument("--seed", type=int, default=7)
    lt.add_argument("--out", required=True)
    ko = sub.add_parser("kokoro")
    ko.add_argument("--text", required=True)
    ko.add_argument("--voice", default="en_us_female")
    ko.add_argument("--out", required=True)
    di = sub.add_parser("ditto")
    di.add_argument("--image", required=True)
    di.add_argument("--wav", required=True)
    di.add_argument("--aspect", default="square")
    di.add_argument("--out", required=True)
    p.add_argument("--deadline", type=float, default=600)
    a = p.parse_args(argv)

    from clipcart_core.video import ffmpeg
    from clipcart_core.video.prepare import load_source

    notes: list = []
    report: dict = {"cmd": a.cmd}
    t0 = time.perf_counter()
    with tempfile.TemporaryDirectory() as td:
        ctx = _ctx(Path(td), a.deadline, notes)
        out = Path(a.out)
        try:
            if a.cmd == "ltx":
                from clipcart_core.video.api import VideoRequest
                from clipcart_core.video.ltx_modal import LtxModalEngine

                eng = LtxModalEngine(long_side=a.long_side)
                eng.check()
                img = load_source(Path(a.image).read_bytes())
                s = eng.plan(img.width, img.height, VideoRequest(a.aspect, a.seconds, a.seed, a.motion))
                report["plan"] = {"w": s.width, "h": s.height, "frames": s.frames, "fps": s.fps}
                if a.end_image:
                    end = load_source(Path(a.end_image).read_bytes())
                    eng.make_keyframe_video(img, end, a.prompt, s, out, ctx)
                else:
                    eng.make_video(img, a.prompt, s, out, ctx)
            elif a.cmd == "kokoro":
                from clipcart_core.talking.api import TtsSettings
                from clipcart_core.realtalk.kokoro_modal import KokoroModalTts

                eng = KokoroModalTts()
                eng.check()
                audio = eng.speak(a.text, a.voice, TtsSettings(), out, ctx)
                report["audio"] = {"sample_rate": audio.sample_rate, "duration_ms": audio.duration_ms}
            else:
                from clipcart_core.realtalk.ditto_modal import DittoModalTalker, wav_ms

                eng = DittoModalTalker()
                eng.check()
                img = load_source(Path(a.image).read_bytes())
                s = eng.plan(img.width, img.height, a.aspect, wav_ms(Path(a.wav)), 7)
                report["plan"] = {"w": s.width, "h": s.height, "frames": s.frames, "fps": s.fps}
                eng.animate_talking(img, Path(a.wav), s, out, ctx)
            report["ok"] = True
            report["timings"] = getattr(eng, "last_timings", {})
        except Exception as exc:  # noqa: BLE001
            report["ok"] = False
            report["error"] = f"{type(exc).__name__}: {exc}"[:300]
            report["modal_error"] = getattr(getattr(locals().get("eng"), "backend", None), "last_error", None)
    report["wall_s"] = round(time.perf_counter() - t0, 1)
    report["progress"] = notes if len(notes) <= 6 else notes[:3] + ["..."] + notes[-3:]
    if report.get("ok") and out.suffix == ".mp4":
        try:
            report["probe"] = ffmpeg.probe(out)
        except Exception as exc:  # noqa: BLE001
            report["probe_error"] = str(exc)[:200]
    print(json.dumps(report, default=str))
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
