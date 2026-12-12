/**
 * The profile photo is one of the person's own accepted character photos. Photo links from the bucket expire, so
 * `user.image` stores this stable same-origin path instead; the route behind it checks that the photo belongs to
 * the signed-in person and redirects to a fresh presigned link. Pure (no server imports): the browser, the profile
 * rules and the tests all use it.
 */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export const AVATAR_PATH_RE = new RegExp(`^/api/v1/photos/(${UUID})/avatar$`);

export function avatarPath(photoId: string): string {
  return `/api/v1/photos/${photoId}/avatar`;
}

/** The photo id when `image` is our avatar path, else null (a Google picture, nothing set). */
export function avatarPhotoId(image: string | null | undefined): string | null {
  return image ? (AVATAR_PATH_RE.exec(image)?.[1] ?? null) : null;
}
