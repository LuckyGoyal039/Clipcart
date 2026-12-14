"""A8: weights MANIFEST, fetch (resumable, atomic, READY.json last), check_ready. Offline only:
the downloader is a fake that serves bytes from memory."""

from __future__ import annotations

import hashlib
import io
import json
import zipfile
from pathlib import Path

import pytest

from clipcart_core import weights as w
from clipcart_core.weights import Archive, HfFile, Manifest, ZipMember


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def git_oid(b: bytes) -> str:
    return hashlib.sha1(f"blob {len(b)}\0".encode() + b).hexdigest()


def make_zip(members: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, data in members.items():
            zf.writestr(name, data)
    return buf.getvalue()


BIG = b"\x01" * 5000
CFG = b'{"a": 1}'
DET, REC = b"det-onnx-bytes" * 10, b"rec-onnx-bytes" * 20
ZIP = make_zip({"antelopev2/": b"", "antelopev2/det.onnx": DET, "antelopev2/rec.onnx": REC, "antelopev2/other.onnx": b"x"})


def small_manifest(dest_zip: bytes = ZIP) -> Manifest:
    return Manifest(
        hf_files=(
            HfFile("diffusion", "org/repo", "rev1", "unet/w.safetensors", "sd/unet/w.safetensors", len(BIG), sha256=sha(BIG)),
            HfFile("diffusion", "org/repo", "rev1", "unet/config.json", "sd/unet/config.json", len(CFG), git_oid=git_oid(CFG)),
        ),
        archives=(
            Archive("face", "faces.zip", "https://example.invalid/faces.zip", len(dest_zip), sha(dest_zip),
                    (ZipMember("det.onnx", "insightface/models/x/det.onnx"), ZipMember("rec.onnx", "insightface/models/x/rec.onnx"))),
        ),
    )


class FakeDownloader:
    def __init__(self, hf: dict[str, bytes], urls: dict[str, bytes], fail_first: int = 0, chunk: int | None = None):
        self.hf, self.urls = hf, urls
        self.fail_first = fail_first
        self.chunk = chunk
        self.calls: list[str] = []

    def fetch_hf(self, repo, revision, path, dest: Path) -> None:
        self.calls.append(f"hf:{path}")
        if self.fail_first > 0:
            self.fail_first -= 1
            raise ConnectionError("429 Too Many Requests")
        dest.write_bytes(self.hf[path])

    def fetch_url(self, url, dest: Path) -> None:
        self.calls.append(f"url:{url}")
        data = self.urls[url]
        have = dest.stat().st_size if dest.exists() else 0
        end = len(data) if self.chunk is None else min(len(data), have + self.chunk)
        with open(dest, "ab") as f:  # resume: append from where the partial file ends
            f.write(data[have:end])


def fake_dl(**kw) -> FakeDownloader:
    return FakeDownloader({"unet/w.safetensors": BIG, "unet/config.json": CFG}, {"https://example.invalid/faces.zip": ZIP}, **kw)


def no_sleep(_s):
    return None


def test_fetch_all_then_noop(tmp_path):
    m = small_manifest()
    dl = fake_dl()
    s1 = w.fetch(tmp_path, include_diffusion=True, downloader=dl, manifest=m, sleep=no_sleep)
    assert s1["ready"] and not s1["noop"] and s1["downloadedFiles"] == 3
    assert (tmp_path / "sd/unet/w.safetensors").read_bytes() == BIG
    assert (tmp_path / "insightface/models/x/det.onnx").read_bytes() == DET
    assert (tmp_path / "insightface/models/x/rec.onnx").read_bytes() == REC
    assert not (tmp_path / "insightface/models/x/other.onnx").exists()
    assert s1["memberSha256"] == {"insightface/models/x/det.onnx": sha(DET), "insightface/models/x/rec.onnx": sha(REC)}
    ready = json.loads((tmp_path / "READY.json").read_text())
    assert ready["manifestSha256"] == m.sha256() and ready["components"] == ["diffusion", "face"]
    assert ready["files"]["sd/unet/w.safetensors"] == len(BIG)
    assert not (tmp_path / w.STAGING_DIR).exists()
    assert w.check_ready(tmp_path, manifest=m).ok
    dl2 = fake_dl()
    s2 = w.fetch(tmp_path, include_diffusion=True, downloader=dl2, manifest=m, sleep=no_sleep)
    assert s2["noop"] and s2["downloadedFiles"] == 0 and dl2.calls == []


def test_face_only_then_add_diffusion(tmp_path):
    m = small_manifest()
    w.fetch(tmp_path, include_diffusion=False, downloader=fake_dl(), manifest=m, sleep=no_sleep)
    assert w.check_ready(tmp_path, ["face"], manifest=m).ok
    st = w.check_ready(tmp_path, manifest=m)
    assert not st.ok and any("does not cover" in p for p in st.problems)
    dl = fake_dl()
    w.fetch(tmp_path, include_diffusion=True, downloader=dl, manifest=m, sleep=no_sleep)
    assert all(c.startswith("hf:") for c in dl.calls), "face files already verified are not downloaded again"
    assert w.check_ready(tmp_path, manifest=m).ok


def test_retry_then_success(tmp_path):
    m = small_manifest()
    dl = fake_dl(fail_first=2)
    sleeps = []
    w.fetch(tmp_path, include_diffusion=True, downloader=dl, manifest=m, sleep=sleeps.append)
    assert sleeps == [1, 4]


def test_retries_exhausted(tmp_path):
    m = small_manifest()
    with pytest.raises(w.WeightsError, match="after 3 attempts"):
        w.fetch(tmp_path, include_diffusion=True, downloader=fake_dl(fail_first=99), manifest=m, sleep=no_sleep)
    assert not (tmp_path / "READY.json").exists()


def test_resumable_zip(tmp_path):
    m = small_manifest()
    dl = fake_dl(chunk=len(ZIP) // 3 + 1)  # each attempt delivers a third
    w.fetch(tmp_path, include_diffusion=False, downloader=dl, manifest=m, sleep=no_sleep)
    assert dl.calls.count("url:https://example.invalid/faces.zip") == 3
    assert w.check_ready(tmp_path, ["face"], manifest=m).ok


def test_bad_hash_never_lands(tmp_path):
    m = small_manifest()
    dl = fake_dl()
    dl.hf["unet/w.safetensors"] = b"\x02" * len(BIG)  # right size, wrong content
    with pytest.raises(w.WeightsError, match="sha256"):
        w.fetch(tmp_path, include_diffusion=True, downloader=dl, manifest=m, sleep=no_sleep)
    assert not (tmp_path / "sd/unet/w.safetensors").exists()
    assert not (tmp_path / "READY.json").exists()
    dl = fake_dl()
    dl.hf["unet/config.json"] = b'{"a": 2}'
    with pytest.raises(w.WeightsError, match="git oid"):
        w.fetch(tmp_path, include_diffusion=True, downloader=dl, manifest=m, sleep=no_sleep)


def test_bad_zip_hash(tmp_path):
    m = small_manifest()
    dl = fake_dl()
    dl.urls["https://example.invalid/faces.zip"] = bytes(len(ZIP))
    with pytest.raises(w.WeightsError, match="faces.zip"):
        w.fetch(tmp_path, include_diffusion=False, downloader=dl, manifest=m, sleep=no_sleep)
    assert not (tmp_path / "READY.json").exists()


def test_zip_slip_and_nested_folders(tmp_path):
    evil = make_zip({"../../evil.onnx": b"pwn", "a/b/c/det.onnx": DET, "/abs/rec.onnx": REC, "..\\..\\x.onnx": b"pwn"})
    m = small_manifest(evil)
    dl = FakeDownloader({}, {"https://example.invalid/faces.zip": evil})
    dest = tmp_path / "models"
    w.fetch(dest, include_diffusion=False, downloader=dl, manifest=m, sleep=no_sleep)
    assert (dest / "insightface/models/x/det.onnx").read_bytes() == DET
    assert (dest / "insightface/models/x/rec.onnx").read_bytes() == REC
    assert not (tmp_path / "evil.onnx").exists() and not (tmp_path.parent / "evil.onnx").exists()
    assert not list(tmp_path.rglob("x.onnx"))


def test_zip_duplicate_or_missing_member(tmp_path):
    dup = make_zip({"a/det.onnx": DET, "b/det.onnx": DET, "rec.onnx": REC})
    with pytest.raises(w.WeightsError, match="more than once"):
        w.fetch(tmp_path / "d1", include_diffusion=False, manifest=small_manifest(dup),
                downloader=FakeDownloader({}, {"https://example.invalid/faces.zip": dup}), sleep=no_sleep)
    missing = make_zip({"det.onnx": DET})
    with pytest.raises(w.WeightsError, match="missing"):
        w.fetch(tmp_path / "d2", include_diffusion=False, manifest=small_manifest(missing),
                downloader=FakeDownloader({}, {"https://example.invalid/faces.zip": missing}), sleep=no_sleep)


def test_check_ready_detects_problems(tmp_path):
    m = small_manifest()
    assert not w.check_ready(tmp_path, manifest=m).ok
    w.fetch(tmp_path, include_diffusion=True, downloader=fake_dl(), manifest=m, sleep=no_sleep)
    (tmp_path / "sd/unet/w.safetensors").write_bytes(b"short")
    st = w.check_ready(tmp_path, manifest=m)
    assert not st.ok and any("size differs" in p for p in st.problems)
    (tmp_path / "sd/unet/w.safetensors").unlink()
    assert any("missing" in p for p in w.check_ready(tmp_path, manifest=m).problems)
    # A refetch repairs only what is broken.
    dl = fake_dl()
    w.fetch(tmp_path, include_diffusion=True, downloader=dl, manifest=m, sleep=no_sleep)
    assert dl.calls == ["hf:unet/w.safetensors"]
    # A different manifest invalidates READY.json.
    (tmp_path / "READY.json").write_text(json.dumps({**json.loads((tmp_path / "READY.json").read_text()), "manifestSha256": "sha256:0"}))
    assert any("different manifest" in p for p in w.check_ready(tmp_path, manifest=m).problems)
    (tmp_path / "READY.json").write_text("{not json")
    assert not w.check_ready(tmp_path, manifest=m).ok


def test_check_ready_does_not_hash(tmp_path, monkeypatch):
    m = small_manifest()
    w.fetch(tmp_path, include_diffusion=True, downloader=fake_dl(), manifest=m, sleep=no_sleep)
    monkeypatch.setattr(w, "sha256_file", lambda p: pytest.fail("check_ready must not re-hash"))
    monkeypatch.setattr(w, "git_blob_sha1", lambda p: pytest.fail("check_ready must not re-hash"))
    assert w.check_ready(tmp_path, manifest=m).ok


def test_ready_json_written_last(tmp_path, monkeypatch):
    m = small_manifest()
    order = []
    real_replace = w.os.replace

    def spy(src, dst):
        order.append(Path(dst).name)
        return real_replace(src, dst)

    monkeypatch.setattr(w.os, "replace", spy)
    w.fetch(tmp_path, include_diffusion=True, downloader=fake_dl(), manifest=m, sleep=no_sleep)
    assert order[-1] == "READY.json" and order.count("READY.json") == 1


# ------------------------------------------------------------------ the real MANIFEST
def test_real_manifest_pins():
    m = w.MANIFEST
    revs = {f.repo: f.revision for f in m.hf_files}
    assert revs == {
        "stabilityai/stable-diffusion-xl-base-1.0": "462165984030d82259a11f4367a4eed129e94a7b",
        "madebyollin/sdxl-vae-fp16-fix": "207b116dae70ace3637169f1ddd2434b91b3a8cd",
        "InstantX/InstantID": "57b32dfee076092ad2930c71fd6d439c2c3b1820",
    }
    for f in m.hf_files:
        assert (f.sha256 is None) != (f.git_oid is None), f.dest  # exactly one digest per file
        if f.size > 10_000_000:
            assert f.sha256 is not None and len(f.sha256) == 64, f.dest
    zips = {a.name: (a.size, a.sha256) for a in m.archives}
    assert zips == {
        "antelopev2.zip": (360662982, "8e182f14fc6e80b3bfa375b33eb6cff7ee05d8ef7633e738d1c89021dcf0c5c5"),
        "buffalo_l.zip": (288621354, "80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f"),
    }
    assert all(a.url.startswith("https://github.com/deepinsight/insightface/releases/download/model-zoo/") for a in m.archives)


def test_real_manifest_only_the_allowed_files():
    sd = sorted(f.path for f in w.MANIFEST.hf_files if f.repo.startswith("stabilityai/"))
    assert sd == sorted(
        [
            "model_index.json", "scheduler/scheduler_config.json",
            "tokenizer/merges.txt", "tokenizer/special_tokens_map.json", "tokenizer/tokenizer_config.json", "tokenizer/vocab.json",
            "tokenizer_2/merges.txt", "tokenizer_2/special_tokens_map.json", "tokenizer_2/tokenizer_config.json", "tokenizer_2/vocab.json",
            "text_encoder/config.json", "text_encoder/model.fp16.safetensors",
            "text_encoder_2/config.json", "text_encoder_2/model.fp16.safetensors",
            "unet/config.json", "unet/diffusion_pytorch_model.fp16.safetensors",
        ]
    )
    total = sum(f.size for f in w.MANIFEST.hf_files)
    assert 11_000_000_000 < total < 12_000_000_000


def test_real_manifest_layout_matches_engine_and_face():
    from clipcart_core import engine, face

    dests = set(w.MANIFEST.dests(w.ALL_COMPONENTS))
    assert set(face.FACE_MODEL_FILES) <= dests
    assert engine.IP_ADAPTER_FILE in dests
    assert any(d.startswith(engine.SDXL_DIR + "/unet/") for d in dests)
    assert any(d.startswith(engine.VAE_DIR + "/") for d in dests)
    assert any(d.startswith(engine.CONTROLNET_DIR + "/") for d in dests)


def test_manifest_hash_is_stable_and_canonical():
    a, b = w.MANIFEST.sha256(), w.MANIFEST.sha256()
    assert a == b and a.startswith("sha256:") and len(a) == 71
    assert w.model_revisions()["manifest"] == a
    assert w.MANIFEST.canonical_json().isascii()


def test_default_models_dir(monkeypatch, tmp_path):
    monkeypatch.setenv("CLIPCART_MODELS_DIR", str(tmp_path / "m"))
    assert w.default_models_dir() == tmp_path / "m"
    monkeypatch.delenv("CLIPCART_MODELS_DIR")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "la"))
    assert w.default_models_dir() == tmp_path / "la" / "clipcart" / "models"


def test_inner_onnx_digests_and_face_preproc_are_pinned():
    members = {m.basename: (m.sha256, m.size) for a in w.MANIFEST.archives for m in a.members}
    assert members == {
        "scrfd_10g_bnkps.onnx": ("5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91", 16923827),
        "glintr100.onnx": ("4ab1d6435d639628a6f3e5008dd4f929edf4c4124b1a7169e1048f9fef534cdf", 260665334),
        "w600k_r50.onnx": ("4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43", 174383860),
    }
    assert w.MANIFEST.face_preproc == (("glintr100.onnx", 127.5, 127.5), ("w600k_r50.onnx", 127.5, 127.5))
    assert '"facePreproc"' in w.MANIFEST.canonical_json()
