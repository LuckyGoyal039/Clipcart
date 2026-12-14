"""T1: the CLI as real subprocesses (fake_cli.py and the installed `clipcart-m0` entry), free paths only.

Each child runs with the socket guard (sitecustomize), a cp1252 stdout encoding (like a Windows
console), an empty models dir and no CLIPCART_ALLOW_PAID. Every run must print exactly one
parseable ASCII JSON line on stdout and exit with the code from the table.
"""

from __future__ import annotations

import hashlib
import sys
from pathlib import Path

import pytest

import clihelp
import imgutil
from clipcart_worker.exit_codes import EXIT_TABLE

pytestmark = [pytest.mark.cli, pytest.mark.timeout(240)]


@pytest.fixture
def env_dirs(tmp_path):
    models = tmp_path / "models-empty"
    models.mkdir()
    work = tmp_path / "work dir é你"  # spaces + unicode
    work.mkdir()
    ref = work / "ref photo.png"
    ref.write_bytes(imgutil.face_png(512, 512, seed=9))
    return models, work, ref


def fake(env_dirs, *argv, extra_env=None):
    models, work, _ = env_dirs
    return clihelp.run_subprocess(clihelp.fake_cli_cmd(*argv), cwd=work, models_dir=models, extra_env=extra_env)


def real(env_dirs, *argv):
    models, work, _ = env_dirs
    return clihelp.run_subprocess(clihelp.real_cli_cmd(*argv), cwd=work, models_dir=models)


def check(run, exit_code, code=None, reason=None):
    p = run.json
    assert run.code == exit_code == p["exitCode"], (run.code, p, run.stderr[-1500:])
    if code is not None:
        assert (p["error"]["code"], p["error"]["reason"]) == (code, reason)
    return p


# ------------------------------------------------------------------ fake mode
def test_fake_generate_success_and_cross_process_determinism(env_dirs):
    _, work, ref = env_dirs
    shas = []
    for i in range(2):
        r = fake(env_dirs, "generate", "--ref", str(ref), "--prompt", "portrait", "--seed", "42", "--steps", "3",
                 "--out", str(work / f"out {i}"))
        p = check(r, 0)
        assert p["pipeline"] == "fake" and p["result"]["gpuType"] is None and p["result"]["costUsd"] == "0.000000"
        img = Path(p["result"]["image"]["path"])
        assert img.is_file() and hashlib.sha256(img.read_bytes()).hexdigest() == p["result"]["image"]["sha256"]
        shas.append(p["result"]["image"]["sha256"])
    assert shas[0] == shas[1], "fake mode must give identical pixels across processes"


def test_fake_emoji_prompt_ascii_stdout_on_cp1252(env_dirs):
    _, work, ref = env_dirs
    prompt = "portrait \U0001F600 你好 café"
    r = fake(env_dirs, "generate", "--ref", str(ref), "--prompt", prompt, "--steps", "2", "--out", str(work / "o"))
    p = check(r, 0)
    assert p["result"]["prompt"] == prompt and "\\ud83d" in r.stdout  # escaped, ASCII-only


def test_fake_seed_omitted_echoed(env_dirs):
    _, work, ref = env_dirs
    p = check(fake(env_dirs, "generate", "--ref", str(ref), "--prompt", "p", "--steps", "2", "--out", str(work / "o")), 0)
    assert 0 <= p["result"]["seed"] < 2**53


def test_fake_out_collision_and_default_out(env_dirs):
    _, work, ref = env_dirs
    (work / "taken").mkdir()
    check(fake(env_dirs, "generate", "--ref", str(ref), "--prompt", "p", "--out", str(work / "taken")), 12,
          "VALIDATION_FAILED", "output_path_unusable")
    p = check(fake(env_dirs, "generate", "--ref", str(ref), "--prompt", "p", "--steps", "2"), 0)
    assert (work / p["outDir"] / "image.webp").is_file() and Path(p["outDir"]).parts[0] == "m0-output"


@pytest.mark.parametrize(
    ("args", "exit_code", "code", "reason"),
    [
        (["generate", "--prompt", "p"], 10, "VALIDATION_FAILED", "invalid_request"),
        (["generate", "--ref", "{ref}", "--prompt", "p", "--steps", "3.5"], 10, "VALIDATION_FAILED", "invalid_request"),
        (["generate", "--ref", "{ref}", "--prompt", "p", "--seed", str(2**63)], 10, "VALIDATION_FAILED", "invalid_request"),
        (["generate", "--ref", "{ref}", "--prompt", "p", "--guidance", "nan"], 10, "VALIDATION_FAILED", "invalid_request"),
        (["generate", "--ref", "missing.png", "--prompt", "p"], 11, "VALIDATION_FAILED", "invalid_reference"),
        (["generate", "--ref", "NUL", "--prompt", "p"], 11, "VALIDATION_FAILED", "invalid_reference"),
        (["generate", "--ref", "{grey}", "--prompt", "p", "--steps", "2"], 13, "NO_FACE_IN_REFERENCE", "no_usable_face"),
        (["--fault", "oom", "generate", "--ref", "{ref}", "--prompt", "p", "--steps", "2"], 20, "GPU_OUT_OF_MEMORY", "cuda_oom"),
        (["--fault", "soft_deadline", "generate", "--ref", "{ref}", "--prompt", "p", "--steps", "2"], 21, "TIMEOUT", "soft_deadline"),
        (["--fault", "platform_timeout", "generate", "--ref", "{ref}", "--prompt", "p"], 22, "TIMEOUT", "platform_timeout"),
        (["--fault", "client_deadline", "generate", "--ref", "{ref}", "--prompt", "p"], 23, "TIMEOUT", "client_deadline"),
        (["--fault", "container_lost", "generate", "--ref", "{ref}", "--prompt", "p"], 24, "WORKER_CRASHED", "container_lost"),
        (["--fault", "weights_missing", "generate", "--ref", "{ref}", "--prompt", "p"], 30, "INTERNAL", "weights_missing"),
        (["--fault", "model_load_failed", "generate", "--ref", "{ref}", "--prompt", "p"], 31, "INTERNAL", "model_load_failed"),
        (["--fault", "accel", "generate", "--ref", "{ref}", "--prompt", "p", "--steps", "2"], 32, "INTERNAL", "cuda_error"),
        (["--fault", "nan", "generate", "--ref", "{ref}", "--prompt", "p", "--steps", "2"], 33, "INTERNAL", "non_finite_output"),
        (["--fault", "memory", "generate", "--ref", "{ref}", "--prompt", "p", "--steps", "2"], 34, "INTERNAL", "unexpected_remote"),
        (["--fault", "bad_result", "generate", "--ref", "{ref}", "--prompt", "p"], 35, "INTERNAL", "bad_remote_result"),
        (["--fault", "modal_auth", "generate", "--ref", "{ref}", "--prompt", "p"], 36, "INTERNAL", "modal_auth"),
        (["--fault", "modal_unreachable", "generate", "--ref", "{ref}", "--prompt", "p"], 37, "INTERNAL", "modal_unreachable"),
        (["--fault", "modal_error", "generate", "--ref", "{ref}", "--prompt", "p"], 38, "INTERNAL", "modal_error"),
        (["--fault", "write_fail", "generate", "--ref", "{ref}", "--prompt", "p", "--steps", "2"], 39, "INTERNAL", "output_write_failed"),
        (["--fault", "local_crash", "generate", "--ref", "{ref}", "--prompt", "p"], 40, "INTERNAL", "unexpected_local"),
    ],
)
def test_fake_cli_exit_codes(env_dirs, tmp_path, args, exit_code, code, reason):
    _, work, ref = env_dirs
    grey = work / "grey.png"
    grey.write_bytes(imgutil.uniform_png())
    argv = [a.replace("{ref}", str(ref)).replace("{grey}", str(grey)) for a in args]
    extra = {"TEMP": str(tmp_path / "t"), "TMP": str(tmp_path / "t")} if "write_fail" in args else None
    if extra:
        (tmp_path / "t").mkdir()
    p = check(fake(env_dirs, *argv, extra_env=extra), exit_code, code, reason)
    if exit_code == 39:
        assert Path(p["fallbackImagePath"]).is_file()


def test_fake_cli_ctrl_c_41(env_dirs):
    _, _, ref = env_dirs
    p = check(fake(env_dirs, "--fault", "ctrl_c", "generate", "--ref", str(ref), "--prompt", "p"), 41)
    assert p["status"] == "canceled"


def test_every_table_exit_is_reachable_for_free():
    """Every (code, reason) in the table is exercised by a T0/T1 test above or in test_cli.py (14/15 via the gate)."""
    covered = {10, 11, 12, 13, 14, 15, 20, 21, 22, 23, 24, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40}
    # 50-56 are the M4 LoRA reasons. The M0 CLI never makes them; core/tests/test_engine_lora_tiny.py,
    # test_lora_train_tiny.py, local_gpu/tests/test_lora_store.py and cloud/test_cloud_train.py raise each one.
    lora = {50, 51, 52, 53, 54, 55, 56}
    assert {r.exit for r in EXIT_TABLE} == covered | lora


# ------------------------------------------------------------------ the real entry point, free paths only
def test_real_entry_gate_closed_14(env_dirs):
    _, work, ref = env_dirs
    p = check(real(env_dirs, "generate", "--ref", str(ref), "--prompt", "portrait", "--confirm-spend"), 14,
              "GENERATION_DISABLED", "paid_gate_closed")
    assert p["worstCaseCostUsd"] == "0.274924" and p["pipeline"] == "real"
    assert "local_face_check_skipped" in p["warnings"]
    assert not (work / "m0-output").exists()


def test_real_entry_without_confirm_still_14_when_gate_closed(env_dirs):
    _, _, ref = env_dirs
    check(real(env_dirs, "generate", "--ref", str(ref), "--prompt", "portrait"), 14, "GENERATION_DISABLED", "paid_gate_closed")


@pytest.mark.parametrize(
    ("argv", "exit_code"),
    [
        (["generate", "--ref", "nope.png", "--prompt", "p"], 11),
        (["generate", "--prompt", "p"], 10),
        (["generate", "--ref", "{ref}", "--prompt", "p", "--width", "2048"], 10),
        (["setup-weights", "--confirm-spend"], 14),
        (["setup-weights"], 14),
        ([], 10),
        (["--help"], 0),
    ],
)
def test_real_entry_free_paths(env_dirs, argv, exit_code):
    _, _, ref = env_dirs
    check(real(env_dirs, *[a.replace("{ref}", str(ref)) for a in argv]), exit_code)


def test_free_paths_never_import_modal_in_a_fresh_process(env_dirs):
    models, work, ref = env_dirs
    # Smoke fixtures are made in code (independent of whether the committed fixtures exist yet).
    fx = work / "fx"
    fx.mkdir()
    (fx / "synthetic_face_a.webp").write_bytes(imgutil.face_webp(512, 512, seed=31))
    (fx / "synthetic_face_b.webp").write_bytes(imgutil.face_webp(512, 512, seed=32))
    code = (
        "import sys\n"
        "from pathlib import Path\n"
        "from clipcart_worker import cli\n"
        f"argvs = [['generate','--ref',{str(ref)!r},'--prompt','p','--confirm-spend'], ['generate','--ref','x.png','--prompt','p'],"
        " ['setup-weights','--confirm-spend'], ['--help'], ['generate','--ref',"
        f"{str(ref)!r},'--prompt','p','--steps','0']]\n"
        "codes = [cli.main(a) for a in argvs]\n"
        f"cli.FIXTURES_DIR = Path({str(work / 'no-fixtures')!r})\n"
        "codes.append(cli.main(['smoke', '--confirm-spend']))\n"
        f"cli.FIXTURES_DIR = Path({str(fx)!r})\n"
        "codes.append(cli.main(['smoke']))\n"
        "leaked = [m for m in sys.modules if m == 'modal' or m.startswith('modal.')]\n"
        "assert not leaked, leaked\n"
        "sys.stderr.write('CODES ' + ' '.join(map(str, codes)) + chr(10))\n"
    )
    proc = clihelp.run_subprocess([sys.executable, "-c", code], cwd=work, models_dir=models)
    assert proc.code == 0, proc.stderr[-2000:]
    assert "CODES 14 11 14 0 10 11 14" in proc.stderr
    assert len(proc.lines) == 7 and all(ln.isascii() for ln in proc.lines)


# ------------------------------------------------------------------ the documented `uv run` commands
def test_uv_run_fake_cli_and_exit_passthrough(env_dirs):
    models, work, ref = env_dirs
    uv = clihelp.uv_exe()
    project = str(clihelp.PYTHON_DIR)
    r = clihelp.run_subprocess(
        [uv, "run", "--project", project, "--frozen", "--offline", "python", str(clihelp.FAKE_CLI), "generate", "--ref",
         str(ref), "--prompt", "portrait", "--seed", "42", "--steps", "2", "--out", str(work / "uvout")],
        cwd=work, models_dir=models)
    check(r, 0)
    r = clihelp.run_subprocess(
        [uv, "run", "--project", project, "--frozen", "--offline", "clipcart-m0", "generate", "--ref", str(ref), "--prompt", "p"],
        cwd=work, models_dir=models)
    check(r, 14, "GENERATION_DISABLED", "paid_gate_closed")
