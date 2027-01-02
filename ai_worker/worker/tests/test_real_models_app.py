"""Static cost guards for ai_worker/real_models/rm_app.py (parsed with ast; never imported, no Modal call).

Every function/class: at most 1 container (LtxVideo and LipSync: PARALLEL_CONTAINERS = 6, for a story video's
parallel scenes), no retries, a strict timeout, no keep-warm, no schedule, no web endpoint, no secret; GPU classes
use a cheap 24 GB GPU and a short scaledown. The file has its own
opt-in and never touches the cloud worker's CLIPCART_ALLOW_PAID gate.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

import clihelp

APP = clihelp.PYTHON_DIR / "real_models" / "rm_app.py"
FORBIDDEN = {"min_containers", "keep_warm", "buffer_containers", "schedule", "secrets", "concurrency_limit"}
PARALLEL = {"LtxVideo", "LtxVideo13B", "LtxVideo25", "LipSync"}  # the only classes allowed more than one container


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
    assert {name for name, _, _ in found} >= {"fetch_ltx", "LtxVideo", "fetch_ltx13", "LtxVideo13B", "fetch_ltx25",
                                              "LtxVideo25", "fetch_kokoro", "KokoroTts", "fetch_ditto", "DittoTalker",
                                              "fetch_latentsync", "LipSync"}
    for name, kind, kw in found:
        assert not FORBIDDEN & set(kw), (name, FORBIDDEN & set(kw))
        assert kw.get("max_containers") == (6 if name in PARALLEL else 1), name
        assert kw.get("retries") == 0, name
        assert isinstance(kw.get("timeout"), int) and kw["timeout"] <= 3600, name
        if kind == "cls":
            assert isinstance(kw.get("scaledown_window"), int) and kw["scaledown_window"] <= 120, name
            assert kw.get("timeout") <= 900, name  # Ditto on 3 minutes of speech is the longest (900 s)
        if "gpu" in kw:
            assert kw["gpu"] in ("L4", "A10G", "A10", "L40S", "H100"), name
            assert kw["gpu"] != "L40S" or name == "LtxVideo13B", name  # the dear GPU only for LTX 13B
            assert kw["gpu"] != "H100" or name == "LtxVideo25", name  # the dearest only for LTX-2.5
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


def test_lipsync_shape_and_pins() -> None:
    kw = {name: k for name, _, k in _decorated()}["LipSync"]
    consts = _consts(_tree())
    assert kw["gpu"] == "L4" and kw["cpu"] == 4 and kw["memory"] == 16384 and kw["retries"] == 0
    assert kw["timeout"] == consts["LIPSYNC_TIMEOUT_S"] == 600 and kw["startup_timeout"] == 300
    assert consts["LIPSYNC_SOFT_S"] < consts["LIPSYNC_TIMEOUT_S"]
    assert consts["PARALLEL_CONTAINERS"] == 6
    # pinned code + weights, every weight file sha256-checked
    assert len(consts["LATENTSYNC_COMMIT"]) == 40 and len(consts["LATENTSYNC_REV"]) == 40
    assert len(consts["SD_VAE_REV"]) == 40
    for files in (consts["LATENTSYNC_FILES"], consts["SD_VAE_FILES"]):
        assert files and all(len(sha) == 64 for sha in files.values())
    assert set(consts["LATENTSYNC_FILES"]) == {"latentsync_unet.pt", "whisper/tiny.pt"}
    from clipcart_core import weights

    buffalo = next(a for a in weights.MANIFEST.archives if a.name == "buffalo_l.zip")
    assert consts["BUFFALO_L_SHA256"] == buffalo.sha256 and consts["BUFFALO_L_URL"] == buffalo.url
    # the client's cap = startup + timeout + slack
    from clipcart_core.lipsync import latentsync_modal

    assert latentsync_modal.REMOTE_CAP_S == consts["STARTUP_TIMEOUT_S"] + consts["LIPSYNC_TIMEOUT_S"] + 60
    assert latentsync_modal.CLS_NAME == "LipSync" and latentsync_modal.FPS == consts["LIPSYNC_FPS"]


def test_kokoro_voices_match_the_engine_table_and_catalogue() -> None:
    from clipcart_core.realtalk.kokoro_modal import VOICE_TABLE
    from clipcart_core.talking import voices

    rm = _consts(_tree())["KOKORO_VOICES"]
    assert list(rm.items()) == [(v.id, v.native) for v in VOICE_TABLE]
    assert tuple(rm) == voices.VOICES
    assert all(v.lang == ("en-GB" if v.native.startswith("b") else "en-US") for v in VOICE_TABLE)


def test_ltx25_pins_are_blob_ids_and_the_check_rebuilds_the_lfs_pointer() -> None:
    """LTX-2.5 is gated: its weights are pinned by git blob id + size; _lfs_blob_id must give the id HF lists for a
    file whose sha256 is known (the 13B VAE at its pinned revision: blob id from the HF tree API)."""
    import re

    consts = _consts(_tree())
    files = consts["LTX25_FILES"]
    assert consts["LTX25_REPO"] == "Lightricks/LTX-2.5-Diffusers" and re.fullmatch(r"[0-9a-f]{40}", consts["LTX25_REV"])
    assert files and all(re.fullmatch(r"[0-9a-f]{40}", b) and isinstance(n, int) and n > 0 for b, n in files.values())
    assert not any(k.startswith(("transformer_full/", "prompt_enhancer/")) for k in files)
    assert {k.split("/")[0] for k in files} <= set(consts["LTX25_COMPONENTS"])
    src = APP.read_text(encoding="utf-8")
    body = src[src.index("def _lfs_blob_id"):src.index("def _decode_image")]
    ns: dict = {}
    exec(compile(ast.parse(body), "blob", "exec"), ns)  # noqa: S102 - our own helper, pure
    # the 13B VAE at LTX_SCHED_REV: its pinned sha256 (LTX13_FILES) and the size + blob id the HF tree lists
    sha = consts["LTX13_FILES"]["vae/diffusion_pytorch_model.safetensors"]
    assert ns["_lfs_blob_id"](sha, 2493855612) == "5e36751cce6b6d31d5202d97907e6e2be59c133a"
    assert ns["_lfs_blob_id"](sha, 2493855613) != "5e36751cce6b6d31d5202d97907e6e2be59c133a"
