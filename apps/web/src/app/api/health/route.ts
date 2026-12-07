import { sql } from "drizzle-orm";
import { db } from "@/server/db";
import { ApiError, json, route } from "@/server/http";

export const GET = route(async () => {
  try {
    await db.execute(sql`select 1`);
  } catch {
    throw new ApiError(503, "DEPENDENCY_DOWN", "Service unavailable", "Database is not reachable.");
  }
  return json({ status: "ok", db: "ok", version: process.env.npm_package_version ?? "dev" });
});
