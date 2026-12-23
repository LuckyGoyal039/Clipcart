"""generate_story jobs (clipcart_local.story_job) with fakes: no DB, no storage, no ffmpeg, no face models.

The engines are scripted fakes (each render is "ok", "frozen", "drift", ... or raises); the clip checks
(frames.sample_*, coherency.motion_stats / face_score / reference_embedding) read that script back; probe, poster
and every ffmpeg run are replaced. The pure core rules (story parsing, joins plan and argv, colour gains, verdicts,
the coherency json) are the real clipcart_core ones when they exist; until the core package lands they are minimal
stand-ins that follow the same contract (docs: the long-story plan, sections 2 and 4). The real ffmpeg pieces are
tested in ai_worker/core/tests (test_story_joins.py, test_story_ffmpeg.py)."""

from __future__ import annotations

import importlib.util
import sys
import types

import clipcart_core.video as _video_pkg

# The long-story core modules may not be merged into this tree yet: register empty placeholders so story_job
# imports. Every function story_job uses from them gets a stand-in below. A no-op once the real modules exist.
for _name in ("coherency", "frames", "joins"):
    _full = f"clipcart_core.video.{_name}"
    if _full not in sys.modules and importlib.util.find_spec(_full) is None:
        sys.modules[_full] = types.ModuleType(_full)
        setattr(_video_pkg, _name, sys.modules[_full])

import json  # noqa: E402
import math  # noqa: E402
from dataclasses import dataclass  # noqa: E402
from pathlib import Path  # noqa: E402
from types import SimpleNamespace  # noqa: E402
from typing import Any  # noqa: E402

import numpy as np  # noqa: E402
import pytest  # noqa: E402
from conftest import CHAR, USER, FakeRepo, FakeStorage  # noqa: E402
from PIL import Image  # noqa: E402
from test_talking_job import FakeTts  # noqa: E402
from test_video_job import VID, VJOB, FakeVideoEngine, FakeVideoRepo, _Conn  # noqa: E402

import imgutil  # noqa: E402
from clipcart_core.video import api as vapi  # noqa: E402
from clipcart_core.video import coherency, ffmpeg, frames, joins, story  # noqa: E402
from clipcart_local import story_job, story_policy, video_job  # noqa: E402
from clipcart_local import videos_db as V  # noqa: E402
from clipcart_local.db import LostLock  # noqa: E402
from clipcart_local.worker import FAILERS, HANDLERS, Runtime  # noqa: E402

G = "11111111-1111-4111-8111-000000000001"
IMGS = [f"11111111-1111-4111-8111-0000000000a{i}" for i in range(1, 7)]
KEYS = {i: f"u/{USER}/c/{CHAR}/gen/{G}/{n}.webp" for n, i in enumerate(IMGS)}
SCRIPT = "SENTINEL voiceover: once upon a time in the park"
LOOK = {"style": "SENTINEL style", "outfit": "SENTINEL outfit"}
CAMS = ["zoom_in", "pan_left", "auto", "auto", "auto", "auto"]
REAL_JOIN_TOOLS = story_job.join_tools  # fake_ff replaces it

# One render's check result, by name: (frozen, black, flicker, face vs its keyframe)
OUTCOMES: dict[str, tuple[bool, bool, float, float | None]] = {
    "ok": (False, False, 0.0, 0.9),
    "weak": (False, False, 0.0, 0.40),  # face between FACE_FAIL and FACE_WEAK: kept as weak
    "drift": (False, False, 0.0, 0.10),  # face below FACE_FAIL: a new seed
    "frozen": (True, False, 0.0, 0.9),
    "black": (False, True, 0.0, None),
    "noface": (False, False, 0.0, None),
}


# ------------------------------------------------------------------ stand-ins for the core contract (plan 2 + 4)
def _story_standin() -> Any:
    @dataclass(frozen=True)
    class Scene:
        generation_id: str
        image_id: str
        motion: str
        camera: str = "auto"
        seq: int = 0
        join: str = "cut"
        place: str = ""

    @dataclass(frozen=True)
    class Look:
        style: str = ""
        outfit: str = ""

    def parse_scenes(raw):
        if not isinstance(raw, list) or not 2 <= len(raw) <= 36:
            raise ValueError("scenes must be a list of 2-36")
        out, prev = [], 0
        for i, sc in enumerate(raw):
            if not isinstance(sc, dict):
                raise ValueError("scene must be an object")
            ids = [sc.get("generationId"), sc.get("imageId")]
            if not all(isinstance(x, str) and len(x) == 36 for x in ids):
                raise ValueError("ids must be uuids")
            motion, camera = sc.get("motion"), sc.get("camera", "auto")
            if not isinstance(motion, str) or not motion.strip() or camera not in vapi.CAMERAS:
                raise ValueError("bad motion or camera")
            seq = sc.get("seq", prev if i else 0)
            join = sc.get("join", "dissolve" if i else "cut")
            out.append(Scene(ids[0], ids[1], motion, camera, seq, join, sc.get("place", "")))
            prev = seq
        return out

    def parse_look(settings):
        look = settings.get("look") if isinstance(settings, dict) else None
        look = look if isinstance(look, dict) else {}
        return Look(*(v if isinstance(v, str) else "" for v in (look.get("style", ""), look.get("outfit", ""))))

    def scene_prompt(scene, look):
        return ", ".join(p for p in (scene.motion, scene.place, look.outfit, look.style) if p.strip())

    def planned_joins(scenes):
        return ["cut"] + ["dissolve" if s.join == "continue" and s.seq != p.seq else s.join
                          for p, s in zip(scenes, scenes[1:])]

    def effective_join(planned, *, end_frame, prev_ok, this_fallback):
        return "cut" if planned == "continue" and (not end_frame or not prev_ok or this_fallback) else planned

    return SimpleNamespace(Scene=Scene, Look=Look, parse_scenes=parse_scenes, parse_look=parse_look,
                           scene_prompt=scene_prompt, planned_joins=planned_joins, effective_join=effective_join,
                           CLIP_S=5, TRIM_S=0.25, DISSOLVE_S=0.5, MIN_SCENES=2, MAX_SCENES=36, MIN_DURATION_S=2,
                           MAX_DURATION_S=180, JOINS=("cut", "dissolve", "continue"))


@dataclass(frozen=True)
class _SceneResult:
    status: str
    tries: int
    face: float | None
    flicker: float
    frozen: bool
    black: bool
    join: str
    seam: float | None

    def to_json(self):
        r = lambda x: None if x is None else round(float(x), 3)  # noqa: E731
        return {"status": self.status, "tries": self.tries, "face": r(self.face), "flicker": r(self.flicker),
                "frozen": self.frozen, "black": self.black, "join": self.join, "seam": r(self.seam)}


def _coherency_standins() -> dict[str, Any]:
    def clip_verdict(motion, face):
        if motion.frozen or motion.black or (face is not None and face < 0.30):
            return "retry"
        return "weak" if (face is not None and face < 0.45) or motion.flicker > 0.10 else "ok"

    def identity(refs):
        ok = [r for r in refs if r is not None]
        if len(refs) < 2 or refs[0] is None or len(ok) < 2:
            return None
        return float(np.mean([float(np.dot(refs[0], r)) for r in ok[1:]]))

    def story_score(scenes):
        return max(0, min(100, round(100 * sum(1 if s.status == "ok" else 0.5 if s.status == "weak" else 0
                                               for s in scenes) / max(1, len(scenes)))))

    def coherency_json(scenes, ident, *, final):
        return {"v": 1, "score": story_score(scenes) if final else None, "identity": ident,
                "weak": sum(1 for s in scenes if s.status != "ok"), "scenes": [s.to_json() for s in scenes]}

    return {
        "SceneResult": _SceneResult, "clip_verdict": clip_verdict, "identity": identity, "story_score": story_score,
        "coherency_json": coherency_json, "IDENTITY": "identity-gains",
        "color_stats": lambda fr: tuple(float(np.mean(f)) for f in fr),
        "plan_gains": lambda stats, seqs, js: ["identity-gains"] * len(stats),
        "apply_gains": lambda rgb, g: rgb,
        "seam_delta_e": lambda a, b: float(abs(np.mean(a) - np.mean(b))),
    }


@dataclass(frozen=True)
class _ClipPlan:
    frames: int
    head_trim: int
    tail_trim: int
    head_d: int
    tail_d: int
    join: str = "cut"

    @property
    def kept(self):
        return self.frames - self.head_trim - self.tail_trim

    @property
    def body(self):
        return self.kept - self.head_d - self.tail_d

    @property
    def first_kept(self):
        return self.head_trim

    @property
    def last_kept(self):
        return self.frames - 1 - self.tail_trim

    def pieces(self):
        return tuple(p for p, n in (("head", self.head_d), ("body", 1), ("tail", self.tail_d)) if n)


def _joins_standins() -> dict[str, Any]:
    def seam_frames(fps):
        return round(0.25 * fps), round(0.5 * fps)

    def plan_clips(fr, js, fps):
        n, (trim, d) = len(fr), seam_frames(fps)
        out = []
        for i in range(n):
            before, after = js[i], (js[i + 1] if i + 1 < n else "cut")
            out.append(_ClipPlan(fr[i], 1 if before == "continue" else trim, 0 if after == "continue" else trim,
                                 d if before == "dissolve" else 0, d if after == "dissolve" else 0, before))
        return out

    def concat_order(plans, outs, dissolves):
        order = []
        for k, p in enumerate(plans):
            order += ([dissolves[k]] if p.head_d else []) + [outs[k]["body"]]
        return order

    def final_args(list_file, audio, out, fr, fps, kbps, encoder):
        a = ["-f", "concat", "-safe", "0", "-i", str(list_file)] + (["-i", str(audio)] if audio else [])
        return a + ["-b:v", f"{kbps}k", str(out)], min(fr, 180 * fps)

    return {
        "ClipPlan": _ClipPlan, "plan_clips": plan_clips, "seam_frames": seam_frames,
        "REQUIRED_FILTERS": frozenset({"xfade", "lutrgb"}),
        "total_frames": lambda plans: sum(p.body + p.head_d for p in plans),
        "piece_outs": lambda wd, i, plan: {p: Path(wd) / f"c{i:03d}-{p}.mp4" for p in plan.pieces()},
        "dissolve_out": lambda wd, i: Path(wd) / f"x{i:03d}.mp4",
        "concat_order": concat_order,
        "normalise_args": lambda src, plan, w, h, fps, g, outs, enc: ["-i", str(src), *map(str, outs.values())],
        "dissolve_args": lambda tail, head, out, w, h, fps, d, enc: ["-i", str(tail), "-i", str(head), str(out)],
        "concat_list": lambda pieces, *a: "".join(f"file '{p.name}'\n" for p in pieces),
        "concat_frames": lambda plans: [n for p in plans for n in ((p.head_d,) if p.head_d else ()) + (p.body,)],
        "video_kbps": lambda seconds: 1900,
        "final_args": final_args,
    }


# ------------------------------------------------------------------ fakes
class StoryRepo(FakeVideoRepo):
    def __init__(self, repo: FakeRepo) -> None:
        super().__init__(repo)
        self.scenes: dict[str, Any] = {}
        self.sources = dict(KEYS)
        self.coherency: list[dict[str, Any]] = []

    def load_scenes(self, vid):
        return self.scenes.get(vid)

    def load_scene_sources(self, video, ids):
        assert video["user_id"] == USER
        return {i.lower(): self.sources[i] for i in ids if i in self.sources}

    def write_coherency(self, vid, doc):
        json.dumps(doc)  # the doc must be plain json
        v = self.repo.videos.get(vid)
        if v and v["status"] == "running":
            self.coherency.append(doc)

    def touch(self, job, vid):
        self.events.append("touch")
        super().touch(job, vid)


class _Grey:
    def __init__(self, path: Path) -> None:
        self.path = str(path)


class _Samples(list):
    path = ""


class ScriptedEngine(FakeVideoEngine):
    """Each make_video takes the next script item: an outcome name (see OUTCOMES) or an exception to raise."""

    def __init__(self, script: list[Any] | None = None, events: list[str] | None = None, name: str = "fake",
                 **kw) -> None:
        super().__init__(**kw)
        self.name = name
        self.script = list(script or [])
        self.events = events if events is not None else []
        self.prompts: list[str] = []
        self.made: list[vapi.VideoSettings] = []  # settings of every render
        self.starts: list[Image.Image] = []

    def make_video(self, image, prompt, settings, out_path, ctx):
        self.events.append("render")
        self.prompts.append(prompt)
        self.made.append(settings)
        self.starts.append(image)
        item = self.script.pop(0) if self.script else "ok"
        if isinstance(item, BaseException):
            self.calls += 1
            raise item
        vf = super().make_video(image, prompt, settings, out_path, ctx)
        CHECKS[str(out_path)] = item
        return vf


CHECKS: dict[str, str] = {}


@pytest.fixture(autouse=True)
def core(monkeypatch):
    """The core contract: real functions where they exist, stand-ins otherwise; the clip checks always scripted."""
    CHECKS.clear()
    if not hasattr(story, "parse_look"):
        monkeypatch.setattr(story_job, "story", _story_standin())
    for mod, standins in ((coherency, _coherency_standins()), (joins, _joins_standins())):
        for name, fn in standins.items():
            if not hasattr(mod, name):
                monkeypatch.setattr(mod, name, fn, raising=False)
    state: dict[str, Any] = {"rgb": [], "last": [], "plans": [], "faces": object()}

    def sample_rgb(clip, indices, ctx):
        state["rgb"].append(list(indices))
        out = _Samples(np.full((8, 8, 3), 100 + 20 * len(state["rgb"]) % 120, dtype=np.uint8) for _ in indices)
        out.path = str(clip)
        return out

    def last_frame(clip, n_frames, ctx):
        state["last"].append((Path(clip).parent.parent.name, n_frames))
        im = Image.new("RGB", (768, 768), (1, 2, 3))
        state.setdefault("last_images", []).append(im)
        return im

    def motion(grey):
        frozen, black, flicker, _ = OUTCOMES[CHECKS[grey.path]]
        return SimpleNamespace(frozen=frozen, black=black, flicker=flicker, mean_diff=3.0)

    def plan_clips(fr, js, fps, _real=joins.plan_clips):
        state["plans"].append((list(fr), list(js)))
        return _real(fr, js, fps)

    monkeypatch.setattr(frames, "sample_grey", lambda clip, ctx, width=160: _Grey(clip), raising=False)
    monkeypatch.setattr(frames, "sample_rgb", sample_rgb, raising=False)
    monkeypatch.setattr(frames, "last_frame", last_frame, raising=False)
    monkeypatch.setattr(coherency, "motion_stats", motion, raising=False)
    monkeypatch.setattr(coherency, "face_score", lambda fr, ref, faces: OUTCOMES[CHECKS[fr.path]][3], raising=False)
    monkeypatch.setattr(coherency, "reference_embedding", lambda rgb, faces: np.ones(4) / 2.0, raising=False)
    monkeypatch.setattr(joins, "plan_clips", plan_clips)
    monkeypatch.setattr(story_job, "story_faces", lambda jlog: state["faces"])
    return state


@pytest.fixture
def tmp_root(monkeypatch, tmp_path):
    root = tmp_path / "video-tmp"
    monkeypatch.setattr(video_job, "video_tmp_root", lambda: root)
    return root


@pytest.fixture
def fake_ff(monkeypatch):
    """probe / moov / audio probe / poster / every ffmpeg run / the Ken Burns fallback, without ffmpeg."""
    state: dict[str, Any] = {"runs": [], "frames": None, "big": 0, "fail_final": None, "kb": []}

    def run(args, total, ctx, *, tools=None, cap_s=0.0, **kw):
        args = [str(a) for a in args]
        final = any(a.endswith("story.mp4") for a in args)
        state["runs"].append(("final" if final else "piece", total, args))
        if final and state["fail_final"] is not None:
            raise state["fail_final"]
        for a in args:
            p = Path(a)
            if a.endswith(".mp4") and p.parent.is_dir() and (not p.exists() or p.name == "story.mp4"):
                p.write_bytes(b"\x00\x00\x00\x08ftyp" + b"s" * 8000)
        if final:
            state["frames"] = total

    def probe(p, tools=None):
        if p.name == "clip.mp4":
            return {"codec": "h264", "pix_fmt": "yuv420p", "width": 768, "height": 768, "duration_s": 5.0,
                    "frames": 120, "size": p.stat().st_size}
        size = p.stat().st_size
        if state["big"] > 0:
            state["big"] -= 1
            size = vapi.MAX_VIDEO_BYTES + 1
        return {"codec": "h264", "pix_fmt": "yuv420p", "width": 768, "height": 768,
                "duration_s": state["frames"] / 24, "frames": state["frames"], "size": size}

    def probe_audio(p, tools=None):
        return {"codec": "aac", "sample_rate": 48000, "channels": 1, "duration_s": state["frames"] / 24}

    def poster(mp4, png, tools=None):
        Image.fromarray(imgutil.face_like_rgb(768, 768)).save(png, format="PNG")

    class FakeKB(FakeVideoEngine):
        name = "kenburns"
        version = "2"

        def plan(self, src_w, src_h, req):  # the real Ken Burns plans a 1024 px long side
            s = super().plan(src_w, src_h, req)
            return vapi.VideoSettings(**{**s.__dict__, "width": 1024, "height": 1024})

        def make_video(self, image, prompt, settings, out_path, ctx):
            state["kb"].append((Path(out_path).parent.parent.name, settings.end_image is not None,
                                (settings.width, settings.height)))
            vf = super().make_video(image, prompt, settings, out_path, ctx)
            CHECKS[str(out_path)] = "noface" if state.get("kb_noface") else "ok"
            return vf

    monkeypatch.setattr(ffmpeg, "run_ffmpeg", run)
    monkeypatch.setattr(ffmpeg, "probe", probe)
    monkeypatch.setattr(ffmpeg, "moov_before_mdat", lambda p: True)
    monkeypatch.setattr(ffmpeg, "extract_poster", poster)
    monkeypatch.setattr(story_job.av, "probe_audio", probe_audio)
    monkeypatch.setattr(story_job, "join_tools", lambda: (None, "libx264"))
    monkeypatch.setattr(story_job, "fallback_engine", lambda: FakeKB())
    return state


@pytest.fixture
def srt(tmp_root):
    repo = FakeRepo()
    storage = FakeStorage()
    for n, key in enumerate(KEYS.values()):
        storage.objects[key] = (imgutil.encode(imgutil.face_like_rgb(900 - 80 * n, 700), "WEBP"), "image/webp")
    vrepo = StoryRepo(repo)
    rt = Runtime(repo=repo, storage=storage, engine=None, faces=None, progress_interval=0.0,
                 video_engine=ScriptedEngine(events=vrepo.events), video_repo=lambda _rt: vrepo)
    rt.vrepo = vrepo  # type: ignore[attr-defined]
    rt.tts_engine = FakeTts()
    return rt


def engine(rt, script=None, **kw) -> ScriptedEngine:
    rt.video_engine = ScriptedEngine(script, events=rt.vrepo.events, **kw)
    return rt.video_engine


def add_story(rt, *, n: int = 3, video: dict[str, Any] | None = None, scenes: Any = "default", claimed=True,
              job: dict[str, Any] | None = None, extra: list[dict[str, Any]] | None = None):
    v = {"id": VID, "user_id": USER, "character_id": CHAR, "source_kind": "generation_image",
         "source_generation_id": G, "source_image_id": IMGS[0], "source_photo_id": None,
         "source_storage_key": KEYS[IMGS[0]], "prompt": "", "duration_s": 10, "motion": "auto",
         "aspect": "square", "seed": 7, "settings": {"v": 1, "camera": "zoom_in"}, "status": "queued",
         "stage": "queued", "progress": 0, "kind": "story", "voice": None}
    v.update(video or {})
    rt.repo.videos[v["id"]] = v
    if scenes == "default":
        scenes = [{"generationId": G, "imageId": IMGS[i], "motion": f"SENTINEL motion {i + 1}", "camera": CAMS[i],
                   "seq": 0, "join": "cut", "place": ""} for i in range(n)]
        for s, e in zip(scenes, extra or [], strict=False):
            s.update(e)
    rt.vrepo.scenes[v["id"]] = scenes
    j = {"id": VJOB, "type": "generate_story", "status": "running" if claimed else "waiting",
         "payload": {"videoId": v["id"], "characterId": CHAR}, "attempts": 1 if claimed else 0, "max_attempts": 2,
         "request_id": "req-s", "locked_by": rt.repo.worker_id if claimed else None}
    j.update(job or {})
    rt.repo.jobs[j["id"]] = j
    return dict(j)


def keys():
    base = f"u/{USER}/c/{CHAR}/vid/{VID}/"
    return base + "video.mp4", base + "poster.webp", base + "poster-thumb.webp"


def final_doc(rt) -> dict[str, Any]:
    return json.loads(rt.repo.videos[VID]["coherency"])


def scene_docs(rt) -> list[dict[str, Any]]:
    return final_doc(rt)["scenes"]


# ------------------------------------------------------------------ wiring
def test_the_worker_dispatches_story_jobs():
    assert HANDLERS["generate_story"] is story_job.process_story
    assert FAILERS["generate_story"] is video_job.fail
    assert story_job.FINISH_STORY_SQL is V.FINISH_STORY_SQL


def test_the_story_finish_adds_the_coherency_column_and_the_live_write_is_guarded():
    norm = lambda s: " ".join(s.split())  # noqa: E731
    assert norm(V.FINISH_STORY_SQL) == norm(V.FINISH_TALKING_SQL).replace(
        "duration_s = %(duration_s)s,", "duration_s = %(duration_s)s, coherency = %(coherency)s::jsonb,")
    conn = _Conn()
    V.VideoRepo(conn, "w").write_coherency(VID, {"v": 1, "score": None, "scenes": []})
    sql, params = conn.sql[-1]
    assert "SET coherency = %s::jsonb" in sql and sql.endswith("WHERE id = %s AND status = 'running'")
    assert json.loads(params[0]) == {"v": 1, "score": None, "scenes": []} and params[1] == VID


# ------------------------------------------------------------------ success
def test_three_scenes_render_in_order_check_and_join_into_one_video(srt, fake_ff, tmp_root, core):
    job = add_story(srt, video={"settings": {"v": 1, "camera": "zoom_in", "look": LOOK}},
                    extra=[{"place": "SENTINEL park"}, {"place": "SENTINEL park"}, {"seq": 1, "join": "dissolve"}])
    res = story_job.process_story(srt, job)
    assert res.status == "succeeded", res.failure
    eng = srt.video_engine
    assert eng.prompts == ["SENTINEL motion 1, SENTINEL park, SENTINEL outfit, SENTINEL style",
                           "SENTINEL motion 2, SENTINEL park, SENTINEL outfit, SENTINEL style",
                           "SENTINEL motion 3, SENTINEL outfit, SENTINEL style"]
    assert [s.camera for s in eng.made] == ["zoom_in", "pan_left", "auto"]
    assert [s.duration_s for s in eng.made] == [story_job.story.CLIP_S] * 3
    assert [s.seed for s in eng.made] == [7, 8, 9]
    assert [r.aspect for r in eng.requests] == ["square"] * 4  # sizing plan, 3 renders: all with the story aspect
    assert [im.size for im in eng.starts[1:]] == [(768, 768), (768, 768)]  # later images are cropped to scene 1's
    assert all(s.end_image is None for s in eng.made)
    assert core["plans"] == [([120, 120, 120], ["cut", "cut", "dissolve"])]
    finals = [r for r in fake_ff["runs"] if r[0] == "final"]
    assert len(finals) == 1 and len([r for r in fake_ff["runs"] if r[0] == "piece"]) == 3 + 1  # 3 clips, 1 dissolve
    mp4, poster, thumb = keys()
    assert {mp4, poster, thumb} <= set(srt.storage.objects)
    v = srt.repo.videos[VID]
    assert v["status"] == "succeeded" and v["progress"] == 100 and v["engine"] == "fake@1"
    assert v["frames"] == fake_ff["frames"] and v["duration_ms"] == round(v["frames"] * 1000 / 24)
    assert v["duration_s"] == math.ceil(v["frames"] / 24 - 1e-6)
    assert v["audio_duration_ms"] is None and v["tts_engine"] is None
    assert srt.vrepo.finish_sql == story_job.FINISH_STORY_SQL
    doc = final_doc(srt)
    assert set(doc) == {"v", "score", "identity", "weak", "scenes"} and isinstance(doc["score"], int)
    assert 0 <= doc["score"] <= 100 and doc["weak"] == 0
    assert [(s["status"], s["tries"], s["join"]) for s in doc["scenes"]] == [("ok", 1, "cut"), ("ok", 1, "cut"),
                                                                             ("ok", 1, "dissolve")]
    assert set(doc["scenes"][0]) == {"status", "tries", "face", "flicker", "frozen", "black", "join", "seam"}
    assert doc["scenes"][0]["seam"] is None and all(s["seam"] is not None for s in doc["scenes"][1:])
    result = srt.repo.jobs[VJOB]["result"]
    assert result["scenes"] == 3 and result["coherency"] == doc["score"] and result["weakScenes"] == 0
    assert result["retries"] == 0
    assert srt.tts_engine.calls == []  # no voiceover: the voice engine is never called
    assert list(tmp_root.iterdir()) == []


def test_the_live_report_grows_scene_by_scene_and_the_final_one_has_the_score(srt, fake_ff):
    story_job.process_story(srt, add_story(srt))
    docs = srt.vrepo.coherency
    assert [len(d["scenes"]) for d in docs] == [0, 1, 2, 3]  # an empty report first (a retry starts clean)
    assert all(d["score"] is None for d in docs)
    assert isinstance(final_doc(srt)["score"], int)


def test_the_lock_is_touched_after_every_attempt_and_during_the_join(srt, fake_ff):
    engine(srt, ["frozen", "ok", "drift", "ok", "ok"])
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    ev = srt.vrepo.events
    renders = [i for i, e in enumerate(ev) if e == "render"]
    assert len(renders) == 5
    for a, b in zip(renders, renders[1:] + [len(ev)]):
        assert "touch" in ev[a + 1:b]  # every render is followed by a touch before the next one
    assert ev[renders[-1] + 1:].count("touch") >= 3 + 1 + 1  # each clip's pieces, the final encode, the upload


def test_progress_walks_the_scenes_and_never_goes_down(srt, fake_ff):
    engine(srt, ["ok", "frozen", "ok", "ok"])
    story_job.process_story(srt, add_story(srt))
    values = [p for _, p in srt.vrepo.writes]
    stages = [s for s, _ in srt.vrepo.writes]
    assert values == sorted(values)
    assert stages[0] == "preparing" and "loading_model" in stages and stages[-1] == "uploading"
    assert "speaking" not in stages
    for k in (1, 2, 3):  # every scene's start shows up on the bar
        assert story_policy.scene_progress(k, 3, 0.0) in values
    assert story_policy.final_progress(0.0) <= max(v for v in values if v < story_policy.UPLOADING)


def test_a_voiceover_is_spoken_once_and_mixed_in(srt, fake_ff):
    res = story_job.process_story(srt, add_story(srt, n=2, video={"prompt": SCRIPT, "voice": "en_us_male"}))
    assert res.status == "succeeded", res.failure
    assert srt.tts_engine.calls == [(SCRIPT, "en_us_male")]
    final = [r for r in fake_ff["runs"] if r[0] == "final"][0]
    assert any(a.endswith("speech.wav") for a in final[2])
    v = srt.repo.videos[VID]
    assert v["tts_engine"] == "faketts@1" and 300 < v["audio_duration_ms"] <= v["duration_ms"]
    stages = [s for s, _ in srt.vrepo.writes]
    assert stages.index("speaking") < stages.index("loading_model")


def test_speech_over_three_minutes_fails_before_any_clip(srt, fake_ff):
    script = " ".join(["9"] * 600)  # about 222 s with the tones voice
    res = story_job.process_story(srt, add_story(srt, video={"prompt": script, "voice": "en_us_male"}))
    assert res.status == "failed" and res.failure.code == "SCRIPT_TOO_LONG"
    assert srt.video_engine.calls == 0


def test_logs_never_carry_a_motion_line_a_place_the_look_or_the_script(srt, fake_ff, capsys):
    engine(srt, ["ok", "drift", "ok", "ok"])
    story_job.process_story(srt, add_story(srt, video={"prompt": SCRIPT, "voice": "en_us_female",
                                                       "settings": {"v": 1, "look": LOOK}},
                                           extra=[{"place": "SENTINEL park"}]))
    out = capsys.readouterr()
    assert "SENTINEL" not in out.out + out.err
    assert "scene_ready" in out.out + out.err and "scene_retry" in out.out + out.err


def test_ffmpeg_argv_never_carries_user_text(srt, fake_ff):
    story_job.process_story(srt, add_story(srt, video={"settings": {"v": 1, "look": LOOK}},
                                           extra=[{"place": "SENTINEL park"}]))
    assert fake_ff["runs"] and not any("SENTINEL" in a for r in fake_ff["runs"] for a in r[2])


# ------------------------------------------------------------------ retries and fallbacks
def test_a_bad_clip_is_rendered_again_with_a_new_seed(srt, fake_ff):
    eng = engine(srt, ["ok", "frozen", "ok", "ok"])
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    assert [s.seed for s in eng.made] == [7, 8, 8 + story_policy.SEED_STEP, 9]
    assert [(s["status"], s["tries"]) for s in scene_docs(srt)] == [("ok", 1), ("ok", 2), ("ok", 1)]
    assert srt.repo.jobs[VJOB]["result"]["retries"] == 1
    assert fake_ff["kb"] == []


def test_a_face_between_fail_and_weak_is_kept_as_weak(srt, fake_ff):
    engine(srt, ["ok", "weak", "ok"])
    story_job.process_story(srt, add_story(srt))
    assert [(s["status"], s["tries"]) for s in scene_docs(srt)] == [("ok", 1), ("weak", 1), ("ok", 1)]
    assert final_doc(srt)["weak"] == 1 and srt.repo.jobs[VJOB]["result"]["weakScenes"] == 1


def test_three_bad_renders_fall_back_to_ken_burns_and_a_continue_after_it_becomes_a_cut(srt, fake_ff, core):
    eng = engine(srt, ["ok", "drift", "drift", "drift", "ok"])
    res = story_job.process_story(srt, add_story(srt, extra=[{}, {"join": "continue"}, {"join": "continue"}]))
    assert res.status == "succeeded", res.failure
    docs = scene_docs(srt)
    assert [(s["status"], s["tries"], s["join"]) for s in docs] == [("ok", 1, "cut"), ("fallback", 3, "cut"),
                                                                    ("ok", 1, "cut")]
    assert fake_ff["kb"] == [("scene-2", False, (768, 768))]  # the fallback never gets an end image
    assert core["last"] == [("scene-1", 120)]  # only scene 2's AI tries start on a last frame, not scene 3
    assert all(s.end_image is not None for s in eng.made[1:4])
    assert eng.made[-1].end_image is None and len(eng.made) == 5
    assert srt.repo.jobs[VJOB]["result"]["retries"] == 2


def test_the_story_wide_retry_budget_caps_new_seeds(srt, fake_ff):
    engine(srt, ["frozen", "frozen", "frozen", "black", "ok"])
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    assert story_policy.retry_budget(3) == 2
    assert [(s["status"], s["tries"]) for s in scene_docs(srt)] == [("fallback", 3), ("fallback", 1), ("ok", 1)]
    assert srt.repo.jobs[VJOB]["result"]["retries"] == 2 and [k[0] for k in fake_ff["kb"]] == ["scene-1", "scene-2"]


def test_a_story_short_on_time_skips_the_ai_engine(srt, fake_ff):
    srt.video_deadline_s = story_policy.MIN_AI_ATTEMPT_S - 1  # no AI render could get its minimum
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    assert srt.video_engine.calls == 0
    assert [(s["status"], s["tries"]) for s in scene_docs(srt)] == [("fallback", 0)] * 3


@pytest.mark.parametrize("err", [vapi.EngineUnavailable("modal_unreachable"), vapi.VideoTimeout("remote_timeout")])
def test_an_engine_that_is_down_sends_the_rest_of_the_story_to_ken_burns(srt, fake_ff, err):
    eng = engine(srt, ["ok", err, "ok"])
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    assert eng.calls == 2  # no AI call after the engine went down
    assert [(s["status"], s["tries"]) for s in scene_docs(srt)] == [("ok", 1), ("fallback", 1), ("fallback", 0)]


@pytest.mark.parametrize("err", [vapi.VideoTimeout(), vapi.EngineFailed("encode_failed"), vapi.GpuOutOfMemory()])
def test_one_failed_ai_render_is_tried_again(srt, fake_ff, err):
    eng = engine(srt, [err, "ok", "ok", "ok"])
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    assert eng.calls == 4 and [(s["status"], s["tries"]) for s in scene_docs(srt)] == [("ok", 2), ("ok", 1), ("ok", 1)]


def test_continue_starts_on_the_last_frame_and_ends_on_the_keyframe(srt, fake_ff, core):
    eng = engine(srt)
    res = story_job.process_story(srt, add_story(srt, n=2, extra=[{}, {"join": "continue"}]))
    assert res.status == "succeeded", res.failure
    assert core["last"] == [("scene-1", 120)]
    assert eng.starts[1] is core["last_images"][0]
    assert eng.made[0].end_image is None and eng.made[1].end_image is not None
    assert eng.made[1].end_image.size == (768, 768)
    assert core["plans"] == [([120, 120], ["cut", "continue"])]
    assert [s["join"] for s in scene_docs(srt)] == ["cut", "continue"]


def test_an_engine_without_end_frames_turns_continue_into_a_cut(srt, fake_ff, core):
    caps = vapi.VideoCapabilities(frozenset(vapi.CAMERAS), True, False)
    eng = engine(srt, capabilities=caps)
    res = story_job.process_story(srt, add_story(srt, n=2, extra=[{}, {"join": "continue"}]))
    assert res.status == "succeeded", res.failure
    assert core["last"] == [] and all(s.end_image is None for s in eng.made)
    assert [s["join"] for s in scene_docs(srt)] == ["cut", "cut"]


def test_ken_burns_as_the_engine_is_tried_once_and_a_bad_verdict_is_kept_as_weak(srt, fake_ff):
    eng = engine(srt, ["frozen", "black", "ok"], name="kenburns")
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    assert eng.calls == 3 and fake_ff["kb"] == []  # no retry, no separate fallback engine
    # a still keyframe or a static camera reads as frozen: never held against a Ken Burns clip
    assert [(s["status"], s["tries"]) for s in scene_docs(srt)] == [("ok", 1), ("weak", 1), ("ok", 1)]


def test_ken_burns_as_the_engine_failing_fails_the_story_with_the_scene_number(srt, fake_ff):
    engine(srt, ["ok", vapi.EngineFailed("encode_failed")], name="kenburns")
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed" and res.failure.message.startswith("Scene 2 of 3: ")
    assert not [k for k in srt.storage.objects if "/vid/" in k]


def test_a_failing_fallback_fails_the_story(srt, fake_ff, monkeypatch):
    def broken():
        raise vapi.EngineUnavailable("no_zoompan")

    monkeypatch.setattr(story_job, "fallback_engine", broken)
    engine(srt, ["ok", "frozen", "frozen", "frozen"])
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "waiting" and res.failure.code == "ENGINE_UNAVAILABLE"
    assert res.failure.message.startswith("Scene 2 of 3: ")


def test_without_face_models_the_face_check_is_skipped_not_failed(srt, fake_ff, core):
    core["faces"] = None
    engine(srt, ["drift", "drift", "drift"])  # would be face drift, but nothing measures faces
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    docs = scene_docs(srt)
    assert [(s["status"], s["tries"], s["face"]) for s in docs] == [("ok", 1, None)] * 3
    assert final_doc(srt)["identity"] is None


def test_a_legacy_six_scene_row_without_seq_or_join_renders_with_dissolves(srt, fake_ff, core):
    scenes = [{"generationId": G, "imageId": IMGS[i], "motion": f"m{i}", "camera": "auto"} for i in range(6)]
    res = story_job.process_story(srt, add_story(srt, scenes=scenes))
    assert res.status == "succeeded", res.failure
    assert core["plans"] == [([120] * 6, ["cut"] + ["dissolve"] * 5)]
    assert len([r for r in fake_ff["runs"] if r[0] == "piece"]) == 6 + 5
    assert [s["join"] for s in scene_docs(srt)] == ["cut"] + ["dissolve"] * 5


# ------------------------------------------------------------------ phase 2: final, never retried
def test_a_join_failure_after_the_clips_is_final(srt, fake_ff):
    fake_ff["fail_final"] = vapi.VideoTimeout()
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed" and not res.failure.retryable and res.failure.code == "TIMEOUT"
    assert "retried" not in res.failure.message
    assert srt.repo.jobs[VJOB]["status"] == "failed" and srt.repo.videos[VID]["status"] == "failed"


def test_an_upload_failure_after_the_clips_is_final(srt, fake_ff):
    srt.storage.fail_put = True
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed" and not res.failure.retryable and res.failure.code == "STORAGE_ERROR"
    assert not [k for k in srt.storage.objects if "/vid/" in k]


def test_a_story_over_the_size_limit_is_encoded_once_more_at_a_lower_bitrate(srt, fake_ff):
    fake_ff["big"] = 1
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "succeeded", res.failure
    finals = [r for r in fake_ff["runs"] if r[0] == "final"]
    assert len(finals) == 2


def test_a_bad_clip_from_every_engine_fails_the_scene(srt, fake_ff, monkeypatch):
    real = ffmpeg.probe
    monkeypatch.setattr(ffmpeg, "probe", lambda p, tools=None: {**real(p), "codec": "vp9"})
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed" and res.failure.message.startswith("Scene 1 of 3: ")
    assert srt.video_engine.calls == story_policy.MAX_TRIES and [k[0] for k in fake_ff["kb"]] == ["scene-1"]


# ------------------------------------------------------------------ failures before and during phase 1
def test_a_story_out_of_time_before_a_scene_is_retried(srt, fake_ff, monkeypatch):
    monkeypatch.setattr(story_policy, "story_deadline_s", lambda n, voiced: 1e-9)
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "waiting" and res.failure.code == "TIMEOUT" and res.failure.retryable
    assert srt.repo.jobs[VJOB]["status"] == "waiting" and srt.repo.videos[VID]["status"] == "queued"


def test_ffmpeg_without_the_join_filters_is_retryable_before_any_clip(srt, fake_ff, monkeypatch):
    monkeypatch.setattr(story_job, "join_tools", REAL_JOIN_TOOLS)
    monkeypatch.setattr(ffmpeg, "find_tools", lambda environ=None: "tools")
    monkeypatch.setattr(ffmpeg, "list_filters", lambda tools=None: frozenset({"zoompan", "xfade"}))
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "waiting" and res.failure.code == "ENGINE_UNAVAILABLE"
    assert res.failure.reason == "ffmpeg_missing_filter" and "lutrgb" in res.failure.message
    assert srt.video_engine.calls == 0


def test_a_deleted_scene_image_is_final_before_any_clip(srt, fake_ff):
    del srt.vrepo.sources[IMGS[1]]
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "failed" and res.failure.code == "SOURCE_MISSING"
    assert res.failure.message.startswith("Scene 2 of 3")
    assert srt.video_engine.calls == 0


def test_a_scene_download_error_is_retried(srt, fake_ff):
    srt.storage.fail_get = True
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "waiting" and res.failure.code == "STORAGE_ERROR" and srt.video_engine.calls == 0


@pytest.mark.parametrize("scenes", [None, [], "x", [{"imageId": "nope"}]])
def test_a_tampered_scene_list_is_final(srt, fake_ff, scenes):
    res = story_job.process_story(srt, add_story(srt, scenes=scenes))
    assert res.status == "failed" and res.failure.reason == "invalid_payload"
    assert srt.video_engine.calls == 0


def test_an_unsupported_camera_is_final_before_any_download(srt, fake_ff):
    engine(srt, capabilities=vapi.LEGACY_CAPABILITIES)  # the five V2 motions only
    srt.storage.fail_get = True  # would fail with STORAGE_ERROR if anything were downloaded
    res = story_job.process_story(srt, add_story(srt, n=2, extra=[{"camera": "zoom_in"}, {"camera": "orbit_left"}]))
    assert res.status == "failed" and res.failure.reason == "unsupported_setting"
    assert srt.video_engine.calls == 0


def test_other_kinds_on_a_story_job_are_final(srt, fake_ff):
    res = story_job.process_story(srt, add_story(srt, video={"kind": "animate"}))
    assert res.status == "failed" and res.failure.reason == "invalid_payload"


def test_a_story_row_on_an_animate_job_is_final(srt, fake_ff):
    res = video_job.process_video(srt, add_story(srt, job={"type": "generate_video"}))
    assert res.status == "failed" and res.failure.reason == "invalid_payload"


def test_engines_not_loaded_is_retryable(srt, fake_ff):
    srt.video_engine = None
    res = story_job.process_story(srt, add_story(srt))
    assert res.status == "waiting" and res.failure.code == "ENGINE_UNAVAILABLE"


def test_a_voiceover_without_a_voice_engine_is_retryable(srt, fake_ff):
    srt.tts_engine = None
    res = story_job.process_story(srt, add_story(srt, video={"prompt": SCRIPT, "voice": "en_us_female"}))
    assert res.status == "waiting" and res.failure.code == "ENGINE_UNAVAILABLE"


def test_an_unknown_voice_is_final_and_no_clip_is_made(srt, fake_ff):
    res = story_job.process_story(srt, add_story(srt, video={"prompt": SCRIPT, "voice": "zira"}))
    assert res.status == "failed" and res.failure.code == "VOICE_UNAVAILABLE"
    assert srt.video_engine.calls == 0


def test_canceled_before_the_claim_is_skipped(srt, fake_ff):
    res = story_job.process_story(srt, add_story(srt, video={"status": "canceled"}))
    assert res.status == "skipped" and srt.video_engine.calls == 0


def test_a_delete_during_the_scenes_uploads_nothing(srt, fake_ff):
    eng = engine(srt)
    orig = eng.make_video

    def make(*a, **k):
        out = orig(*a, **k)
        srt.repo.videos.pop(VID, None)
        return out

    eng.make_video = make  # type: ignore[method-assign]
    with pytest.raises(LostLock):
        story_job.process_story(srt, add_story(srt))
    assert eng.calls == 1  # the touch right after the first attempt notices
    assert not [k for k in srt.storage.objects if "/vid/" in k]


# ------------------------------------------------------------------ pure rules
def test_the_deadline_grows_with_the_scenes():
    p = story_policy
    assert p.join_budget_s(36) == 120 + 36 * 15 == 660
    assert p.story_deadline_s(2, False) == 2 * p.STORY_SCENE_BUDGET_S + p.join_budget_s(2)
    assert p.story_deadline_s(36, True) == 36 * 150 + 450 + 660 == 6510
    assert p.max_story_job_s() == math.ceil(p.story_deadline_s(story.MAX_SCENES, True)) + p.STORY_POST_S


def test_attempt_caps_keep_back_a_ken_burns_budget_for_the_rest():
    p = story_policy
    assert p.attempt_cap_s(10_000, 0, 3, 600) == 600  # plenty left: the worker's per-clip deadline
    # a fallback for the 10 scenes after this one AND for this one (+ its checks), then the join
    assert p.attempt_cap_s(1000, 10, 36, 600) == 1000 - 11 * p.KB_SCENE_S - p.CHECK_S - p.join_budget_s(36)
    assert p.can_try_ai(900, 10, 36, 600) is False and p.can_try_ai(2000, 10, 36, 600) is True
    assert p.can_try_ai(10_000, 0, 3, p.MIN_AI_ATTEMPT_S - 1) is False


def test_retry_budget_and_seeds():
    p = story_policy
    assert [p.retry_budget(n) for n in (2, 8, 9, 36)] == [2, 2, 3, 9]
    assert p.scene_seed(7, 0, 0) == 7 and p.scene_seed(7, 2, 1) == 9 + p.SEED_STEP
    assert p.scene_seed(2**63 - 1, 1, 0) == 0  # folded into 0..2^63-1


def test_scene_progress_stays_inside_the_render_span_and_rises():
    values = [story_policy.scene_progress(k, 4, f) for k in range(1, 5) for f in (0.0, 0.5, 1.0)]
    assert values == sorted(values)
    assert values[0] == story_policy.RENDER_START and values[-1] == story_policy.RENDER_END
    assert story_policy.speaking_progress(1.0) < story_policy.RENDER_START
    assert story_policy.RENDER_END <= story_policy.joining_progress(0.5) < story_policy.UPLOADING
    assert story_policy.render_fraction(1, 0.5) == 0.4 and story_policy.render_fraction(2, 0.1) == 0.8
    phase2 = [story_policy.pieces_progress(k, 6) for k in range(7)] + [story_policy.final_progress(f)
                                                                         for f in (0.0, 0.5, 1.0)]
    assert phase2 == sorted(phase2) and phase2[0] == story_policy.RENDER_END
    assert phase2[-1] == story_policy.JOIN_END
    with pytest.raises(ValueError):
        story_policy.scene_progress(5, 4, 0.0)


@pytest.mark.parametrize("seconds, s", [(7.6, 8), (13.5, 14), (22.0, 22), (0.5, 2)])
def test_final_duration(seconds, s):
    assert story_policy.duration_s(seconds) == s
    assert story_policy.duration_s(10_000) == story.MAX_DURATION_S  # 180 with the long-story core


def test_engine_down_and_final_failures():
    assert story_job.engine_down(vapi.EngineUnavailable("modal_unreachable"))
    assert story_job.engine_down(vapi.VideoTimeout("remote_timeout"))
    assert story_job.engine_down(vapi.VideoTimeout(), hung=True)  # timed out at its cap: a new seed cannot fix it
    assert not story_job.engine_down(vapi.VideoTimeout()) and not story_job.engine_down(vapi.EngineFailed())
    # one crashed container is a failed attempt; two engine failures in a row are an engine that is down
    assert not story_job.engine_down(vapi.EngineUnavailable("remote_crashed"))
    assert story_job.engine_down(vapi.EngineUnavailable("remote_crashed"), in_a_row=2)
    assert not story_job.engine_down(vapi.EngineFailed(), in_a_row=5)
    f = story_job.final_failure(video_job.failure_of(vapi.VideoTimeout()))
    assert f.retryable is False and f.code == "TIMEOUT" and "retried" not in f.message
