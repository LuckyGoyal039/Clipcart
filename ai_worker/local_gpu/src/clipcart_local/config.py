"""Settings for the local worker, read from an env file. Values are never printed or logged.

The file is CLIPCART_ENV_FILE, else <repo root>/.env.local. Variables already set in the process
environment win over the file (so a shell can override one value for a test).
"""

from __future__ import annotations

import os
import socket
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

REQUIRED = ("DATABASE_URL", "S3_ENDPOINT", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET")
# Optional keys (video, voice and talking engines, ffmpeg paths): read from the file too; the process environment
# wins as above.
OPTIONAL = ("CLIPCART_VIDEO_ENGINE", "CLIPCART_FFMPEG", "CLIPCART_FFPROBE", "CLIPCART_TTS_ENGINE",
            "CLIPCART_TALKING_ENGINE")
# ai_worker/local_gpu/src/clipcart_local/config.py -> repo root is parents[4]
REPO_ROOT = Path(__file__).resolve().parents[4]


def default_env_file(repo_root: Path = REPO_ROOT) -> Path:
    """CLIPCART_ENV_FILE, else <repo root>/.env.local. In a git worktree (where .git is a file and
    .env.local is absent) it falls back to the main checkout's .env.local."""
    env = os.environ.get("CLIPCART_ENV_FILE")
    if env:
        return Path(env)
    here = repo_root / ".env.local"
    dotgit = repo_root / ".git"
    if not here.is_file() and dotgit.is_file():
        text = dotgit.read_text(encoding="utf-8", errors="replace").strip()
        if text.startswith("gitdir:"):
            gitdir = Path(text[len("gitdir:") :].strip())  # <main>/.git/worktrees/<name>
            if gitdir.parent.name == "worktrees" and gitdir.parent.parent.name == ".git":
                main = gitdir.parent.parent.parent / ".env.local"
                if main.is_file():
                    return main
    return here


def parse_env_text(text: str) -> dict[str, str]:
    """Minimal dotenv parser: KEY=VALUE lines, # comments, optional `export `, optional quotes."""
    out: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        elif " #" in value:
            value = value.split(" #", 1)[0].rstrip()
        if key:
            out[key] = value
    return out


def load_env(path: Path | None = None, environ: Mapping[str, str] | None = None) -> dict[str, str]:
    path = Path(path) if path is not None else default_env_file()
    environ = os.environ if environ is None else environ
    values: dict[str, str] = {}
    if path.is_file():
        values.update(parse_env_text(path.read_text(encoding="utf-8-sig")))
    for k in (*REQUIRED, *OPTIONAL):
        if environ.get(k):
            values[k] = environ[k]
    return values


@dataclass(frozen=True)
class Settings:
    database_url: str = field(repr=False)
    s3_endpoint: str = field(repr=False)
    s3_region: str
    s3_access_key_id: str = field(repr=False)
    s3_secret_access_key: str = field(repr=False)
    s3_bucket: str = field(repr=False)
    worker_id: str = ""
    video_engine: str | None = None  # CLIPCART_VIDEO_ENGINE (None -> kenburns)
    ffmpeg: str | None = None  # CLIPCART_FFMPEG (None -> PATH)
    ffprobe: str | None = None  # CLIPCART_FFPROBE (None -> PATH)
    tts_engine: str | None = None  # CLIPCART_TTS_ENGINE (None -> tones; sapi is dev-only, kokoro_modal for prod)
    talking_engine: str | None = None  # CLIPCART_TALKING_ENGINE (None -> audiopulse)

    @classmethod
    def from_env(cls, path: Path | None = None, environ: Mapping[str, str] | None = None) -> Settings:
        v = load_env(path, environ)
        missing = [k for k in REQUIRED if not v.get(k)]
        if missing:
            where = path or default_env_file()
            raise SystemExit(f"missing settings {missing} (env file: {where})")
        return cls(
            database_url=v["DATABASE_URL"],
            s3_endpoint=v["S3_ENDPOINT"],
            s3_region=v["S3_REGION"],
            s3_access_key_id=v["S3_ACCESS_KEY_ID"],
            s3_secret_access_key=v["S3_SECRET_ACCESS_KEY"],
            s3_bucket=v["S3_BUCKET"],
            worker_id=worker_id(),
            video_engine=v.get("CLIPCART_VIDEO_ENGINE") or None,
            ffmpeg=v.get("CLIPCART_FFMPEG") or None,
            ffprobe=v.get("CLIPCART_FFPROBE") or None,
            tts_engine=v.get("CLIPCART_TTS_ENGINE") or None,
            talking_engine=v.get("CLIPCART_TALKING_ENGINE") or None,
        )


def worker_id() -> str:
    """<host>:<pid>, stored in jobs.locked_by."""
    return f"{socket.gethostname()}:{os.getpid()}"


def host_prefix() -> str:
    return f"{socket.gethostname()}:"
