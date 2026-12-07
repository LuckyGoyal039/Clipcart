"""In-process CLI tests: every exit code the CLI can reach for free, the stdout contract, the gate,
and the free-check ordering. The fake backend is the same cli.main with in-process fakes."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import pytest

import fake_cli
import fakes
import imgutil
from clipcart_core.images import MAX_REFERENCE_BYTES
from clipcart_worker import cli, gate


class PaidProbeBackend:
    """A paid backend that must never be reached on free paths (gate closed or no --confirm-spend)."""

    pipeline = "real"
    paid = True
    gpu_type = "A10"

    def session(self):
        raise AssertionError("a paid session was opened on a free path")


def gen(ref: Path, *extra: str, prompt: str = "portrait photo", out: Path | None = None) -> list[str]:
    argv = ["generate", "--ref", str(ref), "--prompt", prompt, *extra]
    if out is not None:
        argv += ["--out", str(out)]
    return argv


def err_of(payload):
    e = payload["error"]
    return e["code"], e["reason"]


# ------------------------------------------------------------------ success
def test_generate_fake_success(run_main, ref_file, tmp_path, no_modal):
    out = tmp_path / "out dir ü"
    code, p = run_main(gen(ref_file, "--seed", "42", "--steps", "6", "--width", "832", "--height", "1216", out=out),
                       fake_cli.LocalBackend())
    no_modal()
    assert code == 0 and p["status"] == "succeeded" and p["error"] is None
    assert p["command"] == "generate" and p["requestId"].startswith("req_") and len(p["requestId"]) == 36
    assert p["pipeline"] == "fake" and p["worstCaseCostUsd"] == "0.000000"
    r = p["result"]
    assert r["pipeline"] == "fake" and r["gpuType"] is None and r["costUsd"] == "0.000000"
    assert r["seed"] == 42 and r["settings"]["width"] == 832 and r["settings"]["steps"] == 6
    assert r["faceDetected"] is True and isinstance(r["scores"]["arcface"], float)
    assert "local_face_check_skipped" in r["warnings"]
    assert r["timings"]["totalMs"] >= r["timings"]["runMs"] >= 0
    img = Path(r["image"]["path"])
    assert img == out / "image.webp" and img.is_file()
    data = img.read_bytes()
    assert hashlib.sha256(data).hexdigest() == r["image"]["sha256"] and len(data) == r["image"]["bytes"]
    on_disk = json.loads((out / "result.json").read_text(encoding="ascii"))
    assert on_disk == p, "result.json holds the same object as stdout"


def test_fake_is_deterministic(run_main, ref_file, tmp_path):
    shas = []
    for i in range(2):
        _, p = run_main(gen(ref_file, "--seed", "7", "--steps", "3", out=tmp_path / f"o{i}"), fake_cli.LocalBackend())
        shas.append(p["result"]["image"]["sha256"])
    assert shas[0] == shas[1]


def test_seed_omitted_is_drawn_below_2_53_and_echoed(run_main, ref_file, tmp_path):
    backend = fake_cli.LocalBackend()
    _, p = run_main(gen(ref_file, "--steps", "2", out=tmp_path / "o"), backend)
    seed = p["result"]["seed"]
    assert 0 <= seed < 2**53
    assert backend.requests[0]["seed"] == seed


def test_emoji_and_unicode_prompt_ascii_stdout(run_main, ref_file, tmp_path):
    prompt = "portrait \U0001F600 café 你好 مرحبا"
    _, p = run_main(gen(ref_file, "--steps", "2", prompt=prompt, out=tmp_path / "o"), fake_cli.LocalBackend())
    assert p["result"]["prompt"] == prompt


def test_default_out_dir_is_unique_per_run(run_main, ref_file, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _, p1 = run_main(gen(ref_file, "--steps", "2"), fake_cli.LocalBackend())
    _, p2 = run_main(gen(ref_file, "--steps", "2"), fake_cli.LocalBackend())
    d1, d2 = Path(p1["outDir"]), Path(p2["outDir"])
    assert d1.parent == d2.parent == Path("m0-output") and d1 != d2
    assert d1.name == p1["requestId"] and (tmp_path / d1 / "image.webp").is_file()


def test_no_face_in_output_exit_0(run_main, ref_file, tmp_path):
    _, p = run_main(gen(ref_file, "--steps", "2", prompt="empty beach at sunset, no people", out=tmp_path / "o"),
                    fake_cli.LocalBackend())
    assert p["exitCode"] == 0 and p["result"]["faceDetected"] is False and p["result"]["scores"]["arcface"] is None


# ------------------------------------------------------------------ 10: flags
@pytest.mark.parametrize(
    "extra",
    [
        ["--steps", "3.5"], ["--steps", "true"], ["--steps", "nan"], ["--steps", "1e3"], ["--steps", "1_0"],
        ["--steps", "١٢"], ["--steps", ""], ["--steps", "0"], ["--steps", "51"],
        ["--seed", "-1"], ["--seed", str(2**63)], ["--seed", "3.5"], ["--seed", "abc"], ["--seed", "9" * 5000],
        ["--guidance", "nan"], ["--guidance", "inf"], ["--guidance", "-inf"], ["--guidance", "0.99"], ["--guidance", "15.01"],
        ["--guidance", "true"], ["--guidance", "0x10"], ["--guidance", "1e999"],
        ["--width", "1000"], ["--width", "1024.0"], ["--height", "2048"],
        ["--identity-strength", "-0.1"], ["--identity-strength", "1.51"], ["--identity-strength", "NaN"],
    ],
)
def test_bad_numbers_exit_10(run_main, ref_file, tmp_path, extra, no_modal):
    code, p = run_main(gen(ref_file, *extra, out=tmp_path / "o"), PaidProbeBackend())
    no_modal()
    assert code == 10 and err_of(p) == ("VALIDATION_FAILED", "invalid_request")
    assert p["error"]["errors"] and all(e["path"] for e in p["error"]["errors"])
    assert not (tmp_path / "o").exists()


def test_bad_number_paths(run_main, ref_file, tmp_path):
    _, p = run_main(gen(ref_file, "--steps", "x", "--guidance", "nan", "--seed", "1.5", out=tmp_path / "o"), PaidProbeBackend())
    assert sorted(e["path"] for e in p["error"]["errors"]) == ["seed", "settings.guidanceScale", "settings.steps"]


@pytest.mark.parametrize(
    "argv",
    [
        [],
        ["frobnicate"],
        ["generate"],
        ["generate", "--prompt", "x"],
        ["generate", "--ref", "a.png"],
        ["generate", "--ref", "a.png", "--prompt", "x", "--bogus"],
        ["generate", "--ref", "a.png", "--prompt", "x", "--conf"],  # no abbreviations
        ["smoke", "extra"],
        ["--version"],
    ],
)
def test_usage_errors_exit_10_never_2(run_main, argv, no_modal):
    code, p = run_main(argv, PaidProbeBackend())
    no_modal()
    assert code == 10 and err_of(p) == ("VALIDATION_FAILED", "invalid_request")


@pytest.mark.parametrize("prompt", ["", "   ", "a\x01b", "x" * 1001])
def test_bad_prompt_exit_10(run_main, ref_file, tmp_path, prompt):
    code, p = run_main(gen(ref_file, prompt=prompt, out=tmp_path / "o"), PaidProbeBackend())
    assert code == 10 and p["error"]["errors"][0]["path"] == "prompt"


def test_negative_prompt_limit(run_main, ref_file, tmp_path):
    code, _ = run_main(gen(ref_file, "--negative-prompt", "n" * 501, out=tmp_path / "o"), PaidProbeBackend())
    assert code == 10
    code, p = run_main(gen(ref_file, "--negative-prompt", "n" * 500, "--steps", "2", out=tmp_path / "o2"), fake_cli.LocalBackend())
    assert code == 0 and p["result"]["negativePrompt"] == "n" * 500


def test_help_is_one_json_line(run_main, no_modal):
    code, p = run_main(["--help"])
    no_modal()
    assert code == 0 and p["command"] == "help"
    code, p = run_main(["generate", "--help"])
    assert code == 0


# ------------------------------------------------------------------ 11: reference file
def test_reference_problems_exit_11(run_main, tmp_path, no_modal):
    cases = {
        "missing": tmp_path / "nope.png",
        "dir": tmp_path,
        "empty": tmp_path / "empty.png",
        "text": tmp_path / "text.jpg",
        "gif": tmp_path / "anim.gif",
        "big": tmp_path / "big.png",
        "nul": Path("NUL"),
        "con": Path("CON"),
        "con-ext": tmp_path / "con.png",
    }
    cases["empty"].write_bytes(b"")
    cases["text"].write_text("not an image")
    cases["gif"].write_bytes(imgutil.encode(imgutil.face_like_rgb(300, 300), "GIF"))
    cases["big"].write_bytes(b"\x89PNG" + b"\x00" * MAX_REFERENCE_BYTES)
    for name, path in cases.items():
        code, p = run_main(gen(path, out=tmp_path / f"o-{name}"), PaidProbeBackend())
        assert code == 11, name
        assert err_of(p) == ("VALIDATION_FAILED", "invalid_reference"), name
    no_modal()


def test_reference_at_exact_limit_accepted(run_main, tmp_path):
    import struct
    import zlib

    base = imgutil.face_png(300, 300)
    pad = MAX_REFERENCE_BYTES - len(base) - 12
    chunk = struct.pack(">I", pad) + b"zzZz" + b"\x00" * pad + struct.pack(">I", zlib.crc32(b"zzZz" + b"\x00" * pad) & 0xFFFFFFFF)
    i = base.rindex(b"IEND") - 4
    ref = tmp_path / "exact.png"
    ref.write_bytes(base[:i] + chunk + base[i:])
    assert ref.stat().st_size == MAX_REFERENCE_BYTES
    code, _ = run_main(gen(ref, "--steps", "2", out=tmp_path / "o"), fake_cli.LocalBackend())
    assert code == 0


def test_reference_stat_before_read(run_main, tmp_path, monkeypatch):
    big = tmp_path / "big.png"
    big.write_bytes(b"\x00" * (MAX_REFERENCE_BYTES + 1))
    opened = []
    real_open = open

    def spy_open(file, *a, **k):
        if str(file) == str(big):
            opened.append(file)
        return real_open(file, *a, **k)

    monkeypatch.setattr("builtins.open", spy_open)
    code, _ = run_main(gen(big, out=tmp_path / "o"), PaidProbeBackend())
    assert code == 11 and opened == []


# ------------------------------------------------------------------ 12: --out
def test_out_problems_exit_12(run_main, ref_file, tmp_path, no_modal):
    exists = tmp_path / "exists"
    exists.mkdir()
    file_out = tmp_path / "afile"
    file_out.write_text("x")
    for out in (exists, file_out, tmp_path / "missing-parent" / "o", Path("NUL"), Path("COM1")):
        code, p = run_main(gen(ref_file, out=out), PaidProbeBackend())
        assert code == 12 and err_of(p) == ("VALIDATION_FAILED", "output_path_unusable"), out
    code, _ = run_main(gen(ref_file) + ["--out", ""], PaidProbeBackend())
    assert code == 12
    no_modal()


# ------------------------------------------------------------------ 13
def test_no_face_reference_exit_13_remote(run_main, tmp_path):
    ref = tmp_path / "grey.png"
    ref.write_bytes(imgutil.uniform_png(512, 512))
    code, p = run_main(gen(ref, out=tmp_path / "o"), fake_cli.LocalBackend())
    assert code == 13 and err_of(p) == ("NO_FACE_IN_REFERENCE", "no_usable_face")
    assert p["error"]["details"] == {"cause": "none"} and p["timings"]["stagesMs"].get("generate") is None


def test_no_face_reference_exit_13_local_before_any_session(run_main, tmp_path, monkeypatch, no_modal):
    """With local face models present, NO_FACE is caught on the laptop for free (no session opened)."""
    import clipcart_core.face as face_mod

    monkeypatch.setattr(face_mod, "face_models_present", lambda d: True)
    monkeypatch.setattr(face_mod, "InsightFaceAnalyzer", lambda d, threads=2: fakes.FakeFaceAnalyzer())
    ref = tmp_path / "grey.png"
    ref.write_bytes(imgutil.uniform_png(512, 512))
    backend = PaidProbeBackend()
    code, p = run_main(gen(ref, out=tmp_path / "o"), backend)
    no_modal()
    assert code == 13 and p["error"]["details"]["cause"] == "none"


# ------------------------------------------------------------------ 14 / 15: Gate G (no Modal import)
def test_gate_closed_exit_14(run_main, ref_file, tmp_path, no_modal):
    code, p = run_main(gen(ref_file, "--confirm-spend", out=tmp_path / "o"), PaidProbeBackend())
    no_modal()
    assert code == 14 and err_of(p) == ("GENERATION_DISABLED", "paid_gate_closed")
    assert p["worstCaseCostUsd"] == "0.274924" and not (tmp_path / "o").exists()


def test_gate_open_without_confirm_is_dry_run_15(run_main, ref_file, tmp_path, monkeypatch, no_modal):
    # The env var is never set by tests; the gate function itself is patched open.
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    code, p = run_main(gen(ref_file, out=tmp_path / "o"), PaidProbeBackend())
    no_modal()
    assert code == 15 and err_of(p) == ("GENERATION_DISABLED", "spend_not_confirmed")
    assert p["worstCaseCostUsd"] == "0.274924" and "0.274924" in p["error"]["message"]


def test_free_checks_run_before_the_gate(run_main, ref_file, tmp_path):
    code, _ = run_main(gen(ref_file, "--steps", "99", "--confirm-spend", out=tmp_path / "o"), PaidProbeBackend())
    assert code == 10
    code, _ = run_main(gen(tmp_path / "missing.png", "--confirm-spend", out=tmp_path / "o"), PaidProbeBackend())
    assert code == 11
    (tmp_path / "exists").mkdir()
    code, _ = run_main(gen(ref_file, "--confirm-spend", out=tmp_path / "exists"), PaidProbeBackend())
    assert code == 12


def _write_fixtures(d: Path) -> Path:
    d.mkdir(parents=True, exist_ok=True)
    (d / cli.FIXTURE_A).write_bytes(imgutil.face_webp(512, 512, seed=11))
    (d / cli.FIXTURE_B).write_bytes(imgutil.face_webp(512, 512, seed=12))
    return d


@pytest.mark.parametrize("command", ["setup-weights", "smoke"])
def test_paid_commands_gate_and_confirm(run_main, tmp_path, monkeypatch, command, no_modal):
    monkeypatch.setattr(cli, "FIXTURES_DIR", _write_fixtures(tmp_path / "fx"))
    monkeypatch.chdir(tmp_path)
    code, p = run_main([command, "--confirm-spend"], PaidProbeBackend())
    assert code == 14 and err_of(p) == ("GENERATION_DISABLED", "paid_gate_closed")
    monkeypatch.setattr(gate, "paid_gate_open", lambda: True)
    code, p = run_main([command], PaidProbeBackend())
    assert code == 15 and err_of(p) == ("GENERATION_DISABLED", "spend_not_confirmed")
    assert p["worstCaseCostUsd"] == {"setup-weights": "0.241022", "smoke": "0.370550"}[command]
    no_modal()
    assert not (tmp_path / "m0-output").exists()


def test_smoke_without_fixtures_is_11_before_gate(run_main, tmp_path, monkeypatch):
    monkeypatch.setattr(cli, "FIXTURES_DIR", tmp_path / "no-fixtures")
    code, p = run_main(["smoke", "--confirm-spend"], PaidProbeBackend())
    assert code == 11


# ------------------------------------------------------------------ remote/client failures through the fake backend
@pytest.mark.parametrize(
    ("fault", "exit_code", "code", "reason"),
    [
        ("oom", 20, "GPU_OUT_OF_MEMORY", "cuda_oom"),
        ("soft_deadline", 21, "TIMEOUT", "soft_deadline"),
        ("platform_timeout", 22, "TIMEOUT", "platform_timeout"),
        ("client_deadline", 23, "TIMEOUT", "client_deadline"),
        ("container_lost", 24, "WORKER_CRASHED", "container_lost"),
        ("output_expired", 24, "WORKER_CRASHED", "container_lost"),
        ("weights_missing", 30, "INTERNAL", "weights_missing"),
        ("model_load_failed", 31, "INTERNAL", "model_load_failed"),
        ("accel", 32, "INTERNAL", "cuda_error"),
        ("nan", 33, "INTERNAL", "non_finite_output"),
        ("runtime", 34, "INTERNAL", "unexpected_remote"),
        ("memory", 34, "INTERNAL", "unexpected_remote"),
        ("bad_result", 35, "INTERNAL", "bad_remote_result"),
        ("deserialization", 35, "INTERNAL", "bad_remote_result"),
        ("modal_auth", 36, "INTERNAL", "modal_auth"),
        ("modal_unreachable", 37, "INTERNAL", "modal_unreachable"),
        ("modal_error", 38, "INTERNAL", "modal_error"),
    ],
)
def test_fault_exit_codes(run_main, ref_file, tmp_path, fault, exit_code, code, reason):
    c, p = run_main(gen(ref_file, "--steps", "2", out=tmp_path / "o"), fake_cli.LocalBackend(fault))
    assert c == exit_code and p["status"] == "failed" and err_of(p) == (code, reason)
    assert p["result"] is None and not (tmp_path / "o" / "image.webp").exists()
    from clipcart_core.errors import reason_spec

    assert p["error"]["retryable"] == reason_spec(code, reason).retryable


def test_ctrl_c_exit_41(run_main, ref_file, tmp_path):
    code, p = run_main(gen(ref_file, out=tmp_path / "o"), fake_cli.LocalBackend("ctrl_c"))
    assert code == 41 and p["status"] == "canceled" and p["requestId"].startswith("req_")


def test_unexpected_local_exit_40(run_main, ref_file, tmp_path):
    code, p = run_main(gen(ref_file, out=tmp_path / "o"), fake_cli.LocalBackend("local_crash"))
    assert code == 40 and err_of(p) == ("INTERNAL", "unexpected_local")
    assert "fake local crash" not in json.dumps(p)


def test_output_write_failure_exit_39_keeps_image(run_main, ref_file, tmp_path, monkeypatch):
    monkeypatch.setattr(cli.tempfile, "gettempdir", lambda: str(tmp_path / "tmp"))

    def fail(*a, **k):
        raise OSError("disk full")

    monkeypatch.setattr(cli, "_write_outputs", fail)
    code, p = run_main(gen(ref_file, "--steps", "2", out=tmp_path / "o"), fake_cli.LocalBackend())
    assert code == 39 and err_of(p) == ("INTERNAL", "output_write_failed")
    fallback = Path(p["fallbackImagePath"])
    assert fallback == tmp_path / "tmp" / "clipcart" / f"{p['requestId']}.webp"
    assert hashlib.sha256(fallback.read_bytes()).hexdigest() == p["result"]["image"]["sha256"]


def test_stdout_restored_and_logs_on_stderr(ref_file, tmp_path, capsys):
    before = sys.stdout
    cli.main(gen(ref_file, "--steps", "2", out=tmp_path / "o"), fake_cli.LocalBackend())
    assert sys.stdout is before
    cap = capsys.readouterr()
    assert len(cap.out.strip().splitlines()) == 1
    assert '"msg"' in cap.err  # structlog lines go to stderr


def test_main_catch_all_exit_40(run_main, monkeypatch):
    monkeypatch.setattr(cli, "_dispatch", lambda argv, backend: (_ for _ in ()).throw(ValueError("x")))
    code, p = run_main(["generate"])
    assert code == 40


# ------------------------------------------------------------------ fetch-local
def test_fetch_local_free_and_no_modal(run_main, monkeypatch, tmp_path, no_modal):
    from clipcart_core import weights

    calls = []
    monkeypatch.setattr(weights, "fetch", lambda d, include_diffusion: calls.append((d, include_diffusion)) or {"noop": True})
    code, p = run_main(["fetch-local"])
    assert code == 0 and p["summary"] == {"noop": True} and calls[0][1] is False
    code, _ = run_main(["fetch-local", "--with-diffusion"])
    assert calls[1][1] is True
    no_modal()

    def boom(d, include_diffusion):
        raise weights.WeightsError("x.onnx: sha256 mismatch")

    monkeypatch.setattr(weights, "fetch", boom)
    code, p = run_main(["fetch-local"])
    assert code == 30 and err_of(p) == ("INTERNAL", "weights_missing")


# ------------------------------------------------------------------ remote result validation
def _good_outcome(run_main, ref_file, tmp_path):
    from clipcart_core.job import run_job
    from clipcart_core.timing import Deadline

    world = fakes.FakeWorld()
    return run_job({"prompt": "p", "seed": 1, "settings": {"steps": 2}}, imgutil.face_png(), engine=fakes.FakeEngine(world),
                   faces=fakes.FakeFaceAnalyzer(world), request_id="req_a", cold_start_ms=0, gpu_type=None,
                   deadline=Deadline(270))


@pytest.mark.parametrize(
    "mutate",
    [
        lambda o: o.update(requestId="req_other"),
        lambda o: o.update(imageWebp=b"different"),
        lambda o: o.update(extra=1),
        lambda o: o.pop("retire"),
        lambda o: o["result"].update(faceDetected=False),
        lambda o: o["result"]["scores"].update(arcface=1.5),
        lambda o: o["result"].update(costUsd="0.1"),
        lambda o: o["result"].update(seed="1"),
        lambda o: o.update(status="weird"),
        lambda o: o.update(error={"code": "INTERNAL"}),
    ],
)
def test_validate_remote_outcome_rejects(run_main, ref_file, tmp_path, mutate):
    from clipcart_core.errors import JobError

    o = _good_outcome(run_main, ref_file, tmp_path)
    assert cli.validate_remote_outcome(dict(o), "req_a")
    mutate(o)
    with pytest.raises(JobError) as ei:
        cli.validate_remote_outcome(o, "req_a")
    assert ei.value.reason == "bad_remote_result"


def test_validate_remote_failure_outcome():
    from clipcart_core.errors import ErrorCode, JobError
    from clipcart_core.job import load_error_outcome

    o = load_error_outcome(JobError(ErrorCode.INTERNAL, "weights_missing", "m", stage="load"), "req_b", 0)
    assert cli.validate_remote_outcome(o, "req_b")["error"]["reason"] == "weights_missing"
    o["error"]["retryable"] = True
    with pytest.raises(JobError):
        cli.validate_remote_outcome(o, "req_b")
    # A client-only reason can never come from the remote.
    o2 = load_error_outcome(JobError(ErrorCode.INTERNAL, "modal_auth", "m", stage="x"), "req_c", 0)
    with pytest.raises(JobError):
        cli.validate_remote_outcome(o2, "req_c")


def test_strict_number_parsers():
    assert cli.parse_int_strict("42") == 42 and cli.parse_int_strict("-1") == -1 and cli.parse_int_strict("+7") == 7
    for bad in ("3.5", "true", "nan", "inf", "1e3", "", " 1", "1 ", "0x1", "١", "1_0"):
        with pytest.raises(ValueError):
            cli.parse_int_strict(bad)
    assert cli.parse_float_strict("5") == 5.0 and cli.parse_float_strict(".5") == 0.5 and cli.parse_float_strict("1e-1") == 0.1
    for bad in ("nan", "NaN", "inf", "-inf", "Infinity", "true", "1e999", "", "0x10", "1,5", "٥"):
        with pytest.raises(ValueError):
            cli.parse_float_strict(bad)


def test_windows_device_names():
    for name in ("NUL", "nul", "CON", "con.png", "COM1", "LPT9.txt", "AUX", "PRN", "NUL "):
        assert cli.is_windows_device_name(Path(name)), name
    for name in ("null.png", "console.jpg", "COM10", "photo.png"):
        assert not cli.is_windows_device_name(Path(name)), name


def test_image_arrays_never_in_payload(run_main, ref_file, tmp_path):
    _, p = run_main(gen(ref_file, "--steps", "2", out=tmp_path / "o"), fake_cli.LocalBackend())
    text = json.dumps(p)
    assert "imageWebp" not in text and "embedding" not in text


def test_broken_local_face_models_skip_the_optional_check(run_main, ref_file, tmp_path, monkeypatch):
    import clipcart_core.face as face_mod

    class Exploding(fakes.FakeFaceAnalyzer):
        def detect(self, rgb):
            raise RuntimeError("onnxruntime: invalid model")

    monkeypatch.setattr(face_mod, "face_models_present", lambda d: True)
    monkeypatch.setattr(face_mod, "InsightFaceAnalyzer", lambda d, threads=2: Exploding())
    code, p = run_main(gen(ref_file, "--confirm-spend", out=tmp_path / "o"), PaidProbeBackend())
    assert code == 14 and "local_face_check_skipped" in p["warnings"]


def test_fake_cli_unknown_fault_is_a_usage_error(capsys):
    code = fake_cli.main(["--fault", "nope", "generate"])
    lines = capsys.readouterr().out.strip().splitlines()
    assert code == 10 and len(lines) == 1 and json.loads(lines[0])["error"]["reason"] == "invalid_request"
