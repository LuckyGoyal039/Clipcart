"""CI helper: run the local_gpu fast tests inside the ai_worker/ workspace venv (CPU torch).

ai_worker/local_gpu/uv.lock is Windows + CUDA 13.0 only (torch 2.14.1+cu130, about 2.6 GB). CI needs
no CUDA: the fast tests use fakes and only touch torch exception classes. So CI reuses the
workspace venv and installs, with --no-deps, only the packages local_gpu adds on top (psycopg,
boto3 and their deps) at the exact versions in local_gpu/uv.lock.

That shortcut is honest only while both locks agree on every package they share. This script fails
(exit 1, one DRIFT line per package) when they do not, or when a constraint-dependencies pin in
local_gpu/pyproject.toml differs from ai_worker/uv.lock. torch and the CUDA stack are the one allowed
difference.

Usage (any cwd):  python scripts/ci/local_gpu_extras.py OUT_REQUIREMENTS_TXT
"""
from __future__ import annotations

import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ALLOWED_TO_DIFFER = re.compile(r"^(torch|nvidia-.*|triton)$")


def norm(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def lock_versions(path: Path) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for p in tomllib.loads(path.read_text(encoding="utf-8")).get("package", []):
        if "registry" in p.get("source", {}):  # skips our editable/path packages
            out.setdefault(norm(p["name"]), set()).add(p["version"])
    return out


def main(out_file: str) -> int:
    ws = lock_versions(ROOT / "ai_worker" / "uv.lock")
    gpu = lock_versions(ROOT / "ai_worker" / "local_gpu" / "uv.lock")
    pyproject = tomllib.loads((ROOT / "ai_worker" / "local_gpu" / "pyproject.toml").read_text(encoding="utf-8"))
    drift = []
    for spec in pyproject["tool"]["uv"].get("constraint-dependencies", []):
        name, _, version = spec.partition("==")
        n = norm(name)
        if n in ws and version not in ws[n]:
            drift.append(f"{n}: constraint {version} in local_gpu/pyproject.toml, ai_worker/uv.lock has {sorted(ws[n])}")
    for n in sorted(set(ws) & set(gpu)):
        if ws[n] != gpu[n] and not ALLOWED_TO_DIFFER.match(n):
            drift.append(f"{n}: local_gpu/uv.lock {sorted(gpu[n])}, ai_worker/uv.lock {sorted(ws[n])}")
    if drift:
        for d in drift:
            print(f"DRIFT {d}", file=sys.stderr)
        print("Fix: re-export the constraints from ai_worker/uv.lock into local_gpu/pyproject.toml (see its"
              " comment), then `uv lock` in ai_worker/local_gpu.", file=sys.stderr)
        return 1
    extras = sorted(f"{n}=={v}" for n, vs in gpu.items()
                    if n not in ws and not ALLOWED_TO_DIFFER.match(n) for v in vs)
    Path(out_file).write_text("\n".join(extras) + "\n", encoding="utf-8")
    print(f"{len(extras)} extra packages for local_gpu: {', '.join(extras)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
