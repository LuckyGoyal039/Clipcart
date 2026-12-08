"""Publish a run: committed sample thumbnails + the public summary, then go live.

  --stage    refuse smoke, dirty, unfinished runs and runs with fewer than 3 public subjects; pick
             samples deterministically (per category: the first public-images subject, the first
             seed, every method, plus that subject's reference thumb); copy them to
             apps/web/public/bench/<slug>/ under a size budget (<= 48 files, each <= 40 KB, total
             <= 1.5 MB) so page views are served by the CDN and cost no Neon egress; write the
             summary (published = false).
  --go-live  check that the first thumb is served (HTTP 200), then set published = true.
Only public-images subjects can appear as pictures; public-numbers subjects only in numbers;
local subjects nowhere.
"""

from __future__ import annotations

import json
import re
import shutil
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, Final

from clipcart_bench.config import RunConfig
from clipcart_bench.ledger import Ledger, read_state, write_json_atomic
from clipcart_bench.prompts import CATEGORIES
from clipcart_bench.subjects import MIN_PUBLIC_SUBJECTS, allows_images, allows_rows
from clipcart_bench.summary import BenchmarkRun

MAX_FILES: Final[int] = 48
MAX_FILE_BYTES: Final[int] = 40_000
MAX_TOTAL_BYTES: Final[int] = 1_500_000
WEB_PUBLIC: Final[str] = "apps/web/public/bench"
_SLUG: Final[re.Pattern[str]] = re.compile(r"^[a-z0-9][a-z0-9-]{2,62}$")


class PublishError(Exception):
    pass


def ref_thumb_name(code: str) -> str:
    return f"ref-{code}.webp"


def check_publishable(state: Mapping[str, Any], conf: RunConfig, meta: Mapping[str, Any]) -> None:
    if conf.mode == "smoke":
        raise PublishError("smoke runs are never published")
    if conf.git_dirty:
        raise PublishError("the run was made from a dirty git tree")
    if state.get("status") != "done":
        raise PublishError(f"the run is {state.get('status')}, not done")
    public = [c for c in conf.subject_codes if allows_rows(meta["subjects"][c]["scope"])
              and not meta["subjects"][c].get("devOnly")]
    if len(public) < MIN_PUBLIC_SUBJECTS:
        raise PublishError(f"only {len(public)} public subjects (need {MIN_PUBLIC_SUBJECTS}); the page keeps "
                           "'No published run yet'")


def pick_samples(records: Mapping[str, Mapping[str, Any]], conf: RunConfig, meta: Mapping[str, Any]
                 ) -> list[dict[str, Any]]:
    img_subjects = sorted(c for c in conf.subject_codes
                          if allows_images(meta["subjects"][c]["scope"]) and not meta["subjects"][c].get("devOnly"))
    seed = conf.seeds[0]
    by_key = {(r["subject"], r["promptId"], r["faceMethod"], int(r["seed"])): r for r in records.values()}
    out: list[dict[str, Any]] = []
    cats = {r["promptId"]: r["category"] for r in records.values()}
    for cat in CATEGORIES:
        prompts = [p for p in conf.prompt_ids if cats.get(p) == cat]
        if not prompts or not img_subjects:
            continue
        subj, pid = img_subjects[0], prompts[0]
        out.append({"faceMethod": "reference", "subjectCode": subj, "promptId": pid, "category": cat, "seed": seed,
                    "file": ref_thumb_name(subj), "arcface": None, "pass": None})
        for m in conf.methods:
            r = by_key.get((subj, pid, m, seed))
            if r is None or r["status"] != "succeeded" or not r.get("thumb"):
                continue
            out.append({"faceMethod": m, "subjectCode": subj, "promptId": pid, "category": cat, "seed": seed,
                        "file": Path(r["thumb"]).name, "arcface": r.get("arcface"), "pass": bool(r.get("identityPass"))})
    return out


def stage(run_dir: Path, repo: Path, *, slug: str | None = None, scopes_now: Mapping[str, str] | None = None
          ) -> dict[str, Any]:
    """Copy sample thumbs into the web app and return the summary with its samples filled in."""
    from clipcart_bench.cli import write_summaries
    from clipcart_bench.sync import apply_current_scopes, run_uuid

    run_dir = Path(run_dir)
    apply_current_scopes(run_dir, scopes_now)
    state = read_state(run_dir)
    if state is None:
        raise PublishError(f"no run in {run_dir}")
    conf = RunConfig.model_validate(state["config"])
    meta = json.loads((run_dir / "meta.json").read_text(encoding="utf-8"))
    slug = slug or conf.name
    if not _SLUG.match(slug):
        raise PublishError("bad slug")
    try:
        check_publishable(state, conf, meta)
    except PublishError:
        # A refused stage leaves nothing staged: an earlier stage's thumbs (perhaps of a person whose
        # consent is now withdrawn) are removed from the web app folder.
        shutil.rmtree(Path(repo) / WEB_PUBLIC / slug, ignore_errors=True)
        raise
    samples = pick_samples(Ledger(run_dir).load(), conf, meta)
    files: dict[str, Path] = {}
    for s in samples:
        src = run_dir / "thumbs" / s["file"]
        if not src.is_file():
            raise PublishError(f"missing thumb {s['file']}")
        files[s["file"]] = src
    sizes = {k: v.stat().st_size for k, v in files.items()}
    if len(files) > MAX_FILES:
        raise PublishError(f"{len(files)} sample files (max {MAX_FILES})")
    big = [k for k, v in sizes.items() if v > MAX_FILE_BYTES]
    if big:
        raise PublishError(f"thumbs over {MAX_FILE_BYTES} bytes: {big[:3]}")
    if sum(sizes.values()) > MAX_TOTAL_BYTES:
        raise PublishError(f"samples total {sum(sizes.values())} bytes (max {MAX_TOTAL_BYTES})")
    dest = Path(repo) / WEB_PUBLIC / slug
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    for name, src in files.items():
        shutil.copyfile(src, dest / name)
    rid = run_uuid(conf.name, state["configSha256"])
    summary = write_summaries(run_dir, run_id=rid)["public"]
    summary["samples"] = [
        {"faceMethod": s["faceMethod"], "subjectCode": s["subjectCode"], "promptId": s["promptId"],
         "category": s["category"], "seed": s["seed"], "thumbUrl": f"/bench/{slug}/{s['file']}",
         "arcface": s["arcface"], "pass": s["pass"]}
        for s in samples
    ]
    # What is written is exactly what the contract model accepts (and dumps back the same).
    summary = BenchmarkRun.model_validate(summary).model_dump(by_alias=True, mode="json")
    write_json_atomic(run_dir / "summary.json", summary)
    return {"runId": rid, "slug": slug, "files": len(files), "bytes": sum(sizes.values()), "dir": str(dest),
            "summary": summary}


STAGE_SQL: Final[str] = "UPDATE eval_runs SET summary = %s::jsonb, published = false WHERE id = %s::uuid AND status = 'done'"
LIVE_SQL: Final[str] = ("UPDATE eval_runs SET published = true, published_at = now() WHERE id = %s::uuid AND summary IS NOT NULL "
                        "AND status = 'done' AND mode <> 'smoke' AND NOT git_dirty")


def go_live(conn: Any, run_id: str, first_thumb_url: str, fetch_status: Callable[[str], int]) -> None:
    code = fetch_status(first_thumb_url)
    if code != 200:
        raise PublishError(f"{first_thumb_url} returned {code}: commit and deploy the thumbs first")
    with conn.transaction():
        cur = conn.cursor()
        cur.execute(LIVE_SQL, (run_id,))
        if (cur.rowcount or 0) != 1:
            raise PublishError("run not found, not done, smoke, dirty or without a summary")


def publish_from_env(run_dir: Path, *, do_stage: bool, base_url: str, repo: Path
                     ) -> dict[str, Any]:  # pragma: no cover - network
    import urllib.request

    from clipcart_bench.cli import scopes_today
    from clipcart_bench.sync import connect_from_env, sync_run

    conn, storage = connect_from_env()
    try:
        if do_stage:
            now = scopes_today()
            sync_run(conn, storage, run_dir, scopes_now=now)
            res = stage(run_dir, repo, scopes_now=now)
            with conn.transaction():
                conn.cursor().execute(STAGE_SQL, (json.dumps(res["summary"], sort_keys=True), res["runId"]))
            return {k: v for k, v in res.items() if k != "summary"} | {"next": "commit + deploy, then --go-live"}
        summary = json.loads((Path(run_dir) / "summary.json").read_text(encoding="utf-8"))
        first = next((s["thumbUrl"] for s in summary.get("samples", [])), None)
        if first is None:
            raise PublishError("run `publish --stage` first")

        def status(url: str) -> int:
            req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "clipcart-bench"})
            try:
                with urllib.request.urlopen(req, timeout=20) as r:  # noqa: S310 - our own site
                    return int(r.status)
            except Exception:  # noqa: BLE001
                return 0

        go_live(conn, summary["id"], base_url.rstrip("/") + first, status)
        return {"runId": summary["id"], "published": True}
    finally:
        conn.close()
