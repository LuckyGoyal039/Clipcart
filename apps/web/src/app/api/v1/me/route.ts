import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { Me } from "@/lib/api-types";
import { generations, usageEvents } from "@/db/schema";
import { db } from "@/server/db";
import { env, isEmailAllowed } from "@/server/env";
import { authed, json } from "@/server/http";
import { MAX_ACTIVE_GENERATIONS } from "@/server/guards";

export const GET = authed(async ({ user }) => {
  const e = env();
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);

  const [[gen], [cost]] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(generations)
      .where(
        and(
          eq(generations.userId, user.id),
          gte(generations.createdAt, startOfDay),
          inArray(generations.status, ["queued", "running", "succeeded"]),
        ),
      ),
    db
      .select({ usd: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)::text` })
      .from(usageEvents)
      .where(and(eq(usageEvents.userId, user.id), gte(usageEvents.createdAt, startOfDay))),
  ]);

  const allowed = isEmailAllowed(user.email);
  // owner = first allowlist entry; invited = anyone else the allowlist lets generate.
  const tier: Me["tier"] = e.ALLOWED_EMAILS[0] === user.email.toLowerCase() ? "owner" : allowed ? "invited" : "demo";

  const body: Me = {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    tier,
    canGenerate: allowed && e.GENERATION_ENABLED,
    generationEnabled: e.GENERATION_ENABLED,
    usageToday: { images: gen?.n ?? 0, loraTrainings: 0, costUsd: Number(cost?.usd ?? 0).toFixed(4) },
    limits: {
      imagesPerDay: tier === "demo" ? 5 : 50,
      loraTrainingsPerDay: tier === "demo" ? 0 : 2,
      characters: tier === "demo" ? 1 : 5,
      queuedJobs: MAX_ACTIVE_GENERATIONS,
    },
  };
  return json(body);
});
