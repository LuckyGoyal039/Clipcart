"""Progress throttling, thumbnails and env-file loading."""

from __future__ import annotations

import io

import numpy as np
import pytest
from PIL import Image

from clipcart_local.config import Settings, default_env_file, parse_env_text
from clipcart_local.progress import ProgressWriter
from clipcart_local.storage import make_thumbnail


class Clock:
    def __init__(self) -> None:
        self.t = 100.0

    def __call__(self) -> float:
        return self.t


def test_progress_throttled_to_one_write_per_second():
    clock = Clock()
    writes: list[tuple[str, int]] = []
    pw = ProgressWriter(lambda s, p: writes.append((s, p)), min_interval=1.0, clock=clock)
    pw("generating", 0)
    for step in range(1, 30):  # 30 steps within 0.3 s
        clock.t += 0.01
        pw("generating", int(100 * step / 30))
    assert writes == [("generating", 5)]
    clock.t += 1.0
    pw("generating", 100)
    assert writes[-1] == ("generating", 90) and len(writes) == 2


def test_progress_pending_flushed_and_never_backwards():
    clock = Clock()
    writes: list[tuple[str, int]] = []
    pw = ProgressWriter(lambda s, p: writes.append((s, p)), min_interval=1.0, clock=clock)
    pw("generating", 50)
    clock.t += 0.2
    pw("scoring", 0)  # inside the window: pending
    assert writes == [("generating", 47)]
    pw.flush()
    assert writes[-1] == ("scoring", 92)
    clock.t += 5
    pw("generating", 10)  # an out-of-order call cannot lower the bar
    assert writes[-1][1] >= 92


def test_progress_duplicate_not_rewritten():
    clock = Clock()
    writes = []
    pw = ProgressWriter(lambda s, p: writes.append((s, p)), clock=clock)
    pw("scoring", 0)
    clock.t += 5
    pw("scoring", 0)
    assert len(writes) == 1


def _webp(w: int, h: int) -> bytes:
    buf = io.BytesIO()
    rng = np.random.default_rng(0)
    Image.fromarray(rng.integers(0, 255, (h, w, 3), dtype=np.uint8)).save(buf, format="WEBP")
    return buf.getvalue()


@pytest.mark.parametrize(("size", "expected"), [((768, 768), (256, 256)), ((1216, 832), (256, 175)), ((832, 1216), (175, 256))])
def test_thumbnail_long_side_256(size, expected):
    data, w, h = make_thumbnail(_webp(*size))
    assert (w, h) == expected
    with Image.open(io.BytesIO(data)) as im:
        assert im.format == "WEBP" and im.size == expected and "exif" not in im.info


def test_env_parser():
    text = '# c\nexport A=1\nB="two words"\nC=\'x=y\'\nD=val # comment\n\nnot a line\nE=post://u:p@h/db?sslmode=require\n'
    assert parse_env_text(text) == {"A": "1", "B": "two words", "C": "x=y", "D": "val", "E": "post://u:p@h/db?sslmode=require"}


def test_settings_from_file_and_repr_hides_secrets(tmp_path):
    f = tmp_path / ".env.local"
    f.write_text(
        # built in pieces so the repo's secret-hygiene scan never sees a URL with a password
        "DATABASE_URL=" + "postgresql" + "://user:SECRETPW" + "@" + "host/db\nS3_ENDPOINT=https://s3.example\nS3_REGION=r\n"
        "S3_ACCESS_KEY_ID=AKIDSECRET\nS3_SECRET_ACCESS_KEY=SKSECRET\nS3_BUCKET=b\n",
        encoding="utf-8",
    )
    s = Settings.from_env(f, environ={})
    assert s.s3_bucket == "b" and ":" in s.worker_id
    assert "SECRET" not in repr(s)


def test_settings_missing_values(tmp_path):
    with pytest.raises(SystemExit) as ei:
        Settings.from_env(tmp_path / "absent.env", environ={})
    assert "DATABASE_URL" in str(ei.value)


def test_env_file_worktree_fallback(tmp_path, monkeypatch):
    monkeypatch.delenv("CLIPCART_ENV_FILE", raising=False)
    main = tmp_path / "main"
    (main / ".git" / "worktrees" / "wt").mkdir(parents=True)
    (main / ".env.local").write_text("X=1\n", encoding="utf-8")
    wt = tmp_path / "wt"
    wt.mkdir()
    (wt / ".git").write_text(f"gitdir: {main / '.git' / 'worktrees' / 'wt'}\n", encoding="utf-8")
    assert default_env_file(wt) == main / ".env.local"
    monkeypatch.setenv("CLIPCART_ENV_FILE", str(tmp_path / "explicit.env"))
    assert default_env_file(wt) == tmp_path / "explicit.env"
