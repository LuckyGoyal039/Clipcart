"""Subject sets on disk, and loading them for a run.

  committed  ai_worker/bench/subjects/<set>.json + <set>/<code>/<sha16>.webp   synthetic people only
  private    <bench home>/subjects-private/<set>.json + photos + consent/  consented or dev subjects;
             outside the repo and outside OneDrive, never synced unless the consent scope allows

Loading re-checks everything instead of trusting the manifest: every photo's sha256, the product
roles (decide() is run again and must give the same holdouts and reference), the gates, and for a
consented subject the consent record (sha and scope). Facts are cached per ANALYZER_VERSION.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

import numpy as np

from clipcart_bench import subjects as sj
from clipcart_bench.config import bench_home
from clipcart_bench.ledger import write_json_atomic
from clipcart_bench.metrics import cos
from clipcart_bench.scorers import ScoringTarget
from clipcart_core.face import FaceAnalyzer
from clipcart_core.photo_analysis import ANALYZER_VERSION, PhotoFacts

PRIVATE_DIR: Final[str] = "subjects-private"


def private_root(home: Path | None = None) -> Path:
    return (home or bench_home()) / PRIVATE_DIR


@dataclass
class BenchSubject:
    code: str
    kind: str
    scope: str
    descriptor: str
    dev_only: bool
    target: ScoringTarget = field(repr=False)
    reference_id: str = ""
    reference_sha256: str = ""
    holdout_ids: list[str] = field(default_factory=list)
    train_embs: list[np.ndarray] = field(default_factory=list, repr=False)
    ceiling: float | None = None
    ref_pose: dict[str, float] | None = None
    gates: dict[str, Any] = field(default_factory=dict)

    @property
    def pool(self) -> str:
        return self.kind


# --------------------------------------------------------------------------- facts cache
class FactsCache:
    """<bench home>/cache/facts-<ANALYZER_VERSION>/<sha256>.npz: the facts of one photo."""

    def __init__(self, root: Path | None) -> None:
        self.root = None if root is None else Path(root) / f"facts-{ANALYZER_VERSION}"

    def get(self, sha: str) -> sj.AnalyzedPhoto | None:
        if self.root is None:
            return None
        p = self.root / f"{sha}.npz"
        if not p.is_file():
            return None
        try:
            with np.load(p, allow_pickle=False) as z:
                meta = json.loads(str(z["meta"]))
                arrays = {k: (z[k] if k in z.files else None) for k in ("embedding", "sface", "thumb", "kps")}
        except (OSError, ValueError, KeyError):
            return None
        if meta.get("v") != ANALYZER_VERSION:
            return None
        facts = PhotoFacts(**meta["facts"], embedding=arrays["embedding"])
        return sj.AnalyzedPhoto(
            id=meta["id"], index=meta["index"], sha256=sha, render_id=meta["renderId"], recipe=meta["recipe"],
            facts=facts, sface_emb=arrays["sface"], thumb=arrays["thumb"], kps=arrays["kps"],
        )

    def put(self, p: sj.AnalyzedPhoto) -> None:
        if self.root is None:
            return
        self.root.mkdir(parents=True, exist_ok=True)
        f = p.facts
        facts = {k: getattr(f, k) for k in ("sha256", "width", "height", "face_count", "face_bbox", "face_pose",
                                             "det_score", "face_short_side", "sharpness", "quality_reject",
                                             "prelim_quality")}
        meta = {"v": ANALYZER_VERSION, "id": p.id, "index": p.index, "renderId": p.render_id, "recipe": p.recipe,
                "facts": facts}
        arrays = {k: v for k, v in (("embedding", f.embedding), ("sface", p.sface_emb), ("thumb", p.thumb),
                                    ("kps", p.kps)) if v is not None}
        tmp = self.root / f"{p.sha256}.tmp.npz"
        np.savez(tmp, meta=np.array(json.dumps(meta)), **arrays)
        tmp.replace(self.root / f"{p.sha256}.npz")


# --------------------------------------------------------------------------- reading
def read_manifest(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise sj.SubjectError(f"cannot read subject manifest {Path(path).name}: {exc}") from None
    if not isinstance(data, dict) or not isinstance(data.get("subjects"), list):
        raise sj.SubjectError("subject manifest must have a subjects list")
    return data


def analyze_entry(
    entry: dict[str, Any], photo_root: Path, faces: FaceAnalyzer, *, sface: sj.SFaceFn | None, cache: FactsCache
) -> list[sj.AnalyzedPhoto]:
    photos: list[sj.AnalyzedPhoto] = []
    for i, ph in enumerate(entry["photos"]):
        path = Path(photo_root) / ph["file"]
        data = path.read_bytes()
        sha = sj.file_sha256(data)
        if sha != ph["sha256"]:
            raise sj.SubjectError(f"{entry['code']}: {ph['file']} changed on disk (sha256 mismatch)")
        cached = cache.get(sha)
        if cached is not None and (sface is None or cached.sface_emb is not None or not cached.usable):
            photos.append(cached)
            continue
        src = sj.PhotoSource(data, ph["renderId"], ph.get("recipe") or {})
        p = sj.analyze_sources([src], faces, sface=sface, start_index=i)[0]
        cache.put(p)
        photos.append(p)
    return photos


def load_subjects(
    manifest_path: Path,
    photo_root: Path,
    faces: FaceAnalyzer,
    tau: float,
    *,
    codes: Sequence[str] | None = None,
    sface: sj.SFaceFn | None = None,
    cache_root: Path | None = None,
    consent_dir: Path | None = None,
    committed: bool = False,
) -> list[BenchSubject]:
    man = read_manifest(manifest_path)
    if committed:
        sj.check_committed_manifest(man)
    cache = FactsCache(cache_root)
    out: list[BenchSubject] = []
    wanted = None if codes is None else set(codes)
    for entry in man["subjects"]:
        code = entry["code"]
        if wanted is not None and code not in wanted:
            continue
        if entry.get("status") != "accepted":
            if wanted is not None:
                raise sj.SubjectError(f"{code} was refused when frozen: {entry.get('reasons')}")
            continue
        photos = analyze_entry(entry, photo_root, faces, sface=sface, cache=cache)
        dev = bool(entry.get("devOnly"))
        res = sj.decide_subject(code, photos, tau, enforce=not dev)
        if not res.accepted:
            raise sj.SubjectError(f"{code} no longer passes its gates at tau={tau}: {res.reasons}")
        by_sha = {p.sha256: p for p in photos}
        frozen_ref = next(ph["sha256"] for ph in entry["photos"] if ph.get("isReference"))
        frozen_hold = sorted(ph["sha256"] for ph in entry["photos"] if ph.get("role") == "holdout")
        now_hold = sorted(by_sha[s].sha256 for s in by_sha if by_sha[s].id in res.holdout_ids)
        ref_photo = next(p for p in photos if p.id == res.reference_id)
        if ref_photo.sha256 != frozen_ref or now_hold != frozen_hold:
            raise sj.SubjectError(f"{code}: decide() now picks other roles than the frozen manifest; re-freeze the set")
        consent = None
        if entry["kind"] == "consented":
            consent = _consent_for(code, entry, consent_dir)
        scope = sj.effective_scope(entry["kind"], entry.get("consentScope", "local"), consent=consent, code=code)
        target = ScoringTarget(code, res.arcface_ref, res.sface_ref, (Path(photo_root) / next(
            ph["file"] for ph in entry["photos"] if ph.get("isReference"))).read_bytes())
        out.append(
            BenchSubject(
                code=code, kind=entry["kind"], scope=scope, descriptor=entry["descriptor"], dev_only=dev,
                target=target, reference_id=res.reference_id or "", reference_sha256=ref_photo.sha256,
                holdout_ids=list(res.holdout_ids),
                train_embs=[p.facts.embedding for p in photos if p.id in res.train_ids],
                ceiling=res.ceiling, ref_pose=ref_photo.facts.face_pose, gates=res.gates,
            )
        )
    if wanted is not None:
        missing = wanted - {s.code for s in out}
        if missing:
            raise sj.SubjectError(f"unknown subject codes: {sorted(missing)}")
    return out


STUB_KEYS: Final[frozenset[str]] = frozenset({"subjectCode", "scope", "date", "sha256"})


def write_consent_stub(consent_dir: Path, rec: sj.ConsentRecord) -> Path:
    """Keep only what the bench needs from a signed consent record: code, scope, date and the record's
    sha256. The statement itself (which may name the person) is never stored by the bench."""
    p = Path(consent_dir) / f"{rec.code}.json"
    write_json_atomic(p, {"subjectCode": rec.code, "scope": rec.scope, "date": rec.date, "sha256": rec.sha256})
    return p


def read_consent_stub(p: Path) -> sj.ConsentRecord:
    """A consent stub, or (older layout) a full signed record."""
    try:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise sj.SubjectError(f"consent file unreadable: {exc}") from None
    if not isinstance(data, dict):
        raise sj.SubjectError("consent file must be a JSON object")
    if "statement" in data:
        return sj.read_consent(p)
    if set(data) != STUB_KEYS:
        raise sj.SubjectError("consent stub must have exactly subjectCode, scope, date, sha256")
    code, scope, date, sha = (data[k] for k in ("subjectCode", "scope", "date", "sha256"))
    if not (isinstance(code, str) and sj.CONSENTED_CODE.match(code) and scope in sj.SCOPES
            and isinstance(date, str) and isinstance(sha, str) and len(sha) == 64):
        raise sj.SubjectError("malformed consent stub")
    return sj.ConsentRecord(code, scope, date, sha)


def _consent_for(code: str, entry: dict[str, Any], consent_dir: Path | None) -> sj.ConsentRecord | None:
    if consent_dir is None:
        return None
    p = Path(consent_dir) / f"{code}.json"
    if not p.is_file():
        return None
    try:
        rec = read_consent_stub(p)
    except sj.SubjectError:
        return None
    if rec.sha256 != entry.get("consentSha256"):
        return None
    return rec


# --------------------------------------------------------------------------- writing
def freeze_subject(
    manifest_path: Path,
    photo_root: Path,
    code: str,
    *,
    kind: str,
    scope: str,
    descriptor: str,
    photos: Sequence[sj.AnalyzedPhoto],
    data: dict[str, bytes],
    result: sj.SubjectResult,
    recipe: dict[str, Any] | None = None,
    dev_only: bool = False,
    extra: dict[str, Any] | None = None,
    set_name: str | None = None,
) -> dict[str, Any]:
    """Write the photos (WebP as rendered) and add/replace the subject's manifest entry."""
    files: dict[str, str] = {}
    for p in photos:
        rel = f"{code}/{p.sha256[:16]}{_suffix(data[p.id])}"
        dest = Path(photo_root) / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists():
            dest.write_bytes(data[p.id])
        files[p.id] = rel
    entry = sj.manifest_entry(code, kind=kind, scope=scope, descriptor=descriptor, photos=photos, files=files,
                              result=result, recipe=recipe, dev_only=dev_only)
    if extra:
        entry.update(extra)
    man = read_manifest(manifest_path) if Path(manifest_path).exists() else {
        "set": set_name or Path(manifest_path).stem, "analyzerVersion": ANALYZER_VERSION, "subjects": []}
    man["subjects"] = [s for s in man["subjects"] if s["code"] != code] + [entry]
    man["subjects"].sort(key=lambda s: s["code"])
    write_json_atomic(Path(manifest_path), man)
    return entry


def _suffix(data: bytes) -> str:
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data[:3] == bytes((0xFF, 0xD8, 0xFF)):
        return ".jpg"
    if data[:8] == bytes((0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)):
        return ".png"
    return ".img"


SCOPE_ORDER: Final[tuple[str, ...]] = ("local", "public-numbers", "public-images")


def narrower(a: str, b: str) -> str:
    """The stricter of two consent scopes (unknown values count as local)."""
    ia = SCOPE_ORDER.index(a) if a in SCOPE_ORDER else 0
    ib = SCOPE_ORDER.index(b) if b in SCOPE_ORDER else 0
    return SCOPE_ORDER[min(ia, ib)]


def current_scopes(committed: Path | None, private: Path | None, consent_dir: Path | None) -> dict[str, str]:
    """What each subject may be TODAY, from the manifests and consent records on disk (no image
    analysis). A subject missing here (dev, removed, consent file gone) counts as local."""
    out: dict[str, str] = {}
    if committed is not None and Path(committed).exists():
        man = read_manifest(committed)
        sj.check_committed_manifest(man)
        for s in man["subjects"]:
            if s.get("status") == "accepted":
                out[s["code"]] = "public-images"
    if private is not None and Path(private).exists():
        for s in read_manifest(private)["subjects"]:
            if s.get("kind") == "consented" and s.get("status") == "accepted":
                consent = _consent_for(s["code"], s, consent_dir)
                out[s["code"]] = sj.effective_scope("consented", s.get("consentScope", "local"), consent=consent,
                                                    code=s["code"])
    return out


def subject_far_pairs(subjects: Sequence[BenchSubject], tau: float) -> dict[str, dict[str, list[int]]]:
    """{probe code: {other code: [hits, pairs]}}: train photos of `probe` against `other`'s arcface_ref.
    Stored per pair so every summary variant can compute subjectFar over ITS subjects only (a
    private subject must not move a public number)."""
    out: dict[str, dict[str, list[int]]] = {}
    for s in subjects:
        row = out.setdefault(s.code, {})
        for o in subjects:
            if o.code == s.code:
                continue
            hits = sum(int(cos(e, o.target.arcface_ref) >= tau) for e in s.train_embs)
            row[o.code] = [hits, len(s.train_embs)]
    return out


def subject_far_from_pairs(pairs: Mapping[str, Mapping[str, Sequence[int]]], allowed: set[str]
                           ) -> tuple[float | None, int]:
    hits = n = 0
    for probe, row in pairs.items():
        if probe not in allowed:
            continue
        for other, (h, k) in row.items():
            if other in allowed:
                hits += int(h)
                n += int(k)
    return (None if n == 0 else hits / n), n


def subject_far(subjects: Sequence[BenchSubject], tau: float) -> tuple[float | None, int]:
    """Bench-subject train photos against the OTHER subjects' arcface_ref at tau."""
    hits = n = 0
    for s in subjects:
        for e in s.train_embs:
            for o in subjects:
                if o.code == s.code:
                    continue
                n += 1
                hits += int(cos(e, o.target.arcface_ref) >= tau)
    return (None if n == 0 else hits / n), n
