"""Hostile: no secrets and no face images in logs, the ledger, run state or published artefacts.

Plan refs: §4 'The env comes from clipcart_local.config.Settings. Values are never printed.';
§4 step 6 'stderr gets one line per image (k/N, s/img, ETA). stdout gets one final ASCII JSON line.';
R8/R9 (no images or private data in the published summary); §7 e2e 'no paths or private codes appear'.
"""

from __future__ import annotations

import base64
import json
import re

import pytest

import h3util as hu
from clipcart_bench import cli, publish, sync

SECRETS = {
    "DATABASE_URL": "postgresql" + "://benchuser:H3pw-Zq81xKk" + "@127.0.0.1:1/clipcart",  # split: not a real DSN
    "S3_ENDPOINT": "https://h3-endpoint-7781.example.invalid",
    "S3_REGION": "auto",
    "S3_ACCESS_KEY_ID": "H3AKIA0000LEAKCHECK",
    "S3_SECRET_ACCESS_KEY": "h3SecretAccessKey/abcdefLEAK",
    "S3_BUCKET": "h3-bucket-leakcheck",
    "BETTER_AUTH_SECRET": "h3-better-auth-secret-LEAK",
    "MODAL_TOKEN_SECRET": "h3-modal-token-LEAK",
}
NEEDLES = ["H3pw-Zq81xKk", "h3-endpoint-7781", "H3AKIA0000LEAKCHECK", "h3SecretAccessKey", "h3-bucket-leakcheck",
           "h3-better-auth-secret", "h3-modal-token"]
RIFF_B64 = base64.b64encode(b"RIFF").decode()[:4]  # 'UklG'


def test_run_status_report_never_print_or_store_env_secrets(bench, monkeypatch, capsys):
    for k, v in SECRETS.items():
        monkeypatch.setenv(k, v)
    assert bench.main(["run", "--mode", "smoke", "--name", "h3-secrets", "--no-warmup", "--subjects", "S01"]) == 0
    assert bench.main(["status", "h3-secrets"]) == 0
    assert bench.main(["report", "h3-secrets", "--variant", "public", "--b", "50"]) == 0
    out = capsys.readouterr()
    blob = out.out + out.err + hu.all_text(bench.home)
    assert not [n for n in NEEDLES if n in blob]


def test_stdout_is_one_ascii_json_line_and_stderr_has_one_progress_line_per_image(h3_run3_template):
    """§4 step 6."""
    out = h3_run3_template["stdout"]
    lines = [x for x in out.splitlines() if x.strip()]
    assert len(lines) == 1 and lines[0].isascii()
    j = json.loads(lines[0])
    assert j["status"] == "done" and j["total"] == 12
    prog = [x for x in h3_run3_template["stderr"].splitlines() if re.match(r"^\[\d+/12\] ", x)]
    assert len(prog) == 12 and all("s/img" in x and "ETA" in x for x in prog)


def test_ledger_state_and_summaries_hold_no_image_bytes(run3):
    """Images live in images/ and thumbs/ as files; nothing text-based embeds a picture."""
    for name in ("ledger.jsonl", "run.json", "meta.json", "summary.json", "summary-local.json"):
        t = (run3 / name).read_text()
        assert "RIFF" not in t and RIFF_B64 not in t and "data:image" not in t, name
    for line in (run3 / "ledger.jsonl").read_text().splitlines():
        rec = json.loads(line)
        assert len(line) < 4000, "a ledger line is suspiciously large (embedded payload?)"
        assert rec["image"] is None or rec["image"].startswith("images/")


def test_public_summary_has_no_paths_embeddings_or_local_only_fields(run3, tmp_path):
    hu.as_quick(run3)
    s = publish.stage(run3, tmp_path)["summary"]
    text = json.dumps(s)
    for bad in ("clipEmb", "otherScores", "embedding", "arcface_ref", "images/", "thumbs/",
                "subjects-private", "summary-local", "ledger", ":\\\\", str(tmp_path).replace("\\", "\\\\"),
                str(run3.parent).replace("\\", "\\\\"), "AppData", "OneDrive", "LOCALAPPDATA", "imageSha256"):
        assert bad not in text, bad
    assert s["variant"] == "public"


def test_sync_rows_and_run_params_hold_no_local_paths_or_image_data(run3):
    p = sync.plan_sync(run3)
    flat = json.dumps(p["run"], default=str) + json.dumps(p["rows"], default=str)
    assert str(run3) not in flat and "AppData" not in flat and "images/" not in flat and RIFF_B64 not in flat
    assert all(r[10] is None or r[10].startswith("bench/") for r in p["rows"])


def test_a_failing_sync_does_not_reveal_the_database_password(bench, monkeypatch, tmp_path, capsys):
    """§4: env values are never printed. A refused/failed connection must not echo the DSN."""
    pytest.importorskip("psycopg")
    pytest.importorskip("clipcart_local.config")
    assert bench.main(["run", "--mode", "smoke", "--name", "h3-dsn", "--no-warmup", "--subjects", "S01"]) == 0
    env_file = tmp_path / "fake.env"
    env_file.write_text("\n".join(f"{k}={v}" for k, v in SECRETS.items()) + "\n")
    monkeypatch.setenv("CLIPCART_ENV_FILE", str(env_file))
    for k in SECRETS:
        monkeypatch.delenv(k, raising=False)
    caught = ""
    try:
        bench.main(["sync", "h3-dsn", "--schema", "h3_nowhere"])
    except BaseException as exc:  # noqa: BLE001 - we only inspect what would reach a terminal
        import traceback

        caught = "".join(traceback.format_exception(exc))
    out = capsys.readouterr()
    blob = out.out + out.err + caught
    assert "H3pw-Zq81xKk" not in blob and "h3SecretAccessKey" not in blob
