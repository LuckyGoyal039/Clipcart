import { notFound, route } from "@/server/http";
import { findShared, mediaKey } from "@/server/share";
import { presignGet } from "@/server/storage";

/**
 * A shared item's file (`image-{position}`, `video`, `poster`), no login: a 302 to a presigned URL made now. The
 * page links here instead of to the bucket, so its HTML holds no storage key (keys contain the owner's id), and a
 * link that stopped being shared 404s at once. Never cached: the token is checked on every request.
 */
export const GET = route(async ({ params }) => {
  const item = await findShared(params.token ?? "");
  const key = item ? mediaKey(item, params.name ?? "") : null;
  if (!key) throw notFound("Shared file");
  return new Response(null, { status: 302, headers: { Location: await presignGet(key), "Cache-Control": "no-store" } });
});
