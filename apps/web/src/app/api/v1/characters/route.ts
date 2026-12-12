import { and, eq, sql } from "drizzle-orm";
import { newestFirst, olderThan } from "@/server/pagination";
import { characters } from "@/db/schema";
import { serializeCharacters } from "@/server/characters";
import { db } from "@/server/db";
import { MAX_CHARACTERS_PER_USER, MAX_GUEST_CHARACTERS } from "@/server/guards";
import { GUEST_DETAIL, signUpRequired } from "@/server/guests";
import { ApiError, authed, decodeCursor, encodeCursor, json, parseQuery, readJson } from "@/server/http";
import { createCharacterSchema, listQuerySchema } from "@/lib/schemas";

export const GET = authed(async ({ req, user }) => {
  const q = parseQuery(req, listQuerySchema);
  const cur = decodeCursor(q.cursor);
  const rows = await db
    .select()
    .from(characters)
    .where(
      and(
        eq(characters.userId, user.id),
        olderThan(characters.createdAt, characters.id, cur),
      ),
    )
    .orderBy(...newestFirst(characters.createdAt, characters.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return json({
    data: await serializeCharacters(page),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
  });
});

/** Create a character. At most MAX_CHARACTERS_PER_USER per user (429 CHARACTER_LIMIT), checked under a per-user lock. */
export const POST = authed(async ({ req, user }) => {
  const body = await readJson(req, createCharacterSchema);
  const row = await db.transaction(async (tx) => {
    // One create per user at a time, so parallel requests cannot pass the cap together.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"chars:" + user.id}))`);
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(characters)
      .where(eq(characters.userId, user.id));
    // A guest gets the one hidden "One photo" character (server/guests.ts).
    if (user.isAnonymous && n >= MAX_GUEST_CHARACTERS) throw signUpRequired(GUEST_DETAIL.characters);
    if (n >= MAX_CHARACTERS_PER_USER) {
      throw new ApiError(
        429,
        "CHARACTER_LIMIT",
        "Character limit reached",
        `You can have ${MAX_CHARACTERS_PER_USER} characters. Delete one to add another.`,
      );
    }
    const [inserted] = await tx
      .insert(characters)
      .values({
        userId: user.id,
        name: body.name,
        consentVersion: body.consent.version,
        consentAcceptedAt: new Date(),
      })
      .onConflictDoNothing({ target: [characters.userId, characters.name] })
      .returning();
    return inserted;
  });
  if (!row) {
    throw new ApiError(409, "CHARACTER_NAME_TAKEN", "Name already used", `You already have a character called "${body.name}".`);
  }
  const [out] = await serializeCharacters([row]);
  return json(out, 201, { Location: `/api/v1/characters/${row.id}` });
}, { guests: true });
