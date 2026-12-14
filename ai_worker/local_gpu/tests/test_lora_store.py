"""M4 LoRA store: which file a LoRA generation uses, and every reason to refuse it (all final)."""

from __future__ import annotations

from pathlib import Path

import pytest

from clipcart_core.errors import ErrorCode, JobError
from clipcart_local.loras import LORA_ROW_SQL, VOLUME_PATH_RE, DirLoraStore, NoLoraStore, volume_path

USER = "user_A-1"
CHAR = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"
LORA = "33333333-3333-4333-8333-333333333333"


def row(**kw):
    r = {"id": LORA, "status": "ready", "trigger_word": "ohwx", "character_id": CHAR,
         "volume_path": volume_path(USER, CHAR, LORA)}
    r.update(kw)
    return r


def gen(**kw):
    g = {"id": "g", "character_id": CHAR, "lora_id": LORA, "face_method": "lora_instantid"}
    g.update(kw)
    return g


@pytest.fixture
def root(tmp_path: Path) -> Path:
    f = tmp_path / volume_path(USER, CHAR, LORA)
    f.parent.mkdir(parents=True)
    f.write_bytes(b"x")
    return tmp_path


def store(root, r, reload=None):
    seen = []

    def fetch(lid):
        seen.append(lid)
        return r

    s = DirLoraStore(root, fetch, reload=reload)
    s.seen = seen
    return s


def reason_of(fn):
    with pytest.raises(JobError) as ei:
        fn()
    e = ei.value
    assert e.retryable is False and e.retire is False
    return e.code, e.reason


def test_ready_lora_resolves_to_the_file_on_the_mount(root):
    s = store(root, row())
    spec = s.resolve(gen(), 1.1)
    assert spec.lora_id == LORA and spec.trigger_word == "ohwx" and spec.strength == 1.1
    assert spec.path == (root / volume_path(USER, CHAR, LORA)).resolve() and spec.path.is_file()
    assert s.seen == [LORA]


@pytest.mark.parametrize("status", ["queued", "training", "failed", "canceled"])
def test_not_ready_is_refused(root, status):
    assert reason_of(lambda: store(root, row(status=status)).resolve(gen(), 0.9)) == (
        ErrorCode.LORA_FILE_MISSING, "lora_file_missing")


def test_no_row_no_lora_id_and_wrong_character(root):
    assert reason_of(lambda: store(root, None).resolve(gen(), 0.9))[1] == "lora_file_missing"
    assert reason_of(lambda: store(root, row()).resolve(gen(lora_id=None), 0.9))[1] == "lora_file_missing"
    assert reason_of(lambda: store(root, row(character_id=OTHER)).resolve(gen(), 0.9))[1] == "lora_file_missing"


@pytest.mark.parametrize("bad", [
    "../../etc/passwd", f"u/{USER}/c/{CHAR}/../../../x.safetensors", f"/abs/{LORA}.safetensors",
    f"u/{USER}/c/{CHAR}/{LORA}.bin", f"u/{USER}/c/{CHAR}/sub/{LORA}.safetensors", "", None,
    f"u/{USER}\\..\\c/{CHAR}/{LORA}.safetensors",
])
def test_path_traversal_and_bad_paths_are_refused(root, bad):
    assert reason_of(lambda: store(root, row(volume_path=bad)).resolve(gen(), 0.9))[1] == "lora_file_missing"


def test_volume_path_regex():
    assert VOLUME_PATH_RE.match(volume_path(USER, CHAR, LORA))
    assert not VOLUME_PATH_RE.match(volume_path("a/b", CHAR, LORA))


def test_missing_file_reloads_once_then_fails(tmp_path):
    reloads = []
    assert reason_of(lambda: store(tmp_path, row(), reload=lambda: reloads.append(1)).resolve(gen(), 0.9)) == (
        ErrorCode.LORA_FILE_MISSING, "lora_file_missing")
    assert reloads == [1]


def test_missing_file_found_after_the_reload(tmp_path):
    f = tmp_path / volume_path(USER, CHAR, LORA)

    def reload():
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(b"x")

    spec = store(tmp_path, row(), reload=reload).resolve(gen(), 0.9)
    assert spec.path.is_file()


def test_present_file_needs_no_reload(root):
    reloads = []
    store(root, row(), reload=lambda: reloads.append(1)).resolve(gen(), 0.9)
    assert reloads == []


def test_bad_strength_or_trigger_is_invalid(root):
    assert reason_of(lambda: store(root, row()).resolve(gen(), 2.0)) == (ErrorCode.VALIDATION_FAILED, "lora_file_invalid")
    assert reason_of(lambda: store(root, row(trigger_word="BAD")).resolve(gen(), 0.9))[1] == "lora_file_invalid"


def test_laptop_store_always_fails_final():
    assert reason_of(lambda: NoLoraStore().resolve(gen(), 0.9)) == (ErrorCode.LORA_FILE_MISSING, "lora_not_on_this_worker")


def test_row_sql_reads_only_what_it_needs():
    assert "FROM loras WHERE id = %s" in LORA_ROW_SQL
    for col in ("status", "trigger_word", "volume_path", "character_id"):
        assert col in LORA_ROW_SQL
