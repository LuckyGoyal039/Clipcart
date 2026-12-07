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

/** The real client, created on first use (so `next build` never needs DATABASE_URL). */
export function getDb(): Db {
  return (g.__clipcartDb ??= create());
}

/** Lazy stand-in for the client: existing `db.select()...` call sites work unchanged. */
export const db: Db = new Proxy({} as Db, {
  get(_target, prop) {
    const real = getDb() as unknown as Record<PropertyKey, unknown>;
    const value = Reflect.get(real, prop, real);
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(real) : value;
  },
  has(_target, prop) {
    return prop in (getDb() as object);
  },
});
