"""Bench subjects: photo sets, the product's own role decision, identity gates and the fallback.

Roles come from the product, unchanged: every photo goes through photo_analysis.analyze_photo, then
photo_set.decide() picks the holdouts, the arcface_ref (unit mean of the holdouts) and the
reference photo (best train photo). The bench never overrides the holdout count; a subject with
fewer than 12 accepted photos (so fewer than 3 holdouts) is refused.

Checks, each recorded in the subject manifest:
  drift  every photo is compared with the leave-one-out mean of the OTHER photos, with ArcFace and
         (when available) SFace. A photo below tau under either model has drifted to another
         identity; the builder replaces it with a new render, then drops it if it still drifts.
  G1     accepted >= 12 of the photos and <= 1 `different_person` reject
  G2     >= 80 % of train photos have cos(photo, arcface_ref) >= tau     (identity holds)
  G3     cos(reference, arcface_ref) <= 0.85                             (holdouts not near-copies)
  G4     >= 1 holdout with max(|d yaw|, |d pitch|) >= 12 deg from the reference (pose copy cannot win)
  H      every holdout is a DIFFERENT render than the reference: other sha256, other render id
         (own seed and prompt), pixel correlation of the two images < 0.95, embedding cos < 0.97
  G5     (set level) cos(arcface_ref A, arcface_ref B) < tau for every pair of kept subjects
"""

from __future__ import annotations

import dataclasses
import hashlib
import io
import json
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Final, Literal

import numpy as np
from PIL import Image

from clipcart_bench.metrics import cos, gallery
from clipcart_core.face import FaceAnalyzer, sort_faces
from clipcart_core.images import load_reference
from clipcart_core.photo_analysis import ANALYZER_VERSION, PhotoFacts, analyze_photo
from clipcart_core.photo_set import DUP_COS, PhotoIn, decide

SUBJECTS_DIR: Final[Path] = Path(__file__).resolve().parents[2] / "subjects"
EPOCH: Final[datetime] = datetime(2026, 1, 1, tzinfo=UTC)
PHOTOS_PER_SUBJECT: Final[int] = 14
MIN_ACCEPTED: Final[int] = 12
MAX_DIFFERENT_PERSON: Final[int] = 1
G2_MIN_SHARE: Final[float] = 0.80
G3_MAX_CEILING: Final[float] = 0.85
G4_MIN_DEG: Final[float] = 12.0
RENDER_CORR_MAX: Final[float] = 0.95
THUMB: Final[int] = 64
DRIFT_MAX_ATTEMPTS: Final[int] = 3  # first render + 2 replacements per slot

# Two digits S01-S99 (S10-S19 included: the maker's identities run S01..S12); consented are three digits.
SYNTHETIC_CODE: Final[re.Pattern[str]] = re.compile(r"^S(0[1-9]|[1-9][0-9])$")
CONSENTED_CODE: Final[re.Pattern[str]] = re.compile(r"^S1[0-9]{2}$")
ANY_CODE: Final[re.Pattern[str]] = re.compile(r"^S[0-9]{2,3}$")
Scope = Literal["local", "public-numbers", "public-images"]
SCOPES: Final[tuple[str, ...]] = ("local", "public-numbers", "public-images")
Kind = Literal["synthetic", "consented"]


class SubjectError(Exception):
    pass


# --------------------------------------------------------------------------- photos
@dataclass(frozen=True)
class PhotoSource:
    """One photo and how it was made. `render_id` names the diffusion pass (or the camera file):
    two photos with the same render_id are the same render and may never be reference + holdout."""

    data: bytes
    render_id: str
    recipe: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class AnalyzedPhoto:
    id: str  # sha256[:32]
    index: int
    sha256: str
    render_id: str
    recipe: dict[str, Any]
    facts: PhotoFacts
    sface_emb: np.ndarray | None = field(default=None, repr=False, compare=False)
    thumb: np.ndarray | None = field(default=None, repr=False, compare=False)
    kps: np.ndarray | None = field(default=None, repr=False, compare=False)

    @property
    def usable(self) -> bool:
        return self.facts.quality_reject is None and self.facts.embedding is not None


def photo_id(sha256: str) -> str:
    return sha256[:32]


def gray_thumb(rgb: np.ndarray) -> np.ndarray:
    g = np.asarray(Image.fromarray(rgb).convert("L").resize((THUMB, THUMB), Image.Resampling.BILINEAR), dtype=np.float64)
    g = g - g.mean()
    sd = g.std()
    return g / sd if sd > 1e-6 else g


def pixel_corr(a: np.ndarray | None, b: np.ndarray | None) -> float | None:
    if a is None or b is None:
        return None
    return float(np.mean(a * b))


SFaceFn = Callable[[np.ndarray, np.ndarray], np.ndarray]  # (rgb, kps) -> unit embedding


def analyze_sources(
    sources: Sequence[PhotoSource], faces: FaceAnalyzer, *, sface: SFaceFn | None = None, start_index: int = 0
) -> list[AnalyzedPhoto]:
    out: list[AnalyzedPhoto] = []
    for i, src in enumerate(sources):
        facts = analyze_photo(src.data, faces, keep_rgb=True)
        thumb = kps = semb = None
        if facts.rgb is not None:
            thumb = gray_thumb(facts.rgb)
            if facts.quality_reject is None:
                found = sort_faces(list(faces.detect(facts.rgb)))
                if found:
                    kps = np.asarray(found[0].kps, dtype=np.float32)
                    if sface is not None:
                        semb = np.asarray(sface(facts.rgb, kps), dtype=np.float32)
        out.append(
            AnalyzedPhoto(
                id=photo_id(facts.sha256),
                index=start_index + i,
                sha256=facts.sha256,
                render_id=src.render_id,
                recipe=dict(src.recipe),
                facts=dataclasses.replace(facts, rgb=None),
                sface_emb=semb,
                thumb=thumb,
                kps=kps,
            )
        )
    return out


# --------------------------------------------------------------------------- drift
@dataclass(frozen=True)
class DriftHit:
    photo_id: str
    model: str  # arcface | sface
    cos: float


def drift_screen(photos: Sequence[AnalyzedPhoto], tau: float, tau_sface: float | None = None) -> list[DriftHit]:
    """Photos whose identity is far from the leave-one-out mean of the other usable photos."""
    usable = [p for p in photos if p.usable]
    hits: list[DriftHit] = []
    if len(usable) < 3:
        return hits
    for p in usable:
        others = [q.facts.embedding for q in usable if q.id != p.id]
        c = cos(p.facts.embedding, gallery(others))
        if c < tau:
            hits.append(DriftHit(p.id, "arcface", round(c, 4)))
            continue
        if tau_sface is not None and p.sface_emb is not None:
            so = [q.sface_emb for q in usable if q.id != p.id and q.sface_emb is not None]
            if len(so) >= 2:
                cs = cos(p.sface_emb, gallery(so))
                if cs < tau_sface:
                    hits.append(DriftHit(p.id, "sface", round(cs, 4)))
    return hits


# --------------------------------------------------------------------------- decide + gates
@dataclass
class SubjectResult:
    code: str
    accepted: bool
    reasons: list[str]
    gates: dict[str, Any]
    reference_id: str | None
    holdout_ids: list[str]
    train_ids: list[str]
    arcface_ref: np.ndarray | None = field(repr=False, default=None)
    sface_ref: np.ndarray | None = field(repr=False, default=None)
    roles: dict[str, dict[str, Any]] = field(default_factory=dict)
    ceiling: float | None = None


def photo_ins(photos: Sequence[AnalyzedPhoto]) -> list[PhotoIn]:
    """PhotoIn(id=sha256[:32], created_at=EPOCH+i, role='unassigned') with the analysed facts."""
    out = []
    for p in photos:
        f = p.facts
        out.append(
            PhotoIn(
                id=p.id,
                created_at=EPOCH + timedelta(seconds=p.index),
                sha256=f.sha256,
                embedding=f.embedding,
                quality_reject=f.quality_reject,
                role="unassigned",
                det_score=f.det_score,
                face_short_side=f.face_short_side,
                sharpness=f.sharpness,
                face_pose=f.face_pose,
            )
        )
    return out


def _pose_delta(a: Mapping[str, float] | None, b: Mapping[str, float] | None) -> float | None:
    if not a or not b:
        return None
    return max(abs(float(a["yaw"]) - float(b["yaw"])), abs(float(a["pitch"]) - float(b["pitch"])))


def decide_subject(
    code: str, photos: Sequence[AnalyzedPhoto], tau: float, *, enforce: bool = True
) -> SubjectResult:
    """Run the product's decide() unchanged and apply G1-G4 and H. With enforce=False (a smoke-only
    dev subject) the gates are still measured and recorded, but do not refuse the subject."""
    if not ANY_CODE.match(code):
        raise SubjectError(f"bad subject code {code!r}")
    ids = [p.id for p in photos]
    if len(set(ids)) != len(ids):
        raise SubjectError(f"{code}: two photos have the same bytes")
    by_id = {p.id: p for p in photos}
    d = decide(code, photo_ins(photos))
    accepted = [pid for pid, o in d.photos.items() if o.status == "accepted"]
    holdouts = [pid for pid, o in d.photos.items() if o.role == "holdout"]
    train = [pid for pid, o in d.photos.items() if o.role == "train"]
    diff_person = sum(1 for o in d.photos.values() if o.reject_reason == "different_person")
    reasons: list[str] = []
    gates: dict[str, Any] = {"tau": tau, "analyzerVersion": ANALYZER_VERSION}

    g1 = len(accepted) >= MIN_ACCEPTED and diff_person <= MAX_DIFFERENT_PERSON
    gates["G1"] = {"pass": g1, "accepted": len(accepted), "photos": len(photos), "differentPerson": diff_person,
                   "holdouts": len(holdouts)}
    if len(accepted) < MIN_ACCEPTED:
        reasons.append(f"G1: {len(accepted)} accepted photos (< {MIN_ACCEPTED}, so fewer than 3 holdouts)")
    elif diff_person > MAX_DIFFERENT_PERSON:
        reasons.append(f"G1: {diff_person} photos rejected as a different person")

    ref_id = d.reference_photo_id
    ref = d.arcface_ref
    result = SubjectResult(code, False, reasons, gates, ref_id, holdouts, train, ref,
                           roles={pid: {"status": o.status, "role": o.role, "rejectReason": o.reject_reason}
                                  for pid, o in d.photos.items()})
    if ref is None or ref_id is None or not holdouts:
        reasons.append("no reference or no holdouts")
        result.accepted = False if enforce else True
        return result

    # G2: identity holds across the train photos
    train_cos = [cos(by_id[t].facts.embedding, ref) for t in train]
    share = sum(1 for c in train_cos if c >= tau) / max(1, len(train_cos))
    g2 = share >= G2_MIN_SHARE
    gates["G2"] = {"pass": g2, "share": round(share, 4), "minTrainCos": round(min(train_cos), 4) if train_cos else None}
    if not g2:
        reasons.append(f"G2: only {share:.0%} of train photos match the holdouts at tau")

    # G3: the reference is not a near-copy of the holdouts
    ceiling = cos(by_id[ref_id].facts.embedding, ref)
    result.ceiling = round(ceiling, 4)
    g3 = ceiling <= G3_MAX_CEILING
    gates["G3"] = {"pass": g3, "ceiling": round(ceiling, 4)}
    if not g3:
        reasons.append(f"G3: reference scores {ceiling:.3f} against the holdouts (> {G3_MAX_CEILING})")

    # G4: at least one holdout has a clearly different head pose
    deltas = [_pose_delta(by_id[h].facts.face_pose, by_id[ref_id].facts.face_pose) for h in holdouts]
    spread = max((x for x in deltas if x is not None), default=0.0)
    g4 = spread >= G4_MIN_DEG
    gates["G4"] = {"pass": g4, "maxPoseDeltaDeg": round(spread, 1)}
    if not g4:
        reasons.append(f"G4: every holdout is within {G4_MIN_DEG} deg of the reference pose")

    # H: holdouts are different renders than the reference
    hcheck = []
    rp = by_id[ref_id]
    for h in holdouts:
        hp = by_id[h]
        corr = pixel_corr(rp.thumb, hp.thumb)
        c = cos(rp.facts.embedding, hp.facts.embedding)
        same = (
            hp.sha256 == rp.sha256
            or hp.render_id == rp.render_id
            or (corr is not None and corr >= RENDER_CORR_MAX)
            or c >= DUP_COS
        )
        hcheck.append({"holdout": h, "sameRender": same, "pixelCorr": None if corr is None else round(corr, 4),
                       "cos": round(c, 4), "renderId": hp.render_id})
    h_ok = not any(x["sameRender"] for x in hcheck)
    gates["H"] = {"pass": h_ok, "referenceRenderId": rp.render_id, "holdouts": hcheck}
    if not h_ok:
        reasons.append("H: a holdout is the same render as the reference")

    s_hold = [by_id[h].sface_emb for h in holdouts if by_id[h].sface_emb is not None]
    result.sface_ref = gallery(s_hold) if len(s_hold) == len(holdouts) else None
    result.accepted = (not reasons) or not enforce
    return result


# --------------------------------------------------------------------------- building
RenderFn = Callable[[int, int], PhotoSource]  # (slot, attempt) -> a new render


@dataclass
class BuildLog:
    replaced: list[dict[str, Any]] = field(default_factory=list)
    dropped: list[dict[str, Any]] = field(default_factory=list)
    renders: int = 0


def build_candidate(
    code: str,
    render: RenderFn,
    faces: FaceAnalyzer,
    tau: float,
    *,
    n_photos: int = PHOTOS_PER_SUBJECT,
    tau_sface: float | None = None,
    sface: SFaceFn | None = None,
    max_attempts: int = DRIFT_MAX_ATTEMPTS,
    enforce: bool = True,
) -> tuple[SubjectResult, list[AnalyzedPhoto], BuildLog]:
    """Render n photos (one diffusion pass each), replace photos that are unusable or drift to
    another identity (new seed, same slot) up to max_attempts per slot, drop slots that still fail,
    then decide. Worry (a): identity drift is measured and removed BEFORE any method runs."""
    log = BuildLog()
    attempts = {s: 0 for s in range(n_photos)}

    def make(slot: int) -> AnalyzedPhoto:
        src = render(slot, attempts[slot])
        log.renders += 1
        return analyze_sources([src], faces, sface=sface, start_index=slot)[0]

    current: dict[int, AnalyzedPhoto] = {s: make(s) for s in range(n_photos)}
    for _round in range(max_attempts):
        bad: dict[int, str] = {}
        for s, p in current.items():
            if not p.usable:
                bad[s] = f"quality:{p.facts.quality_reject or 'no_embedding'}"
        by_pid = {p.id: s for s, p in current.items()}
        for hit in drift_screen(list(current.values()), tau, tau_sface):
            bad.setdefault(by_pid[hit.photo_id], f"drift:{hit.model}:{hit.cos}")
        if not bad:
            break
        for s, why in sorted(bad.items()):
            if attempts[s] + 1 >= max_attempts:
                log.dropped.append({"slot": s, "reason": why, "renderId": current[s].render_id})
                del current[s]
                continue
            attempts[s] += 1
            log.replaced.append({"slot": s, "reason": why, "renderId": current[s].render_id})
            current[s] = make(s)
    else:
        # last round of replacements was never screened: screen once more and drop what still fails
        by_pid = {p.id: s for s, p in current.items()}
        for s, p in list(current.items()):
            if not p.usable:
                log.dropped.append({"slot": s, "reason": "quality", "renderId": p.render_id})
                del current[s]
        for hit in drift_screen(list(current.values()), tau, tau_sface):
            s = by_pid[hit.photo_id]
            if s in current:
                log.dropped.append({"slot": s, "reason": f"drift:{hit.model}:{hit.cos}", "renderId": current[s].render_id})
                del current[s]
    photos = [current[s] for s in sorted(current)]
    res = decide_subject(code, photos, tau, enforce=enforce)
    res.gates["drift"] = {"replaced": log.replaced, "dropped": log.dropped, "renders": log.renders,
                          "tauSface": tau_sface}
    return res, photos, log


# --------------------------------------------------------------------------- set level
@dataclass(frozen=True)
class Candidate:
    code: str
    kind: str  # synthetic | consented
    scope: str
    result: SubjectResult


@dataclass(frozen=True)
class Selection:
    subjects: tuple[Candidate, ...]
    mode: str  # synthetic | F2 | F1 | none
    dropped: tuple[tuple[str, str], ...]
    public_count: int
    publishable: bool
    pools: dict[str, list[str]]


MIN_SUBJECTS: Final[int] = 4
MAX_SUBJECTS: Final[int] = 6
MIN_PUBLIC_SUBJECTS: Final[int] = 3


def select_subjects(
    candidates: Sequence[Candidate], tau: float, *, minimum: int = MIN_SUBJECTS, maximum: int = MAX_SUBJECTS
) -> Selection:
    """Keep accepted candidates in code order, drop any that look like an earlier kept one (G5),
    then decide the pool mode. Fallback (worry c): with fewer than `minimum` synthetic subjects the
    consented ones join (F2, pools reported separately); with none, consented only (F1). Publishing
    needs at least 3 PUBLIC subjects either way."""
    dropped: list[tuple[str, str]] = []
    kept: list[Candidate] = []
    for c in sorted(candidates, key=lambda x: (x.kind != "synthetic", x.code)):
        if not c.result.accepted or c.result.arcface_ref is None:
            dropped.append((c.code, "; ".join(c.result.reasons) or "refused"))
            continue
        clash = next((k for k in kept if cos(k.result.arcface_ref, c.result.arcface_ref) >= tau), None)
        if clash is not None:
            dropped.append((c.code, f"G5: looks like {clash.code} (cos >= tau)"))
            continue
        kept.append(c)
    synth = [c for c in kept if c.kind == "synthetic"][:maximum]
    cons = [c for c in kept if c.kind == "consented"]
    if len(synth) >= minimum:
        mode, chosen = "synthetic", synth
    elif synth:
        mode, chosen = "F2", synth + cons
    elif cons:
        mode, chosen = "F1", cons
    else:
        mode, chosen = "none", []
    public = [c for c in chosen if c.scope != "local"]
    pools: dict[str, list[str]] = {}
    for c in chosen:
        pools.setdefault(c.kind, []).append(c.code)
    return Selection(tuple(chosen), mode, tuple(dropped), len(public), len(public) >= MIN_PUBLIC_SUBJECTS, pools)


@dataclass(frozen=True)
class BuildStep:
    action: str  # build | retry_pilot | stop
    count: int = 0
    scale: float | None = None
    fallback: str | None = None
    why: str = ""


PILOT_SCALE: Final[float] = 0.6
RETRY_SCALE: Final[float] = 0.75
FIRST_BATCH: Final[int] = 4
MAX_CANDIDATES: Final[int] = 12


def next_build_step(stage: str, passing: int, built: int, *, pilot_retried: bool = False) -> BuildStep:
    """The pre-declared build policy (no other tuning):
    pilot (2 identities) -> both pass: build 4 more; else retry the pilot ONCE at scale 0.75; a
    second failure -> F1. After the batch: >= 4 passing -> stop; else ONE replacement round of new
    identities with the same recipe (2 per missing subject, total <= 12 built); then F2 or F1."""
    if stage == "pilot":
        if passing >= 2:
            return BuildStep("build", FIRST_BATCH, why="pilot passed")
        if not pilot_retried:
            return BuildStep("retry_pilot", 2, scale=RETRY_SCALE, why="pilot failed; one pre-declared retry")
        return BuildStep("stop", fallback="F1", why="pilot failed twice: consented subjects only")
    if stage == "batch":
        if passing >= MIN_SUBJECTS:
            return BuildStep("stop", why=f"{passing} subjects pass")
        extra = min(2 * (MIN_SUBJECTS - passing), MAX_CANDIDATES - built)
        if extra > 0:
            return BuildStep("build", extra, why=f"only {passing} pass: one replacement round")
        return BuildStep("stop", fallback="F2" if passing else "F1", why="candidate cap reached")
    if stage == "replacement":
        if passing >= MIN_SUBJECTS:
            return BuildStep("stop", why=f"{passing} subjects pass")
        return BuildStep("stop", fallback="F2" if passing else "F1", why=f"{passing} synthetic subjects after the replacement round")
    raise ValueError(f"unknown stage {stage}")


# --------------------------------------------------------------------------- consent
@dataclass(frozen=True)
class ConsentRecord:
    code: str
    scope: str
    date: str
    sha256: str


def read_consent(path: Path) -> ConsentRecord:
    """A consent record is a JSON file the person signed off: {"subjectCode", "scope", "date",
    "statement"}. The scope is read FROM the record, never from a command-line flag."""
    raw = Path(path).read_bytes()
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise SubjectError(f"consent record is not JSON: {exc}") from None
    if not isinstance(data, dict):
        raise SubjectError("consent record must be a JSON object")
    code, scope, date, stmt = (data.get(k) for k in ("subjectCode", "scope", "date", "statement"))
    if not isinstance(code, str) or not CONSENTED_CODE.match(code):
        raise SubjectError("consent subjectCode must look like S101 (codes, never names)")
    if scope not in SCOPES:
        raise SubjectError(f"consent scope must be one of {SCOPES}")
    if not isinstance(date, str) or not re.match(r"^\d{4}-\d{2}-\d{2}$", date):
        raise SubjectError("consent date must be YYYY-MM-DD")
    if not isinstance(stmt, str) or len(stmt.strip()) < 20:
        raise SubjectError("consent statement is missing")
    return ConsentRecord(code, scope, date, hashlib.sha256(raw).hexdigest())


def effective_scope(kind: str, claimed: str, *, consent: ConsentRecord | None, code: str) -> str:
    """The scope the bench obeys. A synthetic subject is public. A consented subject is only as
    public as its consent record says; a missing, changed or mismatched record means `local`."""
    if kind == "synthetic":
        return "public-images"
    if kind != "consented":  # dev subjects (smoke only) never leave the laptop
        return "local"
    if consent is None or consent.code != code or consent.scope != claimed:
        return "local"
    return claimed


def allows_rows(scope: str) -> bool:
    return scope in ("public-numbers", "public-images")


def allows_images(scope: str) -> bool:
    return scope == "public-images"


# --------------------------------------------------------------------------- manifest
def file_sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def subject_set_sha256(manifest: Mapping[str, Any]) -> str:
    text = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return "sha256:" + hashlib.sha256(text.encode("ascii")).hexdigest()


def manifest_entry(
    code: str,
    *,
    kind: str,
    scope: str,
    descriptor: str,
    photos: Sequence[AnalyzedPhoto],
    files: Mapping[str, str],
    result: SubjectResult,
    recipe: Mapping[str, Any] | None = None,
    dev_only: bool = False,
) -> dict[str, Any]:
    if kind not in ("synthetic", "consented", "dev"):
        raise SubjectError("kind must be synthetic, consented or dev")
    entries = []
    for p in photos:
        r = result.roles.get(p.id, {})
        entries.append(
            {
                "file": files[p.id],
                "sha256": p.sha256,
                "renderId": p.render_id,
                "recipe": p.recipe,
                "status": r.get("status"),
                "role": r.get("role"),
                "rejectReason": r.get("rejectReason"),
                "isReference": p.id == result.reference_id,
                "pose": p.facts.face_pose,
            }
        )
    return {
        "code": code,
        "kind": kind,
        "consentScope": scope,
        "descriptor": descriptor,
        "devOnly": dev_only,
        "recipe": dict(recipe or {}),
        "status": "accepted" if result.accepted else "refused",
        "reasons": list(result.reasons),
        "gates": result.gates,
        "ceiling": result.ceiling,
        "photos": entries,
    }


def check_committed_manifest(manifest: Mapping[str, Any]) -> None:
    """The committed subject set may hold synthetic people only (private faces never enter the repo)."""
    for s in manifest.get("subjects", []):
        if s.get("kind") != "synthetic":
            raise SubjectError(f"{s.get('code')}: the committed subject set may only hold synthetic subjects")
        if not SYNTHETIC_CODE.match(str(s.get("code", ""))):
            raise SubjectError(f"{s.get('code')}: synthetic codes are S01-S99 (S1xx is for consented people)")
        if s.get("consentScope") != "public-images":
            raise SubjectError(f"{s.get('code')}: synthetic subjects are public-images")


def decode_ok(data: bytes) -> bool:
    try:
        load_reference(data)
        return True
    except Exception:  # noqa: BLE001
        return False


def webp_bytes(rgb: np.ndarray, quality: int = 92) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, format="WEBP", quality=quality)
    return buf.getvalue()
