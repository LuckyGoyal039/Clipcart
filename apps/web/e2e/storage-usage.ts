/**
 * Read-only report of what fills the DEV bucket, for when uploads fail with S3 QuotaExceeded:
 *   pnpm --filter web exec tsx e2e/storage-usage.ts
 * 1. Visible objects (ListObjectsV2), split by owner (e2e test user, other user, no user row, not under u/)
 *    and by kind (photos, gen, vid).
 * 2. Hidden usage that ListObjectsV2 does not show: incomplete multipart uploads (ListMultipartUploads +
 *    ListParts), old versions and delete markers (ListObjectVersions), the versioning and lifecycle
 *    settings, and the other buckets these keys can see. A call the store does not implement is
 *    reported as "unsupported" and the report goes on.
 * Deletes, aborts and writes nothing. Prints counts, sizes, dates and key shapes (`u/<id>/…`) only:
 * never credentials, URLs, full keys or full user ids.
 */
import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  ListPartsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import postgres from "postgres";
import { loadEnvFile } from "../src/server/load-env";
import { TEST_EMAIL_DOMAIN } from "./support/cleanup";
import { classifyError, errorText, keyShape, shortId } from "./support/storage-shape";

type Bucket = { objects: number; bytes: number; newest: number; oldest: number };
const empty = (): Bucket => ({ objects: 0, bytes: 0, newest: 0, oldest: 0 });
const add = (m: Map<string, Bucket>, k: string, size: number, at: number) => {
  const b = m.get(k) ?? empty();
  b.objects += 1;
  b.bytes += size;
  b.newest = Math.max(b.newest, at);
  b.oldest = b.oldest && at ? Math.min(b.oldest, at) : b.oldest || at;
  m.set(k, b);
};
const mb = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;
const day = (t: number) => (t ? new Date(t).toISOString().slice(0, 10) : "-");
const minute = (t: number) => (t ? `${new Date(t).toISOString().slice(0, 16)}Z` : "-");
const sum = (m: Map<string, Bucket>) =>
  [...m.values()].reduce((s, b) => ({ objects: s.objects + b.objects, bytes: s.bytes + b.bytes }), { objects: 0, bytes: 0 });
const print = (title: string, m: Map<string, Bucket>, limit = 50, unit = "objects") => {
  console.log(`\n${title}`);
  if (m.size === 0) console.log("  (none)");
  for (const [k, b] of [...m].sort((a, z) => z[1].bytes - a[1].bytes || z[1].objects - a[1].objects).slice(0, limit))
    console.log(
      `  ${k.padEnd(34)} ${String(b.objects).padStart(7)} ${unit} ${mb(b.bytes).padStart(11)}  oldest ${day(b.oldest)}  newest ${day(b.newest)}`,
    );
  if (m.size > limit) console.log(`  … and ${m.size - limit} more`);
};

/** One line per S3 call: what it returned. Collected and printed together at the end. */
const calls: string[] = [];
const note = (call: string, outcome: string) => calls.push(`  ${call.padEnd(34)} ${outcome}`);
const failed = (call: string, err: unknown) => {
  const kind = classifyError(err);
  note(call, `${kind === "unsupported" ? "UNSUPPORTED" : kind === "none" ? "supported, none configured" : "ERROR"} (${errorText(err)})`);
  return kind;
};

const MAX_PAGES = 200; // 1000 entries a page: 200k entries is far more than this bucket should hold
const MAX_UPLOADS_WITH_PARTS = 200;

async function main() {
  loadEnvFile();
  const e = process.env;
  const bucket = e.S3_BUCKET!;
  const s3 = new S3Client({
    endpoint: e.S3_ENDPOINT,
    region: e.S3_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: e.S3_ACCESS_KEY_ID!, secretAccessKey: e.S3_SECRET_ACCESS_KEY! },
  });

  // ---- 1. Visible objects ----
  const byUser = new Map<string, Bucket>();
  const byKind = new Map<string, Bucket>();
  const other = new Map<string, Bucket>();
  try {
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
      pages++;
      for (const o of page.Contents ?? []) {
        if (!o.Key) continue;
        const size = o.Size ?? 0;
        const at = o.LastModified?.getTime() ?? 0;
        const m = o.Key.match(/^u\/([^/]+)\/(?:c\/[^/]+\/)?([^/]+)\//);
        if (m) {
          add(byUser, m[1], size, at);
          add(byKind, m[2], size, at);
        } else {
          add(other, keyShape(o.Key, 2), size, at);
        }
      }
      token = page.IsTruncated && pages < MAX_PAGES ? page.NextContinuationToken : undefined;
    } while (token);
    note("ListObjectsV2", `supported (${pages} page${pages === 1 ? "" : "s"})`);
  } catch (err) {
    failed("ListObjectsV2", err);
  }

  const owner = new Map<string, string>();
  try {
    const sql = postgres(e.DATABASE_URL!, { prepare: false, max: 1 });
    const ids = [...byUser.keys()];
    const rows = ids.length
      ? await sql<{ id: string; e2e: boolean }[]>`select id, email like ${"e2e-%@" + TEST_EMAIL_DOMAIN} as e2e from "user" where id in ${sql(ids)}`
      : [];
    await sql.end();
    for (const r of rows) owner.set(r.id, r.e2e ? "e2e user" : "other user");
  } catch (err) {
    // Name only: a driver error can quote the connection string.
    console.log(`(owner lookup in the database failed: ${(err as { name?: string })?.name ?? "error"}; owners shown as unknown)`);
  }

  const byOwner = new Map<string, Bucket>();
  for (const [id, b] of byUser) {
    const o = owner.size ? (owner.get(id) ?? "no user row (orphan)") : "unknown owner";
    const cur = byOwner.get(o) ?? empty();
    byOwner.set(o, {
      objects: cur.objects + b.objects,
      bytes: cur.bytes + b.bytes,
      newest: Math.max(cur.newest, b.newest),
      oldest: cur.oldest ? Math.min(cur.oldest, b.oldest) : b.oldest,
    });
  }
  for (const [k, b] of other) byOwner.set(`not under u/ (${k})`, b);

  const visible = sum(byOwner);
  console.log(`== VISIBLE OBJECTS (ListObjectsV2) ==`);
  console.log(`bucket total: ${visible.objects} objects, ${mb(visible.bytes)} in ${byUser.size} user prefixes`);
  print("by owner", byOwner);
  print("by kind (u/<id>/c/<id>/<kind>/ or u/<id>/<kind>/)", byKind);
  const top = new Map([...byUser].map(([id, b]) => [`u/${shortId(id)}/ [${owner.get(id) ?? "orphan/unknown"}]`, b]));
  print("largest user prefixes (ids shortened)", top, 15);

  // ---- 2a. Versioning and lifecycle settings ----
  console.log(`\n== BUCKET SETTINGS ==`);
  try {
    const v = await s3.send(new GetBucketVersioningCommand({ Bucket: bucket }));
    const status = v.Status ?? "never enabled";
    console.log(`versioning: ${status}${v.MFADelete ? `, MFA delete ${v.MFADelete}` : ""}`);
    note("GetBucketVersioning", `supported (status: ${status})`);
  } catch (err) {
    const kind = failed("GetBucketVersioning", err);
    console.log(`versioning: ${kind === "unsupported" ? "unsupported by the store" : `unknown (${errorText(err)})`}`);
  }
  try {
    const l = await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }));
    const rules = l.Rules ?? [];
    console.log(`lifecycle: ${rules.length} rule(s)`);
    for (const r of rules) {
      const prefix = r.Filter?.Prefix ?? r.Prefix;
      const scope = prefix ? `prefix ${keyShape(`${prefix}x`, 2)}` : r.Filter && !("Prefix" in r.Filter) ? "tag/size filter" : "whole bucket";
      const bits = [
        r.Status,
        scope,
        r.Expiration?.Days != null ? `expire after ${r.Expiration.Days}d` : "",
        r.NoncurrentVersionExpiration?.NoncurrentDays != null ? `old versions after ${r.NoncurrentVersionExpiration.NoncurrentDays}d` : "",
        r.AbortIncompleteMultipartUpload?.DaysAfterInitiation != null
          ? `abort unfinished uploads after ${r.AbortIncompleteMultipartUpload.DaysAfterInitiation}d`
          : "",
      ].filter(Boolean);
      console.log(`  rule: ${bits.join(", ")}`);
    }
    note("GetBucketLifecycleConfiguration", `supported (${rules.length} rule(s))`);
  } catch (err) {
    const kind = failed("GetBucketLifecycleConfiguration", err);
    console.log(`lifecycle: ${kind === "none" ? "no rules" : kind === "unsupported" ? "unsupported by the store" : `unknown (${errorText(err)})`}`);
  }

  // ---- 2b. Incomplete multipart uploads ----
  console.log(`\n== INCOMPLETE MULTIPART UPLOADS (ListMultipartUploads) ==`);
  const uploads: { key: string; id: string; at: number }[] = [];
  try {
    let keyMarker: string | undefined;
    let idMarker: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await s3.send(
        new ListMultipartUploadsCommand({ Bucket: bucket, KeyMarker: keyMarker, UploadIdMarker: idMarker }),
      );
      pages++;
      for (const u of page.Uploads ?? [])
        if (u.Key && u.UploadId) uploads.push({ key: u.Key, id: u.UploadId, at: u.Initiated?.getTime() ?? 0 });
      if (!page.IsTruncated || pages >= MAX_PAGES) break;
      keyMarker = page.NextKeyMarker;
      idMarker = page.NextUploadIdMarker;
      if (!keyMarker && !idMarker) break;
    }
    note("ListMultipartUploads", `supported (${uploads.length} upload(s), ${pages} page(s))`);
  } catch (err) {
    const kind = failed("ListMultipartUploads", err);
    console.log(kind === "unsupported" ? "unsupported by the store" : `failed (${errorText(err)})`);
  }

  if (uploads.length) {
    const ats = uploads.map((u) => u.at).filter(Boolean);
    console.log(`count: ${uploads.length}`);
    console.log(`initiated: oldest ${minute(ats.length ? Math.min(...ats) : 0)}, newest ${minute(ats.length ? Math.max(...ats) : 0)}`);
    const byShape = new Map<string, Bucket>();
    const byDay = new Map<string, Bucket>();
    let partsTotal = 0;
    let partsBytes = 0;
    let checked = 0;
    let partErrors = 0;
    let partsUnsupported = false;
    const sizeOf = new Map<string, number>();
    for (const u of uploads.slice(0, MAX_UPLOADS_WITH_PARTS)) {
      let n = 0;
      let bytes = 0;
      try {
        let marker: string | undefined;
        let pages = 0;
        for (;;) {
          const p = await s3.send(new ListPartsCommand({ Bucket: bucket, Key: u.key, UploadId: u.id, PartNumberMarker: marker }));
          pages++;
          for (const part of p.Parts ?? []) {
            n += 1;
            bytes += part.Size ?? 0;
          }
          if (!p.IsTruncated || pages >= 20 || !p.NextPartNumberMarker) break;
          marker = p.NextPartNumberMarker;
        }
        checked++;
      } catch (err) {
        partErrors++;
        if (partErrors === 1) {
          const kind = failed("ListParts", err);
          if (kind === "unsupported") partsUnsupported = true;
        }
        if (partsUnsupported) break;
      }
      partsTotal += n;
      partsBytes += bytes;
      sizeOf.set(u.id, bytes);
    }
    if (!partErrors) note("ListParts", `supported (${checked} upload(s) checked)`);
    else if (!partsUnsupported) note("ListParts", `${checked} ok, ${partErrors} failed`);
    for (const u of uploads) {
      add(byShape, keyShape(u.key), sizeOf.get(u.id) ?? 0, u.at);
      add(byDay, day(u.at), sizeOf.get(u.id) ?? 0, u.at);
    }
    console.log(
      `parts (first ${Math.min(uploads.length, MAX_UPLOADS_WITH_PARTS)} uploads, ${checked} listed): ${partsTotal} parts, ${mb(partsBytes)}` +
        (uploads.length > MAX_UPLOADS_WITH_PARTS ? ` (${uploads.length - MAX_UPLOADS_WITH_PARTS} more uploads not sized)` : ""),
    );
    print("unfinished uploads by key shape (bytes = parts listed)", byShape, 30, "uploads");
    print("unfinished uploads by day initiated", byDay, 40, "uploads");
  } else {
    console.log("count: 0");
  }

  // ---- 2c. Versions and delete markers ----
  console.log(`\n== VERSIONS (ListObjectVersions) ==`);
  try {
    const current = empty();
    const noncurrent = new Map<string, Bucket>();
    const markers = new Map<string, Bucket>();
    let keyMarker: string | undefined;
    let idMarker: string | undefined;
    let pages = 0;
    let nullIds = 0;
    for (;;) {
      const page = await s3.send(
        new ListObjectVersionsCommand({ Bucket: bucket, KeyMarker: keyMarker, VersionIdMarker: idMarker }),
      );
      pages++;
      for (const v of page.Versions ?? []) {
        if (!v.VersionId || v.VersionId === "null") nullIds++;
        if (v.IsLatest === false) add(noncurrent, keyShape(v.Key ?? ""), v.Size ?? 0, v.LastModified?.getTime() ?? 0);
        else {
          current.objects++;
          current.bytes += v.Size ?? 0;
        }
      }
      for (const d of page.DeleteMarkers ?? []) add(markers, keyShape(d.Key ?? ""), 0, d.LastModified?.getTime() ?? 0);
      if (!page.IsTruncated || pages >= MAX_PAGES) break;
      keyMarker = page.NextKeyMarker;
      idMarker = page.NextVersionIdMarker;
      if (!keyMarker && !idMarker) break;
    }
    const nc = sum(noncurrent);
    const dm = sum(markers);
    console.log(`current versions: ${current.objects}, ${mb(current.bytes)} (${nullIds} with version id "null" = written while versioning was off)`);
    console.log(`non-current versions: ${nc.objects}, ${mb(nc.bytes)}`);
    console.log(`delete markers: ${dm.objects}`);
    if (nc.objects) print("non-current versions by key shape", noncurrent, 30, "versions");
    if (dm.objects) print("delete markers by key shape", markers, 30, "markers");
    note("ListObjectVersions", `supported (${pages} page(s))`);
  } catch (err) {
    const kind = failed("ListObjectVersions", err);
    console.log(kind === "unsupported" ? "unsupported by the store" : `failed (${errorText(err)})`);
  }

  // ---- 2d. Other buckets these keys can see (the quota is per account, not per bucket) ----
  console.log(`\n== OTHER BUCKETS (ListBuckets) ==`);
  try {
    const list = await s3.send(new ListBucketsCommand({}));
    const names = (list.Buckets ?? []).map((b) => ({ name: b.Name ?? "", at: b.CreationDate?.getTime() ?? 0 }));
    console.log(`buckets visible to these keys: ${names.length}`);
    note("ListBuckets", `supported (${names.length} bucket(s))`);
    for (const b of names) {
      const safe = /^[a-z0-9.-]{3,63}$/.test(b.name) ? b.name : "<unnamed>";
      if (b.name === bucket) {
        console.log(`  ${safe.padEnd(34)} created ${day(b.at)} (this report's bucket)`);
        continue;
      }
      try {
        let token: string | undefined;
        let n = 0;
        let bytes = 0;
        let pages = 0;
        do {
          const page = await s3.send(new ListObjectsV2Command({ Bucket: b.name, ContinuationToken: token }));
          pages++;
          for (const o of page.Contents ?? []) {
            n++;
            bytes += o.Size ?? 0;
          }
          token = page.IsTruncated && pages < MAX_PAGES ? page.NextContinuationToken : undefined;
        } while (token);
        console.log(`  ${safe.padEnd(34)} created ${day(b.at)}  ${n} objects ${mb(bytes)}`);
      } catch (err) {
        console.log(`  ${safe.padEnd(34)} created ${day(b.at)}  not listable (${errorText(err)})`);
      }
    }
  } catch (err) {
    const kind = failed("ListBuckets", err);
    console.log(kind === "unsupported" ? "unsupported by the store" : `failed (${errorText(err)})`);
  }

  console.log(`\n== S3 CALLS ==`);
  for (const c of calls) console.log(c);
}

main().catch((err: unknown) => {
  // Name and S3 code only: a driver error can quote the connection string.
  console.error("storage usage failed:", errorText(err));
  process.exit(1);
});
