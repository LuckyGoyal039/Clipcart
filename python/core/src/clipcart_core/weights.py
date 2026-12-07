"""Model weights: pinned MANIFEST, resumable + atomic fetch, and a cheap readiness check.

Layout (identical locally and on the Modal Volume):
  sdxl-base/  sdxl-vae-fp16-fix/  instantid/
  insightface/models/antelopev2/{scrfd_10g_bnkps.onnx,glintr100.onnx}
  insightface/models/buffalo_l/w600k_r50.onnx
  READY.json   (written LAST; holds the sha256 of the canonical MANIFEST)

Verification: LFS files by sha256 (from the HF API), small HF files by git blob sha1 (the HF
`oid`), GitHub release zips by sha256 (GitHub API digests). ONNX files inside the zips have no
published digest; their sha256 is recorded by `fetch` and pinned here after the first run (A10).
check_ready() never re-hashes: it checks READY.json's manifest hash and file sizes only.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import time
import urllib.request
import zipfile
from collections.abc import Iterable
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any, Final, Protocol

READY_FILE: Final[str] = "READY.json"
STAGING_DIR: Final[str] = "_staging"
DOWNLOADS_DIR: Final[str] = "_downloads"
COMPONENT_FACE: Final[str] = "face"
COMPONENT_DIFFUSION: Final[str] = "diffusion"
ALL_COMPONENTS: Final[tuple[str, ...]] = (COMPONENT_FACE, COMPONENT_DIFFUSION)
ATTEMPTS: Final[int] = 3
_CHUNK: Final[int] = 8 * 1024 * 1024

SDXL_REPO, SDXL_REV = "stabilityai/stable-diffusion-xl-base-1.0", "462165984030d82259a11f4367a4eed129e94a7b"
VAE_REPO, VAE_REV = "madebyollin/sdxl-vae-fp16-fix", "207b116dae70ace3637169f1ddd2434b91b3a8cd"
INSTANTID_REPO, INSTANTID_REV = "InstantX/InstantID", "57b32dfee076092ad2930c71fd6d439c2c3b1820"
INSIGHTFACE_RELEASE: Final[str] = "https://github.com/deepinsight/insightface/releases/download/model-zoo"


class WeightsError(Exception):
    """A download or verification failure (the message names the file)."""


@dataclass(frozen=True)
class HfFile:
    component: str
    repo: str
    revision: str
    path: str  # path inside the repo
    dest: str  # path under the models dir
    size: int
    sha256: str | None = None  # LFS files
    git_oid: str | None = None  # non-LFS files: git blob sha1


@dataclass(frozen=True)
class ZipMember:
    basename: str
    dest: str
    sha256: str | None = None  # no published digest; recorded after the first verified fetch (A10)
    size: int | None = None


@dataclass(frozen=True)
class Archive:
    component: str
    name: str
    url: str
    size: int
    sha256: str
    members: tuple[ZipMember, ...] = field(default=())


@dataclass(frozen=True)
class Manifest:
    hf_files: tuple[HfFile, ...]
    archives: tuple[Archive, ...]
    # (onnx basename, input_mean, input_std) that insightface picks from each ArcFace graph.
    # Pinned after the first observation (A11); a T2 test fails if insightface ever picks differently.
    face_preproc: tuple[tuple[str, float, float], ...] = ()

    def canonical_json(self) -> str:
        return json.dumps(
            {
                "hfFiles": [asdict(f) for f in self.hf_files],
                "archives": [asdict(a) for a in self.archives],
                "facePreproc": [list(p) for p in self.face_preproc],
            },
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=True,
        )

    def sha256(self) -> str:
        return "sha256:" + hashlib.sha256(self.canonical_json().encode("ascii")).hexdigest()

    def dests(self, components: Iterable[str]) -> list[str]:
        comps = set(components)
        out = [f.dest for f in self.hf_files if f.component in comps]
        for a in self.archives:
            if a.component in comps:
                out.extend(m.dest for m in a.members)
        return out


def _sd(path: str, size: int, *, lfs: str | None = None, oid: str | None = None) -> HfFile:
    return HfFile(COMPONENT_DIFFUSION, SDXL_REPO, SDXL_REV, path, f"sdxl-base/{path}", size, lfs, oid)


MANIFEST: Final[Manifest] = Manifest(
    hf_files=(
        _sd("model_index.json", 609, oid="6cc5138ddb67e9309c9b4e058e33e52087f1d215"),
        _sd("scheduler/scheduler_config.json", 479, oid="e5bc8421e047838523be7acfb6720f167f7382f6"),
        _sd("tokenizer/merges.txt", 524619, oid="76e821f1b6f0a9709293c3b6b51ed90980b3166b"),
        _sd("tokenizer/special_tokens_map.json", 472, oid="2c2130b544c0c5a72d5d00da071ba130a9800fb2"),
        _sd("tokenizer/tokenizer_config.json", 737, oid="2e8612a429492973fe60635b3f44a28b065cfac0"),
        _sd("tokenizer/vocab.json", 1059962, oid="469be27c5c010538f845f518c4f5e8574c78f7c8"),
        _sd("tokenizer_2/merges.txt", 524619, oid="76e821f1b6f0a9709293c3b6b51ed90980b3166b"),
        _sd("tokenizer_2/special_tokens_map.json", 460, oid="ae0c5be6f35217e51c4c000fd325d8de0294e99c"),
        _sd("tokenizer_2/tokenizer_config.json", 725, oid="a8438e020c4497a429240d6b89e0bf9a6e2ffa92"),
        _sd("tokenizer_2/vocab.json", 1059962, oid="469be27c5c010538f845f518c4f5e8574c78f7c8"),
        _sd("text_encoder/config.json", 565, oid="cde352ada4bb95fdad2fc503b8121257cef215a6"),
        _sd(
            "text_encoder/model.fp16.safetensors",
            246144152,
            lfs="660c6f5b1abae9dc498ac2d21e1347d2abdb0cf6c0c0c8576cd796491d9a6cdd",
        ),
        _sd("text_encoder_2/config.json", 575, oid="da1848b5ed17b676f021578838f12c4023b86379"),
        _sd(
            "text_encoder_2/model.fp16.safetensors",
            1389382176,
            lfs="ec310df2af79c318e24d20511b601a591ca8cd4f1fce1d8dff822a356bcdb1f4",
        ),
        _sd("unet/config.json", 1680, oid="c8714c90f0e2409156da42781954416cb7df36af"),
        _sd(
            "unet/diffusion_pytorch_model.fp16.safetensors",
            5135149760,
            lfs="83e012a805b84c7ca28e5646747c90a243c65c8ba4f070e2d7ddc9d74661e139",
        ),
        HfFile(
            COMPONENT_DIFFUSION, VAE_REPO, VAE_REV, "config.json", "sdxl-vae-fp16-fix/config.json", 631,
            git_oid="a0fc2b4620b60f1e599418c4de1c3d5e45db875a",
        ),
        HfFile(
            COMPONENT_DIFFUSION, VAE_REPO, VAE_REV, "diffusion_pytorch_model.safetensors",
            "sdxl-vae-fp16-fix/diffusion_pytorch_model.safetensors", 334643238,
            sha256="1b909373b28f2137098b0fd9dbc6f97f8410854f31f84ddc9fa04b077b0ace2c",
        ),
        HfFile(
            COMPONENT_DIFFUSION, INSTANTID_REPO, INSTANTID_REV, "ControlNetModel/config.json",
            "instantid/ControlNetModel/config.json", 1376, git_oid="7360f57d816de85660f607272eeae301a4eb0dcd",
        ),
        HfFile(
            COMPONENT_DIFFUSION, INSTANTID_REPO, INSTANTID_REV, "ControlNetModel/diffusion_pytorch_model.safetensors",
            "instantid/ControlNetModel/diffusion_pytorch_model.safetensors", 2502139136,
            sha256="c8127be9f174101ebdafee9964d856b49b634435cf6daa396d3f593cf0bbbb05",
        ),
        HfFile(
            COMPONENT_DIFFUSION, INSTANTID_REPO, INSTANTID_REV, "ip-adapter.bin", "instantid/ip-adapter.bin", 1691134141,
            sha256="02b3618e36d803784166660520098089a81388e61a93ef8002aa79a5b1c546e1",
        ),
    ),
    archives=(
        Archive(
            COMPONENT_FACE,
            "antelopev2.zip",
            f"{INSIGHTFACE_RELEASE}/antelopev2.zip",
            360662982,
            "8e182f14fc6e80b3bfa375b33eb6cff7ee05d8ef7633e738d1c89021dcf0c5c5",
            (
                # Inner digests derived from the sha256-verified zip on the first fetch-local (A10, 2026-12-07).
                ZipMember(
                    "scrfd_10g_bnkps.onnx",
                    "insightface/models/antelopev2/scrfd_10g_bnkps.onnx",
                    sha256="5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91",
                    size=16923827,
                ),
                ZipMember(
                    "glintr100.onnx",
                    "insightface/models/antelopev2/glintr100.onnx",
                    sha256="4ab1d6435d639628a6f3e5008dd4f929edf4c4124b1a7169e1048f9fef534cdf",
                    size=260665334,
                ),
            ),
        ),
        Archive(
            COMPONENT_FACE,
            "buffalo_l.zip",
            f"{INSIGHTFACE_RELEASE}/buffalo_l.zip",
            288621354,
            "80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f",
            (
                ZipMember(
                    "w600k_r50.onnx",
                    "insightface/models/buffalo_l/w600k_r50.onnx",
                    sha256="4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43",
                    size=174383860,
                ),
            ),
        ),
    ),
    face_preproc=(("glintr100.onnx", 127.5, 127.5), ("w600k_r50.onnx", 127.5, 127.5)),
)

# Short identifiers reported in every result (result.models).
MODEL_REVISIONS: Final[dict[str, str]] = {
    "sdxl": SDXL_REV,
    "vae": VAE_REV,
    "instantid": INSTANTID_REV,
    "antelopev2": "sha256:" + MANIFEST.archives[0].sha256,
    "buffaloL": "sha256:" + MANIFEST.archives[1].sha256,
}


def model_revisions(manifest: Manifest = MANIFEST) -> dict[str, str]:
    return {**MODEL_REVISIONS, "manifest": manifest.sha256()}


def default_models_dir() -> Path:
    """CLIPCART_MODELS_DIR, else %LOCALAPPDATA%\\clipcart\\models (outside OneDrive), else ~/.cache/clipcart/models."""
    env = os.environ.get("CLIPCART_MODELS_DIR")
    if env:
        return Path(env)
    local = os.environ.get("LOCALAPPDATA")
    if local:
        return Path(local) / "clipcart" / "models"
    return Path.home() / ".cache" / "clipcart" / "models"


# --------------------------------------------------------------------------- hashing
def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(_CHUNK):
            h.update(chunk)
    return h.hexdigest()


def git_blob_sha1(path: Path) -> str:
    size = os.path.getsize(path)
    h = hashlib.sha1(usedforsecurity=False)
    h.update(f"blob {size}\0".encode("ascii"))
    with open(path, "rb") as f:
        while chunk := f.read(_CHUNK):
            h.update(chunk)
    return h.hexdigest()


def _verify_hf(path: Path, entry: HfFile) -> str | None:
    """None when OK, else a problem description."""
    if not path.is_file():
        return f"{entry.dest}: missing"
    size = path.stat().st_size
    if size != entry.size:
        return f"{entry.dest}: size {size} != {entry.size}"
    if entry.sha256 is not None and sha256_file(path) != entry.sha256:
        return f"{entry.dest}: sha256 mismatch"
    if entry.git_oid is not None and git_blob_sha1(path) != entry.git_oid:
        return f"{entry.dest}: git oid mismatch"
    return None


def _verify_member(path: Path, member: ZipMember) -> str | None:
    if not path.is_file():
        return f"{member.dest}: missing"
    size = path.stat().st_size
    if size == 0 or (member.size is not None and size != member.size):
        return f"{member.dest}: unexpected size {size}"
    if member.sha256 is not None and sha256_file(path) != member.sha256:
        return f"{member.dest}: sha256 mismatch"
    return None


# --------------------------------------------------------------------------- readiness
@dataclass(frozen=True)
class ReadyStatus:
    ok: bool
    problems: tuple[str, ...]
    components: tuple[str, ...] = ()


def read_ready(dest: Path) -> dict[str, Any] | None:
    p = Path(dest) / READY_FILE
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def check_ready(
    dest: Path, components: Iterable[str] = ALL_COMPONENTS, manifest: Manifest = MANIFEST
) -> ReadyStatus:
    """Cheap check (< 1 s): READY.json names this manifest's hash and covers `components`, and every
    file exists with the recorded size. No hashing of model files."""
    dest = Path(dest)
    want = tuple(sorted(set(components)))
    ready = read_ready(dest)
    if ready is None:
        return ReadyStatus(False, (f"{READY_FILE} missing or unreadable",))
    problems: list[str] = []
    if ready.get("manifestSha256") != manifest.sha256():
        problems.append(f"{READY_FILE} is for a different manifest")
    have = set(ready.get("components") or [])
    missing_comps = [c for c in want if c not in have]
    if missing_comps:
        problems.append(f"{READY_FILE} does not cover {missing_comps}")
    sizes = ready.get("files") or {}
    for rel in manifest.dests(want):
        p = dest / rel
        expected = sizes.get(rel)
        if not p.is_file():
            problems.append(f"{rel}: missing")
        elif not isinstance(expected, int) or p.stat().st_size != expected:
            problems.append(f"{rel}: size differs from {READY_FILE}")
    return ReadyStatus(not problems, tuple(problems), tuple(sorted(have)))


# --------------------------------------------------------------------------- downloading
class Downloader(Protocol):
    def fetch_hf(self, repo: str, revision: str, path: str, dest: Path) -> None:
        """Write the repo file at `revision` to `dest` (may resume)."""
        ...

    def fetch_url(self, url: str, dest: Path) -> None:
        """Write the URL's content to `dest` (may resume a partial `dest`)."""
        ...


class HttpDownloader:
    """Real network downloader: huggingface_hub for HF files, urllib with Range resume for zips."""

    def __init__(self, staging: Path) -> None:
        self.staging = Path(staging)

    def fetch_hf(self, repo: str, revision: str, path: str, dest: Path) -> None:
        from huggingface_hub import hf_hub_download  # lazy

        local_dir = self.staging / "hf" / repo.replace("/", "__")
        got = hf_hub_download(repo_id=repo, filename=path, revision=revision, local_dir=str(local_dir))
        shutil.move(str(got), str(dest))

    def fetch_url(self, url: str, dest: Path) -> None:
        have = dest.stat().st_size if dest.exists() else 0
        req = urllib.request.Request(url, headers={"User-Agent": "clipcart-fetch/0.1"})
        if have:
            req.add_header("Range", f"bytes={have}-")
        with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310 - fixed https URLs from MANIFEST
            mode = "ab" if have and resp.status == 206 else "wb"
            with open(dest, mode) as f:
                while chunk := resp.read(1024 * 1024):
                    f.write(chunk)


def _retry(what: str, fn, attempts: int = ATTEMPTS, sleep=time.sleep) -> None:
    last: Exception | None = None
    for i in range(attempts):
        try:
            fn()
            return
        except WeightsError:
            raise
        except Exception as exc:  # noqa: BLE001 - network errors of every library
            last = exc
            if i + 1 < attempts:
                sleep(4**i)
    raise WeightsError(f"{what}: download failed after {attempts} attempts ({type(last).__name__}: {last})")


def _replace(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    os.replace(src, dst)


def _write_json_atomic(path: Path, obj: dict[str, Any]) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, indent=2, sort_keys=True), encoding="utf-8")
    os.replace(tmp, path)


def _extract_members(zip_path: Path, archive: Archive, dest: Path, staging: Path) -> dict[str, str]:
    """Extract wanted members by BASENAME only (handles nested folders; blocks zip-slip)."""
    wanted = {m.basename: m for m in archive.members}
    found: dict[str, zipfile.ZipInfo] = {}
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            base = PurePosixPath(info.filename.replace("\\", "/")).name
            if base in wanted:
                if base in found:
                    raise WeightsError(f"{archive.name}: {base} appears more than once")
                found[base] = info
        missing = sorted(set(wanted) - set(found))
        if missing:
            raise WeightsError(f"{archive.name}: members missing {missing}")
        digests: dict[str, str] = {}
        for base, info in sorted(found.items()):
            member = wanted[base]
            tmp = staging / f"{archive.name}.{base}.part"
            h = hashlib.sha256()
            with zf.open(info) as src, open(tmp, "wb") as out:
                while chunk := src.read(_CHUNK):
                    h.update(chunk)
                    out.write(chunk)
            digest = h.hexdigest()
            if member.sha256 is not None and digest != member.sha256:
                tmp.unlink(missing_ok=True)
                raise WeightsError(f"{member.dest}: sha256 mismatch after extraction")
            _replace(tmp, dest / member.dest)
            digests[member.dest] = digest
    return digests


def fetch(
    dest: Path,
    include_diffusion: bool,
    *,
    downloader: Downloader | None = None,
    manifest: Manifest = MANIFEST,
    sleep=time.sleep,
) -> dict[str, Any]:
    """Idempotent. Verifies every file, writes via temp name -> rename, writes READY.json LAST.

    A second run with everything in place returns immediately with downloadedFiles == 0.
    """
    dest = Path(dest)
    components = (COMPONENT_FACE, COMPONENT_DIFFUSION) if include_diffusion else (COMPONENT_FACE,)
    if check_ready(dest, components, manifest).ok:
        return {"ready": True, "noop": True, "downloadedFiles": 0, "components": list(components), "memberSha256": {}}

    dest.mkdir(parents=True, exist_ok=True)
    staging = dest / STAGING_DIR
    staging.mkdir(parents=True, exist_ok=True)
    (dest / DOWNLOADS_DIR).mkdir(parents=True, exist_ok=True)
    dl = downloader if downloader is not None else HttpDownloader(staging)
    # Never leave a READY.json that could describe a half-filled directory.
    (dest / READY_FILE).unlink(missing_ok=True)

    downloaded = 0
    for entry in manifest.hf_files:
        if entry.component not in components:
            continue
        target = dest / entry.dest
        if _verify_hf(target, entry) is None:
            continue
        tmp = staging / (entry.dest.replace("/", "__") + ".part")
        tmp.unlink(missing_ok=True)

        def _get(entry: HfFile = entry, tmp: Path = tmp) -> None:
            dl.fetch_hf(entry.repo, entry.revision, entry.path, tmp)

        _retry(entry.dest, _get, sleep=sleep)
        problem = _verify_hf(tmp, entry)
        if problem is not None:
            tmp.unlink(missing_ok=True)
            raise WeightsError(problem)
        _replace(tmp, target)
        downloaded += 1

    member_digests: dict[str, str] = {}
    for archive in manifest.archives:
        if archive.component not in components:
            continue
        if all(_verify_member(dest / m.dest, m) is None for m in archive.members):
            continue
        zip_path = dest / DOWNLOADS_DIR / archive.name
        if not (zip_path.is_file() and zip_path.stat().st_size == archive.size and sha256_file(zip_path) == archive.sha256):
            part = zip_path.with_name(zip_path.name + ".part")
            if part.exists() and part.stat().st_size > archive.size:
                part.unlink()

            def _get_zip(archive: Archive = archive, part: Path = part) -> None:
                dl.fetch_url(archive.url, part)
                size = part.stat().st_size if part.exists() else 0
                if size < archive.size:
                    raise OSError(f"incomplete download ({size} of {archive.size} bytes)")

            _retry(archive.name, _get_zip, sleep=sleep)
            if part.stat().st_size != archive.size or sha256_file(part) != archive.sha256:
                part.unlink(missing_ok=True)
                raise WeightsError(f"{archive.name}: size or sha256 mismatch")
            _replace(part, zip_path)
            downloaded += 1
        member_digests.update(_extract_members(zip_path, archive, dest, staging))

    sizes = {rel: (dest / rel).stat().st_size for rel in manifest.dests(components)}
    for rel in sizes:
        if sizes[rel] <= 0:
            raise WeightsError(f"{rel}: empty after fetch")
    _write_json_atomic(
        dest / READY_FILE,
        {
            "manifestSha256": manifest.sha256(),
            "components": sorted(components),
            "files": sizes,
            "writtenAt": datetime.now(UTC).isoformat(timespec="seconds"),
        },
    )
    shutil.rmtree(staging, ignore_errors=True)
    return {
        "ready": True,
        "noop": False,
        "downloadedFiles": downloaded,
        "components": list(components),
        "memberSha256": member_digests,
    }
