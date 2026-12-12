import { authed, json, noContent, uuidParam } from "@/server/http";
import { shareGeneration, unshareGeneration } from "@/server/share";

/** Make (or read back) the public link of a finished generation. Idempotent: the same link while it stays shared. */
export const POST = authed(async ({ user, params }) => {
  return json(await shareGeneration(user.id, uuidParam(params.generationId, "Generation")));
});

/** Stop sharing: the link 404s from now on. Idempotent (204 when it was not shared). */
export const DELETE = authed(async ({ user, params }) => {
  await unshareGeneration(user.id, uuidParam(params.generationId, "Generation"));
  return noContent();
});
