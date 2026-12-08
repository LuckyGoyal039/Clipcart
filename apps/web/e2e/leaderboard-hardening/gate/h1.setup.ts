import { test as setup } from "@playwright/test";
import { clone, db, deleteOwn, goodHostileSummary, hasState, insertRun, oddCis, PREFIX, saveState, state, type Any, type H1State } from "./h1-seed";
import fixture from "../../../src/lib/leaderboard/fixture-run.json";

setup("seed tester-1 hostile bench runs", async () => {
  // Leftovers of an interrupted run of THIS tester (exact ids from our own state file).
  if (hasState()) await deleteOwn(Object.values(state().ids));
  const ts = Date.now();
  const n = (k: string) => `${PREFIX}${ts}-${k}`;
  const sql = db();
  const ids: Record<string, string> = {};
  const names: Record<string, string> = {};
  const refusedInserts: Record<string, string> = {};
  const add = async (k: string, o: Parameters<typeof insertRun>[2], name = n(k)) => {
    names[k] = name;
    ids[k] = await insertRun(sql, name, o);
  };
  try {
    const pub = (summary: unknown, finishedAt = "2025-01-01T00:00:00Z") => ({ published: true, summary, finishedAt });

    // 1. Publishable, but full of things the gate must drop or escape.
    await add("good", pub(goodHostileSummary(n("good")), "2025-01-02T00:00:00Z"));

    // 2. Two subjects: every interval must go.
    {
      const s: Any = clone(fixture);
      s.subjectCount = 2;
      s.config.subjectCodes = ["S01", "S02"];
      s.ciWarning = "few_subjects";
      s.leaderboard.forEach(oddCis);
      s.byCategory.forEach((c: Any) => c.leaderboard.forEach(oddCis));
      s.pools.forEach((p: Any) => {
        p.subjectCount = 2;
        p.leaderboard.forEach(oddCis);
      });
      s.pairedDiff.forEach((d: Any) => (d.ci95 = [0.4321, 0.8765]));
      s.samples = s.samples.filter((x: Any) => ["S01", "S02"].includes(x.subjectCode));
      await add("twosubj", pub(s, "2025-01-03T00:00:00Z"));
    }

    // 3. Six subjects overall, but a consented pool of only 2 with intervals.
    {
      const s: Any = clone(fixture);
      s.subjectCount = 6;
      s.ciWarning = "few_subjects";
      s.subjectMode = "F2";
      s.config.subjectCodes = ["S01", "S02", "S03", "S04", "S105", "S106"];
      const consented = clone(s.pools[0]);
      consented.pool = "consented";
      consented.subjectCount = 2;
      consented.leaderboard.forEach(oddCis);
      s.pools[0].subjectCount = 4;
      s.pools.push(consented);
      await add("poolsmall", pub(s, "2025-01-04T00:00:00Z"));
    }

    // 4. A pool that is not public (local consent scope).
    {
      const s: Any = clone(fixture);
      const local = clone(s.pools[0]);
      local.pool = "local-LBH1POOL";
      local.subjectCount = 4;
      s.pools.push(local);
      await add("poollocal", pub(s, "2025-01-05T00:00:00Z"));
    }

    // 6. Huge but finite numbers, negatives.
    {
      const s: Any = clone(fixture);
      const r = s.leaderboard[0];
      r.identityPassRate = -0.5;
      r.arcfaceMean = 1e308;
      r.arcfaceMeanCi95 = [-1e308, 1e308];
      r.clipMean = 1e308;
      r.clipMeanCi95 = [-1e308, 1e308];
      r.secondsPerImage = 1e308;
      r.costPerImageUsd = "1e308";
      s.leaderboard[1].identityPassRate = 1e308;
      s.leaderboard[1].identityPassRateCi95 = [-1e308, 1e308];
      s.pairedDiff.forEach((d: Any) => {
        d.value = 1e308;
        d.ci95 = [-1e308, 1e308];
      });
      s.byCategory.forEach((c: Any) =>
        c.leaderboard.forEach((x: Any) => {
          x.identityPassRate = 1e308;
          x.identityPassRateCi95 = [-1e308, 1e308];
          x.arcfaceMean = -1e308;
          x.clipMean = 1e308;
          x.clipMeanCi95 = [-1e308, 1e308];
        }),
      );
      s.ceiling = -1e308;
      s.threshold.arcface = 1e308;
      s.threshold.floorFar = { instantid: 1e308, prompt_only: -1e308 };
      await add("bignum", pub(s, "2025-01-07T00:00:00Z"));
    }

    // 6b. Money that is not a decimal string (openapi Money ^\d+\.\d+$).
    {
      const s: Any = clone(fixture);
      s.totalCostUsd = "-1";
      s.leaderboard[0].costPerImageUsd = "abc";
      await add("money", pub(s, "2025-01-07T12:00:00Z"));
    }

    // 7. A number beyond double range (JSON.parse -> Infinity): the run must be refused, not crash.
    {
      const s: Any = clone(fixture);
      s.ceiling = 123456789;
      const text = JSON.stringify(s).replace('"ceiling":123456789', '"ceiling":1e400');
      await add("infinity", { published: true, rawSummary: text, finishedAt: "2025-01-08T00:00:00Z" });
    }

    // 8. Very long strings.
    {
      const s: Any = clone(fixture);
      const long = (c: string, k: number) => c.repeat(k);
      s.gpuType = "G" + long("x", 3000);
      s.costBasis = "local_gpu (" + long("Y", 2000) + ")";
      s.subjectSet = "subjects-" + long("z", 2000);
      s.promptSetVersion = "v" + long("9", 1500);
      s.headline = long("H", 20000);
      s.gitCommit = "a".repeat(64);
      s.flags = [long("F", 5000)];
      s.samples = s.samples.map((x: Any) => ({ ...x, promptId: x.promptId + "-" + long("p", 400) }));
      // A sample with an unknown long category is dropped; a byCategory entry with one would refuse the run.
      s.samples.push({ ...s.samples[1], category: "cat" + long("c", 400) });
      await add("longstr", pub(s, "2025-01-09T00:00:00Z"), n("longstr-" + "N".repeat(600)));
    }

    // 9. Spoofed id and name inside the summary (another run's id).
    {
      const s: Any = clone(fixture);
      s.id = "00000000-0000-4000-8000-00000000beef";
      s.name = "spoofed-name-LBH1";
      await add("spoof", pub(s, "2025-01-10T00:00:00Z"));
    }

    // 10. Published without finished_at (allowed by the CHECK): sorted by published_at, but the summary claims a newer date.
    {
      const s: Any = clone(fixture);
      s.finishedAt = "2031-01-01T00:00:00Z";
      await add("nofinish", { published: true, summary: s, noFinish: true, publishedAt: "2024-01-01T00:00:00Z" });
    }

    // ---- runs that must never be public
    const marker = (m: string) => {
      const s: Any = clone(fixture);
      s.headline = m;
      s.gpuType = m;
      s.leaderboard[0].faceMethod = "secret_" + m.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20);
      return s;
    };
    // Future dates: if the gate failed, these would be "the newest run" on /leaderboard.
    await add("unpub", { published: false, summary: marker("LBH1-UNPUB"), finishedAt: "2030-01-01T00:00:00Z" });
    await add("smoke", { mode: "smoke", published: false, summary: { ...marker("LBH1-SMOKE"), mode: "smoke" }, finishedAt: "2030-01-01T00:00:00Z" });
    await add("dirty", { dirty: true, published: false, summary: marker("LBH1-DIRTY"), finishedAt: "2030-01-01T00:00:00Z" });
    await add("running", { status: "running", published: false, summary: marker("LBH1-RUNNING"), finishedAt: "2030-01-01T00:00:00Z" });
    await add("localvar", { published: true, summary: { ...marker("LBH1-LOCALVAR"), variant: "local" }, finishedAt: "2030-01-01T00:00:00Z" });
    {
      const s: Any = marker("LBH1-NOVARIANT");
      delete s.variant;
      await add("novariant", pub(s, "2024-06-01T00:00:00Z"));
    }
    await add("modemismatch", pub({ ...marker("LBH1-MODEMISMATCH"), mode: "full" }, "2024-06-02T00:00:00Z"));
    {
      const s: Any = marker("LBH1-HTMLMETHOD");
      s.leaderboard[0].faceMethod = "<img src=x onerror=alert(1)>";
      await add("htmlmethod", pub(s, "2024-06-03T00:00:00Z"));
    }

    // ---- rows the publish CHECK constraint must refuse outright (recorded, never kept)
    const tryInsert = async (k: string, o: Parameters<typeof insertRun>[2]) => {
      try {
        const id = await insertRun(sql, n(k), o);
        ids[k] = id; // inserted although it should not have been: still ours, still deleted at the end
        refusedInserts[k] = "inserted";
      } catch (e) {
        refusedInserts[k] = String((e as { code?: string }).code ?? (e as Error).message);
      }
    };
    await tryInsert("pubsmoke", { mode: "smoke", published: true, summary: marker("LBH1-SMOKE") });
    await tryInsert("pubdirty", { dirty: true, published: true, summary: marker("LBH1-DIRTY") });
    await tryInsert("pubrunning", { status: "running", published: true, summary: marker("LBH1-RUNNING") });
    await tryInsert("pubnosummary", { published: true, summary: null });
    await tryInsert("nanjson", { published: false, rawSummary: '{"ceiling": NaN}' });

    const st: H1State = { ts, ids, names, refusedInserts };
    saveState(st);
  } catch (e) {
    await deleteOwn(Object.values(ids));
    throw e;
  } finally {
    await sql.end();
  }
});
