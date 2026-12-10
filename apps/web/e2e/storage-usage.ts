/**
 * Read-only report of what fills the DEV bucket, for when uploads fail with S3 QuotaExceeded:
 *   pnpm --filter web exec tsx e2e/storage-usage.ts
 * Lists every object, then splits the bytes by owner (e2e test user, other user, no user row at all,
 * not under u/) and by kind (photos, gen, vid). Deletes nothing. Prints user ids and sizes, never
 * emails, keys of other users' files beyond their prefix, or any credential.
 */
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";
import { loadEnvFile } from "../src/server/load-env";
import { TEST_EMAIL_DOMAIN } from "./support/cleanup";

type Bucket = { objects: number; bytes: number; newest: number };
const add = (m: Map<string, Bucket>, k: string, size: number, at: number) => {
  const b = m.get(k) ?? { objects: 0, bytes: 0, newest: 0 };
  b.objects += 1;
  b.bytes += size;
  b.newest = Math.max(b.newest, at);
  m.set(k, b);
};
const mb = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;
const day = (t: number) => (t ? new Date(t).toISOString().slice(0, 10) : "-");

async function main() {
  loadEnvFile();
  const e = process.env;
  const s3 = new S3Client({
    endpoint: e.S3_ENDPOINT,
    region: e.S3_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: e.S3_ACCESS_KEY_ID!, secretAccessKey: e.S3_SECRET_ACCESS_KEY! },
  });

  const byUser = new Map<string, Bucket>();
  const byKind = new Map<string, Bucket>();
  const other = new Map<string, Bucket>();
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: e.S3_BUCKET, ContinuationToken: token }));
    for (const o of page.Contents ?? []) {
      if (!o.Key) continue;
      const size = o.Size ?? 0;
      const at = o.LastModified?.getTime() ?? 0;
      const m = o.Key.match(/^u\/([^/]+)\/(?:c\/[^/]+\/)?([^/]+)\//);
      if (m) {
        add(byUser, m[1], size, at);
        add(byKind, m[2], size, at);
      } else {
        add(other, o.Key.split("/")[0] + "/", size, at);
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);

  const sql = postgres(e.DATABASE_URL!, { prepare: false, max: 1 });
  const ids = [...byUser.keys()];
  const rows = ids.length
    ? await sql<{ id: string; e2e: boolean }[]>`select id, email like ${"e2e-%@" + TEST_EMAIL_DOMAIN} as e2e from "user" where id in ${sql(ids)}`
    : [];
  await sql.end();
  const owner = new Map(rows.map((r) => [r.id, r.e2e ? "e2e user" : "other user"]));

  const byOwner = new Map<string, Bucket>();
  for (const [id, b] of byUser) {
    const o = owner.get(id) ?? "no user row (orphan)";
    const cur = byOwner.get(o) ?? { objects: 0, bytes: 0, newest: 0 };
    byOwner.set(o, { objects: cur.objects + b.objects, bytes: cur.bytes + b.bytes, newest: Math.max(cur.newest, b.newest) });
  }
  for (const [k, b] of other) byOwner.set(`not under u/ (${k})`, b);

  const total = [...byOwner.values()].reduce((s, b) => ({ objects: s.objects + b.objects, bytes: s.bytes + b.bytes }), { objects: 0, bytes: 0 });
  const print = (title: string, m: Map<string, Bucket>, limit = 50) => {
    console.log(`\n${title}`);
    for (const [k, b] of [...m].sort((a, z) => z[1].bytes - a[1].bytes).slice(0, limit))
      console.log(`  ${k.padEnd(34)} ${String(b.objects).padStart(7)} objects ${mb(b.bytes).padStart(11)}  newest ${day(b.newest)}`);
  };
  console.log(`bucket total: ${total.objects} objects, ${mb(total.bytes)} in ${byUser.size} user prefixes`);
  print("by owner", byOwner);
  print("by kind (u/<user>/c/<char>/<kind>/ or u/<user>/<kind>/)", byKind);
  const top = new Map([...byUser].map(([id, b]) => [`${id} [${owner.get(id) ?? "orphan"}]`, b]));
  print("largest user prefixes", top, 15);
}

main().catch((err: unknown) => {
  // Name and S3 code only: a driver error can quote the connection string.
  const x = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  console.error("storage usage failed:", x?.name ?? "error", x?.Code ?? "", x?.$metadata?.httpStatusCode ?? "");
  process.exit(1);
});
