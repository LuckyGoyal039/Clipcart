"""T6: the Modal app file is gated and shaped as planned; the light and GPU import closures are what the two
images contain; no module in either closure indexes `.parents` at import (the flat /root layout trap).

Nothing here contacts Modal: cloud_app is only imported with the gate CLOSED (it raises before any Modal
object is built), everything else is AST parsing or a subprocess with a meta-path blocker.
"""

from __future__ import annotations

import ast
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

import netguard
from clipcart_worker import gate
from clipcart_worker.cloud import constants as c

PYTHON_DIR = Path(__file__).resolve().parents[3]
WORKER_PKG = PYTHON_DIR / "worker" / "src" / "clipcart_worker"
CORE_PKG = PYTHON_DIR / "core" / "src" / "clipcart_core"
LOCAL_PKG = PYTHON_DIR / "local_gpu" / "src" / "clipcart_local"
CLOUD_APP = WORKER_PKG / "cloud_app.py"
CLOUD_DIR = WORKER_PKG / "cloud"
REQ = PYTHON_DIR / "worker" / "requirements.modal.txt"

LIGHT_MODULES = ("constants", "settings", "logs", "queue_sql", "breaker", "spawn_policy", "wake", "sweep", "train_sql",
                 "lora_gc")
GPU_MODULES = ("drain", "ledger_repo", "costs", "caching_storage", "housekeep", "train")
LAPTOP_ONLY = ("ops.py",)  # operator CLI: runs on the laptop, talks to Modal; never imported by a container
BLOCKED = ("PIL", "torch", "numpy", "structlog", "boto3", "botocore", "clipcart_core", "cv2", "diffusers",
           "onnxruntime", "insightface", "clipcart_local.worker", "clipcart_local.storage", "clipcart_local.config",
           "clipcart_local.progress")
LIGHT_ALLOWED_LOCAL = {"clipcart_local", "clipcart_local.db", "clipcart_local.policy"}


# --------------------------------------------------------------------------- (a) gate
def test_import_with_gate_closed_raises_before_any_modal_call(monkeypatch):
    monkeypatch.delitem(sys.modules, "clipcart_worker.cloud_app", raising=False)
    monkeypatch.delenv(gate.ENV_VAR, raising=False)
    netguard.attempts.clear()
    with pytest.raises(gate.PaidGateClosed, match="CLIPCART_ALLOW_PAID"):
        import clipcart_worker.cloud_app  # noqa: F401
    assert netguard.attempts == []
    assert "clipcart_worker.cloud_app" not in sys.modules


@pytest.mark.parametrize("value", ["0", "true", "yes", " 1", "1 ", "", "TRUE"])
def test_only_exactly_1_would_open_the_gate(monkeypatch, value):
    monkeypatch.delitem(sys.modules, "clipcart_worker.cloud_app", raising=False)
    monkeypatch.setenv(gate.ENV_VAR, value)
    with pytest.raises(gate.PaidGateClosed):
        import clipcart_worker.cloud_app  # noqa: F401


def test_import_in_a_fresh_interpreter_with_the_gate_closed_opens_no_socket(tmp_path):
    """What `modal deploy -m clipcart_worker.cloud_app` does first: import the module. It must die on the gate,
    under the socket guard (tests/_netguard/sitecustomize.py reports any blocked network attempt)."""
    import clihelp

    env = clihelp.guarded_env(tmp_path)
    code = (
        "import sys\n"
        "try:\n"
        "    import clipcart_worker.cloud_app\n"
        "except Exception as e:\n"
        "    print(type(e).__name__)\n"
        "    sys.exit(0)\n"
        "print('IMPORTED')\n"
    )
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, timeout=120, env=env, cwd=str(PYTHON_DIR))
    err = proc.stderr.decode(errors="replace")
    assert proc.returncode == 0, err
    assert proc.stdout.decode().strip().splitlines()[-1] == "PaidGateClosed"
    assert "CLIPCART-NETGUARD-BLOCKED" not in err


# --------------------------------------------------------------------------- (b) static shape
def _tree() -> ast.Module:
    return ast.parse(CLOUD_APP.read_text(encoding="utf-8"))


def _functions() -> dict[str, ast.FunctionDef]:
    return {n.name: n for n in _tree().body if isinstance(n, ast.FunctionDef)}


def _app_function_kwargs(fn: ast.FunctionDef) -> dict[str, str]:
    for dec in fn.decorator_list:
        if isinstance(dec, ast.Call) and ast.unparse(dec.func) == "app.function":
            return {k.arg: ast.unparse(k.value) for k in dec.keywords}
    raise AssertionError(f"{fn.name} has no @app.function")


def test_gate_is_the_first_statement_after_the_imports():
    body = _tree().body
    i = 0
    while isinstance(body[i], ast.Expr) or isinstance(body[i], (ast.Import, ast.ImportFrom)):
        i += 1
    first = body[i]
    assert isinstance(first, ast.If)
    test = ast.unparse(first.test)
    assert "modal.is_local()" in test and "gate.paid_gate_open()" in test
    assert isinstance(first.body[0], ast.Raise) and "PaidGateClosed" in ast.unparse(first.body[0])


def test_module_level_imports_are_only_modal_gate_and_constants():
    mods = set()
    for n in _tree().body:
        if isinstance(n, ast.Import):
            mods |= {a.name for a in n.names}
        elif isinstance(n, ast.ImportFrom):
            mods |= {f"{n.module}.{a.name}" for a in n.names}
    assert mods == {"__future__.annotations", "os", "modal", "clipcart_worker.gate", "clipcart_worker.cloud.constants"}


def test_function_kwargs_come_from_the_constants():
    fns = _functions()
    rg, ra, wk, sw, hk = (_app_function_kwargs(fns[n]) for n in ("run_gpu", "run_analyze", "wake", "sweep", "housekeep"))
    rm = _app_function_kwargs(fns["run_media"])
    # the media pool: three containers (two story videos at full width + one for everything else), the weights
    # Volume read only for the story's face check (CLIPCART_MODELS_DIR), never a GPU
    assert rm["max_containers"] == "c.MEDIA_MAX_CONTAINERS" and c.MEDIA_MAX_CONTAINERS == 3
    assert rm["volumes"] == "{c.WEIGHTS_MOUNT: weights}" and "gpu" not in rm
    assert "CLIPCART_MODELS_DIR" in rm["env"] and "c.WEIGHTS_MOUNT" in rm["env"] and "CLIPCART_REAL_MODELS" in rm["env"]
    assert rm["timeout"] == "c.MEDIA_TIMEOUT_S" and rm["cpu"] == "c.MEDIA_CPU" and rm["memory"] == "c.MEDIA_MEMORY_MIB"
    assert rm["secrets"] == "[secret]" and rm["retries"] == "c.RETRIES"
    assert rg["image"] == "gpu_image" and rg["gpu"] == "c.GPU" and c.GPU == "L4"
    assert rg["max_containers"] == "c.RUN_WORKER_MAX_CONTAINERS" and c.RUN_WORKER_MAX_CONTAINERS == 1
    assert rg["timeout"] == "c.RUN_WORKER_TIMEOUT_S" and rg["scaledown_window"] == "c.SCALEDOWN_WINDOW_S"
    # the timeout covers a 4-image job (numImages 1-4) claimed just before the drain stops claiming
    assert c.RUN_WORKER_TIMEOUT_S >= c.DRAIN_STOP_S + c.JOB_MAX_S + 60 and c.MAX_IMAGES == 4
    assert rg["cpu"] == "(c.CPU_REQUEST, c.CPU_LIMIT)" and rg["memory"] == "c.MEMORY_MIB" and rg["retries"] == "c.RETRIES"
    assert rg["volumes"] == "{c.WEIGHTS_MOUNT: weights, c.LORA_MOUNT: loras}"
    assert ra["volumes"] == "{c.WEIGHTS_MOUNT: weights}"
    for kw in (rg, ra):
        assert "CLIPCART_MODELS_DIR" in kw["env"] and "c.CONTAINER_ENV" in kw["env"] and "BAKED_ENV" in kw["env"]
    # the photo checker never takes a GPU
    assert "gpu" not in ra and ra["cpu"] == "c.ANALYZE_CPU" and ra["timeout"] == "c.ANALYZE_TIMEOUT_S"
    assert ra["max_containers"] == "c.RUN_WORKER_MAX_CONTAINERS" and ra["scaledown_window"] == "c.ANALYZE_SCALEDOWN_S"
    for kw in (wk, sw):
        assert kw["image"] == "light_image" and "gpu" not in kw and kw["max_containers"] == "1"
        assert kw["cpu"] == "c.LIGHT_CPU" and kw["memory"] == "c.LIGHT_MEMORY_MIB"
    assert sw["retries"] == "c.RETRIES" and "retries" not in wk  # Modal web functions take no retries
    assert "gpu" not in hk and hk["schedule"] == "modal.Cron(c.HOUSEKEEP_CRON)"
    for kw in (rg, ra, wk, sw, hk):
        assert kw["secrets"] == "[secret]" and "BAKED_ENV" in kw["env"]
    assert sw["volumes"] == "{c.LORA_MOUNT: loras}" and "volumes" not in wk  # sweep GCs LoRA files; wake never
    assert sw["schedule"] == "modal.Period(minutes=SWEEP_PERIOD_MIN)" and sw["timeout"] == "c.SWEEP_TIMEOUT_S"
    assert c.SWEEP_PERIOD_MIN_BY_ENV == {"main": 30, "dev": 120}
    assert wk["timeout"] == "c.WAKE_TIMEOUT_S"
    decs = [ast.unparse(d) for d in fns["wake"].decorator_list]
    assert "modal.concurrent(max_inputs=c.WAKE_MAX_INPUTS)" in decs
    assert "modal.asgi_app(label=c.WAKE_LABEL, requires_proxy_auth=WAKE_PROXY_AUTH)" in decs
    images = {ast.unparse(t): ast.unparse(n.value) for n in _tree().body if isinstance(n, ast.Assign) for t in n.targets}
    assert "c.GPU_EXTRA_PINS" in images["gpu_image"] and "c.REQUIREMENTS_PATH" in images["gpu_image"]
    assert "c.LIGHT_PINS" in images["light_image"] and "clipcart_core" not in images["light_image"]
    assert "c.LOCAL_PKG_DIR" in images["gpu_image"] and "c.LOCAL_PKG_DIR" in images["light_image"]
    # fetch_weights is the only function without the Secret: it downloads public weights, never touches the DB
    fw = _app_function_kwargs(fns["fetch_weights"])
    assert "secrets" not in fw and "gpu" not in fw and fw["volumes"] == "{c.WEIGHTS_MOUNT: weights}"


def test_train_worker_shape():
    """M4: one A10, one container, no retries, the 2700 s timeout; mounts the weights and the LoRA Volume."""
    tw = _app_function_kwargs(_functions()["train_worker"])
    assert tw["image"] == "gpu_image" and tw["gpu"] == "c.TRAIN_GPU" and c.TRAIN_GPU == "A10"
    assert tw["max_containers"] == "c.TRAIN_MAX_CONTAINERS" and c.TRAIN_MAX_CONTAINERS == 1
    assert tw["retries"] == "c.RETRIES" and c.RETRIES == 0
    assert tw["timeout"] == "c.TRAIN_TIMEOUT_S" and c.TRAIN_TIMEOUT_S == 2700
    assert tw["scaledown_window"] == "c.TRAIN_SCALEDOWN_S" and tw["memory"] == "c.TRAIN_MEMORY_MIB"
    assert tw["cpu"] == "(c.TRAIN_CPU_REQUEST, c.TRAIN_CPU_LIMIT)" and tw["secrets"] == "[secret]"
    assert tw["volumes"] == "{c.WEIGHTS_MOUNT: weights, c.LORA_MOUNT: loras}"
    assert "schedule" not in tw and "min_containers" not in tw
    src = CLOUD_APP.read_text(encoding="utf-8")
    assert "train.train_once(train.default_deps(state, commit=loras.commit))" in src
    assert "spawn_train=train_worker.spawn" in src and "lora_reload=loras.reload" in src
    assert "lora_commit=loras.commit" in src


def test_named_objects_and_forbidden_calls():
    src = CLOUD_APP.read_text(encoding="utf-8")
    assert ("modal.Volume.from_name(c.VOLUME_NAME, environment_name=c.WEIGHTS_ENVIRONMENT, create_if_missing=False)"
            in src)
    assert "modal.Volume.from_name(c.LORA_VOLUME_NAME, create_if_missing=False)" in src
    assert "modal.Dict.from_name(c.STATE_DICT, create_if_missing=True)" in src
    assert src.count("create_if_missing=True") == 1  # only the free Dict
    assert "modal.Secret.from_name(c.SECRET_NAME)" in src
    for bad in ("min_containers", "buffer_containers", ".deploy(", ".remote(", ".run(", "app.run", "enable_output",
                ".lookup(", ".hydrate("):
        assert bad not in src, bad


def test_function_bodies_import_only_cloud_modules():
    for name, fn in _functions().items():
        for node in ast.walk(fn):
            if isinstance(node, ast.ImportFrom):
                ok = (node.module in ("clipcart_worker.cloud", "clipcart_worker.cloud.constants")
                      or name == "_stop_fetching_inputs"
                      or (name == "fetch_weights" and node.module in ("pathlib", "clipcart_core")))
                assert ok, (name, node.module)
            elif isinstance(node, ast.Import):
                assert name == "_stop_fetching_inputs" and [a.name for a in node.names] == ["modal.experimental"]


def test_m0_modal_app_is_untouched_by_m3():
    src = (WORKER_PKG / "modal_app.py").read_text(encoding="utf-8")
    assert "Secret" not in src and "cloud" not in src


# --------------------------------------------------------------------------- (c) no dotenv
def test_no_dotenv_text_in_the_cloud_code():
    container_files = [p for p in CLOUD_DIR.rglob("*.py") if p.name not in LAPTOP_ONLY]
    for p in [CLOUD_APP, *container_files]:
        text = p.read_text(encoding="utf-8")
        assert "dotenv" not in text and ".env.local" not in text, p
    assert not re.search(r"^\s*import\s+modal|^\s*from\s+modal", "\n".join(
        p.read_text(encoding="utf-8") for p in container_files), re.M), "no modal import inside cloud/"


def test_ops_secret_reads_only_the_keys_it_needs():
    """ops.py reads the env file through the repo loader and keeps ONLY the Secret's keys (never DATABASE_URL_PROD)."""
    from clipcart_worker.cloud import ops

    assert "DATABASE_URL_PROD" not in ops.SECRET_KEYS_FROM_FILE + ops.OPTIONAL_KEYS
    assert set(ops.SECRET_KEYS_FROM_FILE) == {"DATABASE_URL", "S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID",
                                              "S3_SECRET_ACCESS_KEY", "S3_BUCKET"}


# --------------------------------------------------------------------------- (d) closures
_PROBE = r"""
import importlib, importlib.abc, json, sys
root, mode = sys.argv[1], sys.argv[2]
blocked = set(json.loads(sys.argv[3]))
modules = json.loads(sys.argv[4])
if mode == "light":
    sys.path[:] = [root] + [p for p in sys.path if "site-packages" not in p.lower() and p not in ("", ".")]
else:
    sys.path[:] = [root] + [p for p in sys.path if p not in ("", ".")]

class Blocker(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name in blocked or name.split(".")[0] in blocked:
            raise ImportError(f"BLOCKED import of {name}")
        return None

if mode == "light":
    sys.meta_path.insert(0, Blocker())
before = set(sys.modules)
for m in modules:
    importlib.import_module(m)
loaded = {n: getattr(sys.modules[n], "__file__", None) for n in sys.modules if n not in before}
dists = {}
if mode == "gpu":
    import importlib.metadata as md
    dists = {k: list(v) for k, v in md.packages_distributions().items()}
print(json.dumps({"loaded": loaded, "stdlib": sorted(sys.stdlib_module_names), "dists": dists}))
"""


def _copy_tree(src: Path, dst: Path) -> None:
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))


def _probe(tmp_path: Path, mode: str, packages: list[Path], modules: list[str]) -> dict:
    root = tmp_path / "root"
    root.mkdir()
    for pkg in packages:
        _copy_tree(pkg, root / pkg.name)
    script = tmp_path / "probe.py"
    script.write_text(_PROBE, encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, "-I", str(script), str(root), mode, json.dumps(BLOCKED), json.dumps(modules)],
        capture_output=True, timeout=180, cwd=str(tmp_path),
    )
    assert proc.returncode == 0, proc.stderr.decode(errors="replace")[-3000:]
    data = json.loads(proc.stdout.decode().strip().splitlines()[-1])
    data["root"] = root
    return data


def _non_stdlib(data: dict) -> dict[str, str | None]:
    std = set(data["stdlib"])
    return {n: f for n, f in data["loaded"].items() if n.split(".")[0] not in std and not n.startswith("_")}


@pytest.fixture(scope="module")
def light_probe(tmp_path_factory) -> dict:
    tmp = tmp_path_factory.mktemp("light")
    return _probe(tmp, "light", [WORKER_PKG, LOCAL_PKG], [f"clipcart_worker.cloud.{m}" for m in LIGHT_MODULES])


@pytest.fixture(scope="module")
def gpu_probe(tmp_path_factory) -> dict:
    tmp = tmp_path_factory.mktemp("gpu")
    return _probe(tmp, "gpu", [CORE_PKG, WORKER_PKG, LOCAL_PKG], [f"clipcart_worker.cloud.{m}" for m in GPU_MODULES])


def test_light_closure_is_stdlib_plus_cloud_plus_db_and_policy(light_probe):
    extra = _non_stdlib(light_probe)
    for name in extra:
        ok = name.startswith("clipcart_worker") or name in LIGHT_ALLOWED_LOCAL
        assert ok, f"light closure pulled in {name}"
    assert "clipcart_local.worker" not in extra and "clipcart_core" not in extra
    for m in LIGHT_MODULES:
        assert f"clipcart_worker.cloud.{m}" in extra


def _imports_in_functions(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    out: set[str] = set()
    for fn in ast.walk(tree):
        if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for n in ast.walk(fn):
                if isinstance(n, ast.Import):
                    out |= {a.name for a in n.names}
                elif isinstance(n, ast.ImportFrom):
                    out.add(n.module or "")
    return out


def test_light_function_level_imports_are_safe():
    for m in LIGHT_MODULES:
        for name in _imports_in_functions(CLOUD_DIR / f"{m}.py"):
            top = name.split(".")[0]
            ok = top in sys.stdlib_module_names or name in ("psycopg", "psycopg.rows") or (
                name.startswith("clipcart_worker.cloud") or name in LIGHT_ALLOWED_LOCAL)
            assert ok, f"{m}.py imports {name} inside a function"


def _norm(dist: str) -> str:
    return re.sub(r"[-_.]+", "-", dist).lower()


def _allowed_dists() -> set[str]:
    names = {_norm(m.group(1)) for m in re.finditer(r"^([A-Za-z0-9_.\-]+)==", REQ.read_text(encoding="utf-8"), re.M)}
    return names | {_norm(p.split("==")[0]) for p in c.GPU_EXTRA_PINS}


def test_gpu_closure_uses_the_copied_sources_and_only_image_packages(gpu_probe):
    root = Path(gpu_probe["root"]).resolve()
    extra = _non_stdlib(gpu_probe)
    allowed = _allowed_dists()
    dists = gpu_probe["dists"]
    for name, f in extra.items():
        top = name.split(".")[0]
        if top.startswith("clipcart_"):
            assert f is not None and Path(f).resolve().is_relative_to(root), f"{name} loaded from {f}"
        else:
            owners = {_norm(d) for d in dists.get(top, [])}
            assert owners & allowed, f"GPU closure imports {top} ({owners or 'no dist'}), which the image does not install"
    assert "clipcart_local.config" not in extra  # its parents[4] would raise in /root
    assert "clipcart_local.worker" in extra and "clipcart_worker.cloud.drain" in extra
    assert "modal" not in {n.split(".")[0] for n in extra}


# --------------------------------------------------------------------------- (e) parents[ guard
def _parents_subscripts(path: Path) -> list[tuple[int, str]]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    allowed_ranges = [(n.lineno, n.end_lineno) for n in ast.walk(tree)
                      if isinstance(n, ast.FunctionDef) and n.name == "_parent" and path.name == "constants.py"]
    bad = []
    for n in ast.walk(tree):
        if isinstance(n, ast.Subscript):
            v = n.value
            is_parents = (isinstance(v, ast.Attribute) and v.attr == "parents") or (isinstance(v, ast.Name) and v.id == "parents")
            if is_parents and not any(a <= n.lineno <= b for a, b in allowed_ranges):
                bad.append((n.lineno, ast.unparse(n)))
    return bad


def test_no_parents_index_in_either_closure(light_probe, gpu_probe):
    files: set[Path] = {CLOUD_APP}
    for probe in (light_probe, gpu_probe):
        root = Path(probe["root"]).resolve()
        for name, f in _non_stdlib(probe).items():
            if name.split(".")[0].startswith("clipcart_") and f:
                rel = Path(f).resolve().relative_to(root)
                files.add(PYTHON_DIR / {"clipcart_core": "core/src", "clipcart_worker": "worker/src",
                                        "clipcart_local": "local_gpu/src"}[rel.parts[0]] / rel)
    assert len(files) > 10
    for p in sorted(files):
        assert _parents_subscripts(p) == [], f"{p} indexes .parents (IndexError in the flat /root layout)"


def test_parents_guard_catches_a_regression(tmp_path):
    bad = tmp_path / "m.py"
    bad.write_text("from pathlib import Path\nROOT = Path(__file__).parents[3]\n", encoding="utf-8")
    assert _parents_subscripts(bad) == [(2, "Path(__file__).parents[3]")]


def test_parent_helper_handles_the_flat_container_layout():
    assert c._parent(Path("/root/clipcart_worker/cloud/constants.py"), 4) is None
    assert c._parent(Path("/root/clipcart_worker/cloud/constants.py"), 1) == Path("/root/clipcart_worker")
    assert c.LOCAL_PKG_DIR.is_dir()
    for f in ("worker.py", "db.py", "policy.py", "progress.py", "storage.py"):
        assert (c.LOCAL_PKG_DIR / f).is_file(), f


# --------------------------------------------------------------------------- (f) modal API (offline)
def test_pinned_modal_has_the_api_we_use():
    import modal

    assert modal.__version__ == "1.7.0"
    for attr in ("concurrent", "asgi_app", "Period", "Dict", "Secret", "Volume", "is_local"):
        assert hasattr(modal, attr), attr
    assert hasattr(modal.Dict, "from_name") and hasattr(modal.Secret, "from_name")
    import modal.experimental

    assert hasattr(modal.experimental, "stop_fetching_inputs")
