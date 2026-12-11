/**
 * Pure helpers for the read-only storage usage report (e2e/storage-usage.ts). They turn object keys into
 * a prefix shape with every id hidden, shorten user ids, and sort an S3 error into "unsupported" (the
 * store does not implement the call), "none" (implemented, nothing configured) or "error". No S3 client
 * here, so they can be unit tested without credentials.
 */

/** Hides ids: `u/abc123/c/def456/photos/x.webp` -> `u/<id>/c/<id>/photos/…`. Keeps at most `depth` folders. */
export function keyShape(key: string, depth = 5): string {
  const parts = key.split("/");
  const folders = parts.slice(0, -1);
  const out: string[] = [];
  for (let i = 0; i < folders.length && out.length < depth; i++) {
    const seg = folders[i];
    const prev = folders[i - 1];
    const idSlot = prev === "u" || prev === "c" || prev === "gen" || prev === "vid";
    const looksLikeId = /^[0-9a-f-]{16,}$/i.test(seg) || /^[A-Za-z0-9_-]{20,}$/.test(seg) || /\d{6,}/.test(seg);
    out.push(idSlot || looksLikeId ? "<id>" : seg.slice(0, 24));
  }
  if (out.length === 0) return "(top level)";
  return `${out.join("/")}/…`;
}

/** First 4 characters of a user id, never the whole id. */
export const shortId = (id: string) => (id.length <= 4 ? "<id>" : `${id.slice(0, 4)}…`);

type S3ErrorLike = { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };

/** Name, S3 code and HTTP status only: an SDK error message can quote a URL or header. */
export function errorText(err: unknown): string {
  const x = (err ?? {}) as S3ErrorLike;
  const code = x.Code && x.Code !== x.name ? ` ${x.Code}` : "";
  const status = x.$metadata?.httpStatusCode ? ` HTTP ${x.$metadata.httpStatusCode}` : "";
  const name = typeof x.name === "string" && /^[A-Za-z][A-Za-z0-9.]{0,63}$/.test(x.name) ? x.name : "error";
  return `${name}${code}${status}`;
}

const UNSUPPORTED = new Set(["NotImplemented", "NotSupported", "MethodNotAllowed", "XNotImplemented", "UnsupportedOperation"]);
const NONE = new Set(["NoSuchLifecycleConfiguration", "NoSuchBucketPolicy", "ServerSideEncryptionConfigurationNotFoundError"]);

export type CallOutcome = "unsupported" | "none" | "error";

/** Sorts a failed S3 call: not implemented by the store, implemented but not configured, or a real error. */
export function classifyError(err: unknown): CallOutcome {
  const x = (err ?? {}) as S3ErrorLike;
  const code = x.Code ?? x.name ?? "";
  if (NONE.has(code)) return "none";
  const status = x.$metadata?.httpStatusCode;
  if (UNSUPPORTED.has(code) || status === 501 || status === 405) return "unsupported";
  return "error";
}
