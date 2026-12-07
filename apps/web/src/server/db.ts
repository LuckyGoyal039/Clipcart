import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";
import { env } from "./env";

function create() {
  // Neon pooled URL (PgBouncer transaction mode): no prepared statements.
  const client = postgres(env().DATABASE_URL, { prepare: false, max: 5 });
  return drizzle(client, { schema });
}

type Db = ReturnType<typeof create>;
const g = globalThis as unknown as { __clipcartDb?: Db };

export const db: Db = g.__clipcartDb ?? (g.__clipcartDb = create());
