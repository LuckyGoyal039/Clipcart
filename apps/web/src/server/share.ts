/**
 * Public share links (migration 0014). The owner turns a finished generation or video into a link anyone can open
 * without signing in: /s/{token}. The token is 128 random bits (base64url, 22 characters) kept on the row while it
 * is shared; stopping sharing sets it back to null, and deleting the row removes it, so the link 404s at once.
 *
 * The public page shows only the media, the prompt and the date: never the email, the user id, the character or
 * a storage key (keys hold the user id). Media goes through /s/{token}/media/{name}, a same-origin 302 to a
 * presigned URL made per request, so the HTML itself carries no key.
 */
import { randomBytes } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { generationImages, generations, videos } from "@/db/schema";
import { scriptPromptPreview } from "@/lib/script-schemas";
import { db } from "./db";
import { ApiError } from "./http";
import { getOwnedGeneration } from "./generations";
import { shareUrlOf } from "./share-url";
import { getOwnedVideo } from "./videos";

const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;

/** A string shaped like a share token (anything else 404s without a database read). */
export const isShareToken = (t: unknown): t is string => typeof t === "string" && TOKEN_RE.test(t);

/** 128 random bits, URL-safe: 22 characters. */
export const newShareToken = (): string => randomBytes(16).toString("base64url");

export type ShareResult = { shareUrl: string; sharedAt: string };

const notShareable = (what: string) =>
  new ApiError(409, "NOT_SHAREABLE", "Not ready to share", `Only a finished ${what} can be shared.`);

/** Makes (or returns the existing) share link of the user's generation. Idempotent: the token never changes while shared. */
export async function shareGeneration(userId: string, id: string): Promise<ShareResult> {
  const g = await getOwnedGeneration(userId, id);
  const [img] = await db.select({ id: generationImages.id }).from(generationImages).where(eq(generationImages.generationId, g.id)).limit(1);
  if (g.status !== "succeeded" || !img) throw notShareable("image");
  const [row] = await db
    .update(generations)
    .set({ shareToken: sql`coalesce(${generations.shareToken}, ${newShareToken()})`, sharedAt: sql`coalesce(${generations.sharedAt}, now())` })
    .where(and(eq(generations.id, g.id), eq(generations.userId, userId)))
    .returning({ token: generations.shareToken, at: generations.sharedAt });
  return { shareUrl: shareUrlOf(row.token)!, sharedAt: row.at!.toISOString() };
}

export async function unshareGeneration(userId: string, id: string): Promise<void> {
  const g = await getOwnedGeneration(userId, id);
  await db.update(generations).set({ shareToken: null, sharedAt: null }).where(and(eq(generations.id, g.id), eq(generations.userId, userId)));
}

export async function shareVideo(userId: string, id: string): Promise<ShareResult> {
  const v = await getOwnedVideo(userId, id);
  if (v.status !== "succeeded" || !v.storageKey || !v.posterKey) throw notShareable("video");
  const [row] = await db
    .update(videos)
    .set({ shareToken: sql`coalesce(${videos.shareToken}, ${newShareToken()})`, sharedAt: sql`coalesce(${videos.sharedAt}, now())` })
    .where(and(eq(videos.id, v.id), eq(videos.userId, userId)))
    .returning({ token: videos.shareToken, at: videos.sharedAt });
  return { shareUrl: shareUrlOf(row.token)!, sharedAt: row.at!.toISOString() };
}

export async function unshareVideo(userId: string, id: string): Promise<void> {
  const v = await getOwnedVideo(userId, id);
  await db.update(videos).set({ shareToken: null, sharedAt: null }).where(and(eq(videos.id, v.id), eq(videos.userId, userId)));
}

// ---------------------------------------------------------------- the public side (no login)

export type SharedImage = { position: number; width: number; height: number; storageKey: string };

/** What the public page may know about a shared item: no ids, no owner, no character. */
export type SharedItem =
  | { kind: "image"; prompt: string; createdAt: Date; images: SharedImage[] }
  | {
      kind: "video";
      prompt: string;
      createdAt: Date;
      talking: boolean;
      width: number | null;
      height: number | null;
      storageKey: string;
      posterKey: string;
    };

/** The shared item behind a token, or null (unknown, revoked, deleted or not finished). Images: the best match first. */
export async function findShared(token: string): Promise<SharedItem | null> {
  if (!isShareToken(token)) return null;
  const [g] = await db
    .select({ id: generations.id, prompt: generations.prompt, createdAt: generations.createdAt })
    .from(generations)
    .where(and(eq(generations.shareToken, token), eq(generations.status, "succeeded")));
  if (g) {
    const rows = await db
      .select({
        position: generationImages.position,
        width: generationImages.width,
        height: generationImages.height,
        storageKey: generationImages.storageKey,
        arcface: generationImages.arcfaceScore,
      })
      .from(generationImages)
      .where(eq(generationImages.generationId, g.id))
      .orderBy(asc(generationImages.position));
    if (rows.length === 0) return null;
    const best = rows.reduce((a, b) => ((b.arcface ?? -Infinity) > (a.arcface ?? -Infinity) ? b : a));
    const images = [best, ...rows.filter((r) => r !== best)].map(({ position, width, height, storageKey }) => ({ position, width, height, storageKey }));
    return { kind: "image", prompt: g.prompt, createdAt: g.createdAt, images };
  }
  const [v] = await db
    .select({
      prompt: videos.prompt,
      createdAt: videos.createdAt,
      kind: videos.kind,
      width: videos.width,
      height: videos.height,
      storageKey: videos.storageKey,
      posterKey: videos.posterKey,
    })
    .from(videos)
    .where(and(eq(videos.shareToken, token), eq(videos.status, "succeeded")));
  if (!v || !v.storageKey || !v.posterKey) return null;
  return {
    kind: "video",
    // A story script's prompt is its whole story (up to 30000 characters): the page shows its start.
    prompt: v.kind === "script" ? scriptPromptPreview(v.prompt) : v.prompt,
    createdAt: v.createdAt,
    talking: v.kind === "talking",
    width: v.width,
    height: v.height,
    storageKey: v.storageKey,
    posterKey: v.posterKey,
  };
}

/** Media names under /s/{token}/media/: `image-{position}`, `video`, `poster`. */
export function mediaKey(item: SharedItem, name: string): string | null {
  if (item.kind === "video") return name === "video" ? item.storageKey : name === "poster" ? item.posterKey : null;
  const m = /^image-([0-3])$/.exec(name);
  return m ? (item.images.find((i) => i.position === Number(m[1]))?.storageKey ?? null) : null;
}

/** The share card picture: the best image, or the video's poster. */
export const ogKey = (item: SharedItem): string => (item.kind === "video" ? item.posterKey : item.images[0].storageKey);
