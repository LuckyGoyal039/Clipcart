/**
 * Keyset cursor for the public run list: the exact sort timestamp (microseconds, as Postgres keeps
 * it) and the run id. Strict on purpose: anything that is not exactly what encode() writes is
 * refused here, so a forged cursor is a 422 and never reaches the database.
 */
export type BenchCursor = { t: string; id: string };

/** "2026-12-08T23:41:07.123456Z": what the list query writes with to_char(..., 'US'). */
const TS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSortTimestamp(t: unknown): t is string {
  if (typeof t !== "string") return false;
  const m = TS.exec(t);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (y < 1970 || y > 9999 || h > 23 || mi > 59 || s > 59) return false;
  // Real calendar day (no 2026-02-31).
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

export function encodeBenchCursor(t: string, id: string): string {
  return Buffer.from(JSON.stringify({ t, id })).toString("base64url");
}

/** undefined / "" → null (first page); a valid cursor → its parts; anything else → "invalid". */
export function decodeBenchCursor(raw: string | undefined | null): BenchCursor | null | "invalid" {
  if (!raw) return null;
  if (raw.length > 200 || !/^[A-Za-z0-9_-]+$/.test(raw)) return "invalid";
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return "invalid";
    const { t, id } = v as Record<string, unknown>;
    if (Object.keys(v).length !== 2 || !isSortTimestamp(t) || typeof id !== "string" || !UUID.test(id)) return "invalid";
    return { t, id: id.toLowerCase() };
  } catch {
    return "invalid";
  }
}

/** The served `finishedAt`: the sort timestamp to the millisecond (same order, ISO 8601). */
export const servedTime = (t: string) => `${t.slice(0, 23)}Z`;
