import { and, eq, gte, sql } from "drizzle-orm";
import type { Me } from "@/lib/api-types";
import { usageEvents } from "@/db/schema";
import { getCapacity } from "@/server/capacity";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { authed, json } from "@/server/http";
import { DAILY_IMAGE_LIMIT_PER_USER, MAX_ACTIVE_GENERATIONS, MAX_CHARACTERS_PER_USER, imagesUsedToday } from "@/server/guards";
import { LORA_CONFIG } from "@/lib/lora";
import { trainingsToday } from "@/server/loras";

export const GET = authed(async ({ user }) => {
  const e = env();
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);

  const [images, [cost], loraTrainings, capacity] = await Promise.all([
    // Same helper as the create route's daily cap: sum(numImages), not a count of generations.
    imagesUsedToday(db, user.id),
    db
      .select({ usd: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)::text` })
      .from(usageEvents)
      .where(and(eq(usageEvents.userId, user.id), gte(usageEvents.createdAt, startOfDay))),
    // Same count as the training POST's daily limit (jobs, so it survives character deletion).
    trainingsToday(db, user.id),
    getCapacity(),
  ]);

  const body: Me = {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    generationEnabled: e.GENERATION_ENABLED,
    usageToday: { images, loraTrainings, costUsd: Number(cost?.usd ?? 0).toFixed(4) },
    limits: {
      // One limit for every signed-in user; there are no tiers.
      imagesPerDay: DAILY_IMAGE_LIMIT_PER_USER,
      loraTrainingsPerDay: LORA_CONFIG.trainingsPerDay,
      characters: MAX_CHARACTERS_PER_USER,
      queuedJobs: MAX_ACTIVE_GENERATIONS,
    },
    capacity,
    features: { loraTraining: e.LORA_ENABLED },
  };
  return json(body);
});
