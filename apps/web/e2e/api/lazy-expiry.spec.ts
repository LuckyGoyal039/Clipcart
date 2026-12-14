/**
 * Lazy expiry (server/overdue-sql.ts): the exact SQL runs inside a transaction that is ROLLED BACK, so the seeded
 * rows are never visible to a live worker. Also checks the rule's constants equal the Modal sweep's and that the
 * generation routes call it.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  EXPIRE_OVERDUE_SQL,
  OVERDUE_PRECHECK_SQL,
  QUEUE_TIMEOUT_CODE,
  QUEUE_TIMEOUT_MESSAGE,
  QUEUE_TIMEOUT_MIN,
  QUEUE_TIMEOUT_REASON,
  expireParams,
} from "../../src/server/overdue-sql";
import { expireOverdueForUser } from "../../src/server/housekeeping";
import { withSql } from "../extra/ui-support";
import { RUN_ID } from "../support/run-id";

const ROOT = path.resolve(__dirname, "../../../..");
class Rollback extends Error {}

test("overdue SQL fails only this user's waiting generate jobs older than 30 min, then rolls back", async () => {
  const outcome: Record<string, unknown> = {};
  await withSql(async (sql) => {
    try {
      await sql.begin(async (tx) => {
        const uid = `e2e-lazy-${randomUUID().slice(0, 8)}`;
        const other = `e2e-lazy-o-${randomUUID().slice(0, 8)}`;
        for (const u of [uid, other]) {
          await tx`insert into "user" (id, name, email) values (${u}, 'lazy', ${`e2e-lazy-${RUN_ID}-${u}@test.clipcart.local`})`;
        }
        const char = async (u: string) =>
          (await tx<{ id: string }[]>`insert into characters (user_id, name, consent_version, consent_accepted_at)
             values (${u}, 'lazy', 'v1', now()) returning id`)[0].id;
        const c = await char(uid);
        const oc = await char(other);
        const gen = async (u: string, ch: string) =>
          (await tx<{ id: string }[]>`insert into generations (user_id, character_id, base_model, face_method, prompt, seed, settings, status, created_at)
             values (${u}, ${ch}, 'sdxl', 'instantid', 'lazy', 1, ${tx.json({})}, 'queued', now() - interval '2 hours') returning id`)[0].id;
        const job = async (g: string, minsAgo: number, type = "generate") =>
          (await tx<{ id: string }[]>`insert into jobs (type, status, payload, run_after)
             values (${type}, 'waiting', ${tx.json({ generationId: g })}, now() - make_interval(mins => ${minsAgo})) returning id`)[0].id;
        const gOld = await gen(uid, c);
        const gFresh = await gen(uid, c);
        const gNoJob = await gen(uid, c);
        const gOther = await gen(other, oc);
        const jOld = await job(gOld, 31);
        const jFresh = await job(gFresh, 29);
        const jOther = await job(gOther, 90);

        const [pre] = await tx.unsafe(OVERDUE_PRECHECK_SQL, [uid]);
        outcome.pre = pre.due;
        const rows = await tx.unsafe(EXPIRE_OVERDUE_SQL, expireParams(uid));
        outcome.failed = rows.map((r) => r.id);
        outcome.gOld = gOld;
        const st = async (table: "jobs" | "generations", id: string) =>
          (await tx<{ status: string }[]>`select status from ${tx(table)} where id = ${id}`)[0].status;
        outcome.jobs = { old: await st("jobs", jOld), fresh: await st("jobs", jFresh), other: await st("jobs", jOther) };
        outcome.gens = { old: await st("generations", gOld), fresh: await st("generations", gFresh), noJob: await st("generations", gNoJob), other: await st("generations", gOther) };
        const [j] = await tx<{ last_error: string; result: unknown }[]>`select last_error, result from jobs where id = ${jOld}`;
        const [g] = await tx<{ error_code: string; error_message: string }[]>`select error_code, error_message from generations where id = ${gOld}`;
        outcome.job = j;
        outcome.gen = g;
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  });
  expect(outcome.pre).toBe(true);
  expect(outcome.failed).toEqual([outcome.gOld]);
  expect(outcome.jobs).toEqual({ old: "failed", fresh: "waiting", other: "waiting" });
  expect(outcome.gens).toEqual({ old: "failed", fresh: "queued", noJob: "queued", other: "queued" });
  expect(outcome.job).toEqual({
    last_error: `TIMEOUT/queue_timeout: ${QUEUE_TIMEOUT_MESSAGE}`,
    result: { error: { code: "TIMEOUT", reason: "queue_timeout" } },
  });
  expect(outcome.gen).toEqual({ error_code: "TIMEOUT", error_message: QUEUE_TIMEOUT_MESSAGE });
});

test("expireOverdueForUser runs its real client calls without an error", async () => {
  // Catches wiring bugs (e.g. a client without .unsafe) that the SQL-only test above cannot see. A random user
  // has no rows, so nothing is written.
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => void warnings.push(a.map(String).join(" "));
  try {
    expect(await expireOverdueForUser(`e2e-lazy-nobody-${randomUUID()}`)).toBe(0);
  } finally {
    console.warn = orig;
  }
  expect(warnings.filter((w) => w.includes("overdue_expiry_failed"))).toEqual([]);
});

test("the rule's code, reason, message and 30 minutes are the Modal sweep's", () => {
  const py = fs.readFileSync(path.join(ROOT, "ai_worker/worker/src/clipcart_worker/cloud/queue_sql.py"), "utf8");
  const consts = fs.readFileSync(path.join(ROOT, "ai_worker/worker/src/clipcart_worker/cloud/constants.py"), "utf8");
  expect(py).toContain(`QUEUE_TIMEOUT_CODE = "${QUEUE_TIMEOUT_CODE}"`);
  expect(py).toContain(`QUEUE_TIMEOUT_REASON = "${QUEUE_TIMEOUT_REASON}"`);
  expect(py).toContain(`QUEUE_TIMEOUT_MESSAGE = "${QUEUE_TIMEOUT_MESSAGE}"`);
  expect(consts).toMatch(new RegExp(`QUEUE_TIMEOUT_MIN: Final\\[int\\] = ${QUEUE_TIMEOUT_MIN}\\b`));
  expect(py).toContain("run_after < now() - make_interval(mins => %(mins)s)");
  expect(EXPIRE_OVERDUE_SQL).toContain(`run_after < now() - make_interval(mins => ${QUEUE_TIMEOUT_MIN})`);
});

test("the generation routes run lazy expiry (list, detail, create)", () => {
  const web = path.join(ROOT, "apps/web/src/app/api/v1/generations");
  const list = fs.readFileSync(path.join(web, "route.ts"), "utf8");
  const one = fs.readFileSync(path.join(web, "[generationId]/route.ts"), "utf8");
  expect(list.match(/expireOverdueForUser\(/g)?.length).toBe(2); // GET and POST
  expect(one).toContain("expireOverdueForUser(");
  // POST runs it before the queue-limit check, so overdue rows free their slots
  expect(list.indexOf("expireOverdueForUser(user.id, requestId);\n\n  // Server-drawn")).toBeLessThan(list.indexOf("activeLoad(tx"));
});
