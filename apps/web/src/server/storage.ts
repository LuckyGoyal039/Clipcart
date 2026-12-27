/**
 * Neon Object Storage (S3-compatible, path-style). Private bucket; the browser only ever sees
 * presigned URLs. Key layout (design §3):
 *   u/{userId}/c/{characterId}/photos/{photoId}.{ext}
 *   u/{userId}/c/{characterId}/gen/{generationId}/{position}.webp (+ {position}-thumb.webp)
 *   u/{userId}/gen/{generationId}/{position}.webp (+ {position}-thumb.webp)   a generation with no character
 *   u/{userId}/c/{characterId}/vid/{videoId}/video.mp4 (+ poster.webp, poster-thumb.webp)
 *   u/{userId}/vid/{videoId}/video.mp4 (+ poster, thumb, parts/*)   a video with no character (a story script)
 *   u/{userId}/fm/{compareId}/{a|b}.{ext}   the Face match game's two photos, deleted once scored (the sweeper
 *                                           deletes any older than 1 h)
 */
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "./env";

const g = globalThis as unknown as { __clipcartS3?: S3Client; __clipcartUrlCache?: Map<string, { url: string; exp: number }> };

function s3(): S3Client {
  if (g.__clipcartS3) return g.__clipcartS3;
  const e = env();
  g.__clipcartS3 = new S3Client({
    endpoint: e.S3_ENDPOINT,
    region: e.S3_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: e.S3_ACCESS_KEY_ID, secretAccessKey: e.S3_SECRET_ACCESS_KEY },
    // Presigned browser PUTs must not carry SDK checksum headers the browser won't send.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return g.__clipcartS3;
}

const bucket = () => env().S3_BUCKET;

export const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export const keys = {
  userPrefix: (userId: string) => `u/${userId}/`,
  characterPrefix: (userId: string, characterId: string) => `u/${userId}/c/${characterId}/`,
  photo: (userId: string, characterId: string, photoId: string, contentType: string) =>
    `u/${userId}/c/${characterId}/photos/${photoId}.${EXT_BY_TYPE[contentType] ?? "bin"}`,
  /** Written by the worker (ai_worker/local_gpu clipcart_local/policy.py image_key, thumb_key). */
  generationPrefix: (userId: string, characterId: string | null, generationId: string) =>
    characterId ? `u/${userId}/c/${characterId}/gen/${generationId}/` : `u/${userId}/gen/${generationId}/`,
  /** Written by the worker (ai_worker/local_gpu clipcart_local/policy.py video_key, poster_key, poster_thumb_key). */
  videoPrefix: (userId: string, characterId: string | null, videoId: string) =>
    characterId ? `u/${userId}/c/${characterId}/vid/${videoId}/` : `u/${userId}/vid/${videoId}/`,
  /** The Face match game's photos (ai_worker/local_gpu clipcart_local/face_compare.py KEY_PATTERN checks them again). */
  faceMatch: (userId: string, compareId: string, side: "a" | "b", contentType: string) =>
    `u/${userId}/fm/${compareId}/${side}.${EXT_BY_TYPE[contentType]}`,
};

export const DOWNLOAD_URL_TTL_S = 300;

export const UPLOAD_URL_TTL_S = 600;
export const VIEW_URL_TTL_S = 3600;

/**
 * Presigned PUT valid 10 min for exactly one key. Content-Type is signed, and so is Content-Length when
 * `sizeBytes` is given, so the store refuses (403) a body of another type or size: nobody can park a large or
 * non-image object in the bucket, before or after /photos/complete checks it.
 */
export async function presignPut(key: string, contentType: string, sizeBytes?: number): Promise<string> {
  const signed = new Set(["content-type", ...(sizeBytes === undefined ? [] : ["content-length"])]);
  return getSignedUrl(
    s3(),
    new PutObjectCommand({ Bucket: bucket(), Key: key, ContentType: contentType, ContentLength: sizeBytes }),
    { expiresIn: UPLOAD_URL_TTL_S, signableHeaders: signed },
  );
}

/**
 * Presigned GET valid 1 h. The same URL is reused for ~50 min so the browser cache keeps
 * working across polls (saves egress, design §8).
 */
export async function presignGet(key: string): Promise<string> {
  const cache = (g.__clipcartUrlCache ??= new Map());
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.exp > now) return hit.url;
  const url = await getSignedUrl(s3(), new GetObjectCommand({ Bucket: bucket(), Key: key }), {
    expiresIn: VIEW_URL_TTL_S,
  });
  cache.set(key, { url, exp: now + 50 * 60 * 1000 });
  if (cache.size > 5000) cache.clear();
  return url;
}

/**
 * Presigned GET that makes the browser save the file (Content-Disposition: attachment), valid 5 min and
 * never cached. The download route redirects to it, so the browser downloads even though the bucket is on
 * another origin (the `download` attribute is ignored across origins).
 */
export async function presignDownload(key: string, filename: string, contentType = "video/mp4"): Promise<string> {
  const safe = filename.replace(/[^A-Za-z0-9._-]/g, "_");
  return getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: bucket(),
      Key: key,
      ResponseContentDisposition: `attachment; filename="${safe}"`,
      ResponseContentType: contentType,
    }),
    { expiresIn: DOWNLOAD_URL_TTL_S },
  );
}

export async function headObject(key: string): Promise<{ size: number; contentType?: string } | null> {
  try {
    const r = await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return { size: r.ContentLength ?? 0, contentType: r.ContentType };
  } catch (e) {
    const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404 || (e as Error).name === "NotFound" || (e as Error).name === "NoSuchKey") return null;
    throw e;
  }
}

/** The object's bytes as a web stream (for a same-origin proxy such as a share card image); null when it is gone. */
export async function getObjectStream(key: string): Promise<{ body: ReadableStream; contentType?: string; size?: number } | null> {
  try {
    const r = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    if (!r.Body) return null;
    return { body: r.Body.transformToWebStream(), contentType: r.ContentType, size: r.ContentLength };
  } catch (e) {
    const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404 || (e as Error).name === "NoSuchKey" || (e as Error).name === "NotFound") return null;
    throw e;
  }
}

export async function deleteObject(key: string): Promise<void> {
  await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

/** Deletes every object under a prefix. Returns how many were deleted. */
export async function deletePrefix(prefix: string): Promise<number> {
  let count = 0;
  let token: string | undefined;
  do {
    const page = await s3().send(
      new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: token }),
    );
    const objs = (page.Contents ?? []).filter((o) => o.Key).map((o) => ({ Key: o.Key! }));
    if (objs.length) {
      try {
        await s3().send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: objs, Quiet: true } }));
      } catch {
        // Some S3-compatible stores lack multi-delete; fall back to one by one.
        for (const o of objs) await deleteObject(o.Key);
      }
      count += objs.length;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return count;
}

/** How many objects are under a prefix (stops counting at `max`). */
export async function countPrefix(prefix: string, max = 10_000): Promise<number> {
  let count = 0;
  let token: string | undefined;
  do {
    const page = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: token }));
    count += (page.Contents ?? []).length;
    token = page.IsTruncated && count < max ? page.NextContinuationToken : undefined;
  } while (token);
  return count;
}

/** Every key under a prefix (at most `max`). */
export async function listKeys(prefix: string, max = 1000): Promise<string[]> {
  const out: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: token }));
    for (const o of page.Contents ?? []) if (o.Key) out.push(o.Key);
    token = page.IsTruncated && out.length < max ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

/** Server-side copy inside the bucket (no bytes pass through the app). */
export async function copyObject(from: string, to: string): Promise<void> {
  const source = `${bucket()}/${from.split("/").map(encodeURIComponent).join("/")}`;
  await s3().send(new CopyObjectCommand({ Bucket: bucket(), Key: to, CopySource: source }));
}
