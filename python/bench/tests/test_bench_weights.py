"""R1: bench models never touch core's manifest or READY.json."""

from __future__ import annotations

import json
from pathlib import Path

from clipcart_bench import bench_weights as bw
from clipcart_core import weights

# Pinned: if this changes, both workers refuse their READY.json. The bench must never cause that.
CORE_MANIFEST_SHA = "sha256:52388a213feaa0e98f480aecba0f28a029f5a14e92d8d0cf86a5b00fa6cdd45a"


def test_core_manifest_sha_is_unchanged():
    assert weights.MANIFEST.sha256() == CORE_MANIFEST_SHA


def test_bench_manifest_is_hf_files_only_with_pinned_revisions_and_digests():
    m = bw.BENCH_MANIFEST
    assert m.archives == ()
    for f in m.hf_files:
        assert len(f.revision) == 40 and (f.sha256 or f.git_oid)
        assert not f.dest.startswith(("/", "..")) and ".." not in f.dest
    assert m.sha256() != weights.MANIFEST.sha256()
    core_dests = {f.dest for f in weights.MANIFEST.hf_files}
    assert not core_dests & {f.dest for f in m.hf_files}


class FakeDownloader:
    """Writes content whose size and git oid / sha256 match each manifest entry is impossible to
    fake for LFS, so this downloader writes the exact bytes recorded by the test's own manifest."""

    def __init__(self, blobs: dict[tuple[str, str], bytes]) -> None:
        self.blobs = blobs
        self.calls: list[tuple[str, str]] = []

    def fetch_hf(self, repo: str, revision: str, path: str, dest: Path) -> None:
        self.calls.append((repo, path))
        Path(dest).write_bytes(self.blobs[(repo, path)])

    def fetch_url(self, url: str, dest: Path) -> None:  # pragma: no cover - never called (no archives)
        raise AssertionError("bench manifest has no archives")


def _tiny_manifest() -> tuple[weights.Manifest, dict]:
    import hashlib

    blobs, files = {}, []
    for f in bw.BENCH_MANIFEST.hf_files:
        data = f"tiny {f.path}".encode()
        blobs[(f.repo, f.path)] = data
        files.append(weights.HfFile(f.component, f.repo, f.revision, f.path, f.dest, len(data),
                                    hashlib.sha256(data).hexdigest(), None))
    return weights.Manifest(tuple(files), ()), blobs


def _fake_core_models(root: Path) -> bytes:
    """A core models dir that is READY for the face component (tiny files, real manifest sha)."""
    sizes = {}
    for rel in weights.MANIFEST.dests(["face"]):
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"onnx")
        sizes[rel] = 4
    ready = {"manifestSha256": weights.MANIFEST.sha256(), "components": ["face"], "files": sizes, "writtenAt": "x"}
    (root / "READY.json").write_text(json.dumps(ready), encoding="utf-8")
    return (root / "READY.json").read_bytes()


def test_fetch_writes_only_under_models_bench_and_leaves_core_ready(tmp_path, monkeypatch):
    models = tmp_path / "models"
    core_ready = _fake_core_models(models)
    assert weights.check_ready(models, ["face"]).ok
    tiny, blobs = _tiny_manifest()
    monkeypatch.setattr(bw, "BENCH_MANIFEST", tiny)
    before = {p for p in models.rglob("*")}
    out = bw.fetch(models, with_maker=True, downloader=FakeDownloader(blobs))
    assert out["ready"] and out["downloadedFiles"] == len(tiny.hf_files)
    new = {p for p in models.rglob("*")} - before
    assert new and all(models / "bench" in p.parents or p == models / "bench" for p in new)
    assert (models / "READY.json").read_bytes() == core_ready
    assert weights.check_ready(models, ["face"]).ok
    assert bw.check(models, with_maker=True).ok
    assert json.loads((models / "bench" / "READY.json").read_text())["manifestSha256"] == tiny.sha256()


def test_scoring_only_fetch_skips_the_subject_maker_models(tmp_path, monkeypatch):
    tiny, blobs = _tiny_manifest()
    monkeypatch.setattr(bw, "BENCH_MANIFEST", tiny)
    dl = FakeDownloader(blobs)
    bw.fetch(tmp_path, with_maker=False, downloader=dl)
    assert all(repo != bw.IPA_REPO for repo, _ in dl.calls)
    assert bw.check(tmp_path).ok and not bw.check(tmp_path, with_maker=True).ok


def test_every_bench_repo_is_in_third_party_notices(repo_dir):
    text = (repo_dir / "THIRD_PARTY_NOTICES.md").read_text(encoding="utf-8")
    for f in bw.BENCH_MANIFEST.hf_files:
        assert f"`{f.repo}` @ `{f.revision}`" in text, f.repo
