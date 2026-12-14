"""Static cost guards for ai_worker/real_models/rm_app.py (parsed with ast; never imported, no Modal call).

Every function/class: at most 1 container, no retries, a strict timeout, no keep-warm, no schedule, no
web endpoint, no secret; GPU classes use a cheap 24 GB GPU and a short scaledown. The file has its own
opt-in and never touches the cloud worker's CLIPCART_ALLOW_PAID gate.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

import clihelp

APP = clihelp.PYTHON_DIR / "real_models" / "rm_app.py"
FORBIDDEN = {"min_containers", "keep_warm", "buffer_containers", "schedule", "secrets", "concurrency_limit"}


def _tree() -> ast.Module:
    return ast.parse(APP.read_text(encoding="utf-8"))


def _consts(tree: ast.Module) -> dict:
    out = {}
    for n in tree.body:
        if isinstance(n, ast.Assign):
            for t in n.targets:
                if isinstance(t, ast.Name):
                    try:
                        out[t.id] = ast.literal_eval(n.value)
                    except ValueError:
                        try:  # simple arithmetic on earlier constants, e.g. LTX_TIMEOUT_S - 45
                            out[t.id] = eval(compile(ast.Expression(n.value), "c", "eval"), {}, dict(out))  # noqa: S307
                        except Exception:  # noqa: BLE001
                            pass
    return out


def _decorated() -> list[tuple[str, str, dict]]:
    tree = _tree()
    consts = _consts(tree)
    found = []
    for n in tree.body:
        if not isinstance(n, (ast.FunctionDef, ast.ClassDef)):
            continue
        for d in n.decorator_list:
            if isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr in ("function", "cls"):
                kw = {}
                for k in d.keywords:
                    v = k.value
                    if isinstance(v, ast.Name):
                        kw[k.arg] = consts.get(v.id, v.id)
                    else:
                        try:
                            kw[k.arg] = ast.literal_eval(v)
                        except ValueError:
                            kw[k.arg] = ast.unparse(v)
                found.append((n.name, d.func.attr, kw))
    return found


def test_every_remote_has_cost_guards() -> None:
    found = _decorated()
    assert {name for name, _, _ in found} >= {"fetch_ltx", "LtxVideo", "fetch_kokoro", "KokoroTts"}
    for name, kind, kw in found:
        assert not FORBIDDEN & set(kw), (name, FORBIDDEN & set(kw))
        assert kw.get("max_containers") == 1, name
        assert kw.get("retries") == 0, name
        assert isinstance(kw.get("timeout"), int) and kw["timeout"] <= 3600, name
        if kind == "cls":
            assert isinstance(kw.get("scaledown_window"), int) and kw["scaledown_window"] <= 120, name
            assert kw.get("timeout") <= 900, name  # Ditto on 3 minutes of speech is the longest (900 s)
        if "gpu" in kw:
            assert kw["gpu"] in ("L4", "A10G", "A10"), name
            assert kind == "cls", name  # only runtime classes get a GPU; setup functions are CPU


@pytest.mark.parametrize("needle", ["CLIPCART_ALLOW_PAID", "clipcart_worker", "asgi_app", "web_endpoint",
                                    "modal.Period", "modal.Cron", ".env.local", "Secret"])
def test_no_cloud_worker_gate_endpoints_or_secrets(needle: str) -> None:
    assert needle not in APP.read_text(encoding="utf-8")


def test_opt_in_gate_and_offline_runtime() -> None:
    text = APP.read_text(encoding="utf-8")
    assert 'if modal.is_local() and os.environ.get(OPT_IN_ENV) != "1":' in text
    consts = _consts(_tree())
    assert consts["OPT_IN_ENV"] == "CLIPCART_REAL_MODELS"
    assert consts["OFFLINE_ENV"]["HF_HUB_OFFLINE"] == "1"


def test_cloud_worker_files_untouched_by_name() -> None:
    """The cloud worker keeps its own app name, volume and gate."""
    from clipcart_worker import config as cfg
    from clipcart_worker.cloud import constants as c

    consts = _consts(_tree())
    assert consts["APP_NAME"] not in (cfg.APP_NAME, c.APP_NAME)
    assert consts["VOLUME_NAME"] not in (cfg.VOLUME_NAME, c.VOLUME_NAME)
    assert Path(APP).parent.name == "real_models"
