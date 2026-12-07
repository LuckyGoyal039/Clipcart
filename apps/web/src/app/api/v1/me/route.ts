import { and, eq, gte, sql } from "drizzle-orm";
import type { Me } from "@/lib/api-types";
import { usageEvents } from "@/db/schema";
import { db } from "@/server/db";
import { env, isEmailAllowed } from "@/server/env";
import { authed, json } from "@/server/http";
import { DAILY_IMAGE_LIMIT, MAX_ACTIVE_GENERATIONS, imagesUsedToday, userTier } from "@/server/guards";

export const GET = authed(async ({ user }) => {
  const e = env();
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);

  const [images, [cost]] = await Promise.all([
    // Same helper as the create route's daily cap: sum(numImages), not a count of generations.
    imagesUsedToday(db, user.id),
    db
      .select({ usd: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)::text` })
      .from(usageEvents)
      .where(and(eq(usageEvents.userId, user.id), gte(usageEvents.createdAt, startOfDay))),
  ]);

  const allowed = isEmailAllowed(user.email);
  const tier = userTier(user.email);

  const body: Me = {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    tier,
    canGenerate: allowed && e.GENERATION_ENABLED,
    generationEnabled: e.GENERATION_ENABLED,
    usageToday: { images, loraTrainings: 0, costUsd: Number(cost?.usd ?? 0).toFixed(4) },
    limits: {
      imagesPerDay: DAILY_IMAGE_LIMIT[tier],
      loraTrainingsPerDay: tier === "demo" ? 0 : 2,
      characters: tier === "demo" ? 1 : 5,
      queuedJobs: MAX_ACTIVE_GENERATIONS,
    },
  };
  return json(body);
});
