import { notFound, route } from "@/server/http";
import { findShared, ogKey } from "@/server/share";
import { getObjectStream } from "@/server/storage";

/**
 * The share card picture (og:image / twitter:image) of a shared item: the best image, or the video's poster. The
 * bytes are streamed from the bucket, because link previews are cached far longer than a presigned URL lives.
 * No login; 404 once the item is no longer shared.
 */
export const GET = route(async ({ params }) => {
  const item = await findShared(params.token ?? "");
  const obj = item ? await getObjectStream(ogKey(item)) : null;
  if (!obj) throw notFound("Shared item");
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.contentType?.startsWith("image/") ? obj.contentType : "image/webp",
      ...(obj.size ? { "Content-Length": String(obj.size) } : {}),
      "Cache-Control": "no-store",
    },
  });
});
