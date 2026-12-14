"""Hostile V4: the web validator (TS scriptProblem, run through tsx) and the worker validator (Python
script_problem) must agree on EVERY single code point, alone and next to a Latin letter, plus astral and length
edge cases. A string the API accepts but the worker rejects fails a paid-for job late (final invalid_script);
the reverse only means the API is stricter.

Node's ICU (Unicode 16) is newer than Python 3.11's unicodedata (Unicode 14), so the test reports both directions
separately and only fails on "API accepts, worker rejects".
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from clipcart_core.talking.script import prepare_script, script_problem
from clipcart_core.talking.api import InvalidScript, NoSpeech

WEB = Path(__file__).resolve().parents[4] / "apps" / "web"


def _corpus() -> list[str]:
    out: list[str] = []
    for cp in range(0x0000, 0x10000):
        ch = chr(cp)
        out.append(ch)
        out.append("a" + ch)
        out.append(ch + " hi")
    for cp in list(range(0x10000, 0x10400)) + list(range(0x1D400, 0x1D800)) + list(range(0x1F000, 0x1FB00)) + \
            list(range(0x1E4D0, 0x1E500)) + list(range(0x11F00, 0x11F60)) + list(range(0x16100, 0x16140)) + \
            [0xE0001, 0xE0041, 0xE007F, 0xF0000, 0x10FFFD, 0x20000, 0x2A6DF, 0x31350]:
        out += [chr(cp), "a" + chr(cp)]
    out += ["a" * 2500, "a" * 2501, "\U0001F600" * 2499 + "a", "\U0001F600" * 2500 + "a", "é" * 1250, "é" * 1251,
            "9 " * 1250, " " * 2499 + "a", "　" * 10 + "a", "﻿a", "a﻿", "᠎", "᠎a", "\u0085a",
            " ", " ", "a b", " a", "​", "⁠", "⁠a"]
    return out


@pytest.fixture(scope="module")
def js_results(tmp_path_factory: pytest.TempPathFactory) -> tuple[list[str], list[str | None]]:
    npx = shutil.which("npx") or shutil.which("npx.cmd")
    if not npx or not (WEB / "node_modules").is_dir():
        pytest.skip("node / web node_modules missing")
    d = tmp_path_factory.mktemp("parity")
    corpus = _corpus()
    inp, outp = d / "in.json", d / "out.json"
    inp.write_text(json.dumps(corpus), encoding="utf-8")
    r = subprocess.run([npx, "tsx", "e2e/hostile-v4/script-problem.cli.ts", str(inp), str(outp)], cwd=WEB,
                       capture_output=True, timeout=600, shell=sys.platform == "win32")
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")[-2000:]
    return corpus, json.loads(outp.read_text(encoding="utf-8"))


def _fmt(s: str) -> str:
    return " ".join(f"U+{ord(c):04X}" for c in s[:6]) + (f" ...({len(s)})" if len(s) > 6 else "")


def test_api_never_accepts_what_the_worker_rejects(js_results) -> None:
    corpus, js = js_results
    bad = [f"{_fmt(s)} js=None py={script_problem(s)}" for s, j in zip(corpus, js) if j is None and script_problem(s) is not None]
    assert not bad, f"{len(bad)} strings accepted by the API but rejected by the worker:\n" + "\n".join(bad[:60])


def test_same_problem_code_everywhere(js_results) -> None:
    corpus, js = js_results
    diff = [(s, j, script_problem(s)) for s, j in zip(corpus, js) if j != script_problem(s)]
    stricter_api = [d for d in diff if d[2] is None]
    import unicodedata
    # Both reject with different codes only because Python 3.11 (Unicode 14) does not know a newer letter: drift.
    drift = [d for d in diff if d[2] is not None and d[1] is not None and any(unicodedata.category(c) == "Cn" for c in d[0])]
    other = [d for d in diff if d[2] is not None and d not in drift]
    print(f"{len(drift)} both reject with different codes (unassigned in Unicode 14)")
    msg = (f"{len(stricter_api)} only the API rejects (Unicode version drift), e.g. "
           + ", ".join(f"{_fmt(s)}:{j}" for s, j, _ in stricter_api[:15])
           + f"\n{len(other)} disagree on the code: "
           + "\n".join(f"{_fmt(s)} js={j} py={p}" for s, j, p in other[:40]))
    print(msg)
    assert not other, msg


def test_everything_the_api_accepts_is_prepared_or_no_speech(js_results) -> None:
    """prepare_script must never raise InvalidScript (or crash) on a string the API accepted."""
    corpus, js = js_results
    bad = []
    for s, j in zip(corpus, js):
        if j is not None:
            continue
        try:
            out = prepare_script(s)
            assert out and len(out) <= 2500
        except NoSpeech:
            pass
        except InvalidScript as e:
            bad.append(f"{_fmt(s)} invalid_script {e}")
        except Exception as e:  # noqa: BLE001
            bad.append(f"{_fmt(s)} CRASH {type(e).__name__}: {e}")
    assert not bad, "\n".join(bad[:60])
