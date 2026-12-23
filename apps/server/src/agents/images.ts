import { randomBytes } from "node:crypto";
import { type Db, sql, type Tx, withTx } from "@open-cowork/core";
import { HttpError } from "../http/errors.js";

export const IMAGES_MAX = 4;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** A Secret holds at most 1 MiB. */
export const IMAGE_PIECE_BYTES = 1_000_000;
export const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;
export const IMAGE_ID = /^fl_[a-f0-9]{32}$/;
/** No script and no origin, if a browser ever opens an image as a page. */
export const IMAGE_CSP = "sandbox; default-src 'none'";
const UNSENT_KEPT = 12;
const SENDS_MAX = 20;
const SENDS_MS = 10 * 60_000;

type ImageType = (typeof IMAGE_TYPES)[number];

/** What the client sees of an image (its PersonalAgentImage). */
export type AgentImage = {
  id: string;
  name: string;
  mediaType: string;
  size: number;
};

const imageOf = (r: {
  id: string;
  name: string;
  media_type: string;
  size: number;
}): AgentImage => ({
  id: r.id,
  name: r.name,
  mediaType: r.media_type,
  size: r.size,
});

/** The type the first bytes say, or null for anything we don't take. */
export function imageTypeOf(bytes: Uint8Array): ImageType | null {
  const head = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(head)) return "image/gif";
  if (head.startsWith("RIFF") && head.startsWith("WEBP", 8))
    return "image/webp";
  return null;
}

/** Until the transaction ends. A send and an upload each lock several of the thread's images, so side by side they could deadlock. */
const lockImages = (trx: Tx, threadId: string) =>
  sql`select pg_advisory_xact_lock(hashtext('agent_images.save'), hashtext(${threadId}))`.execute(
    trx,
  );

/** Stores an image in one person's thread, and keeps only the thread's newest unsent ones. */
export function saveImage(
  db: Db,
  thread: { agentId: string; shareId: string | null },
  i: { name: string; mediaType: ImageType; bytes: Buffer },
): Promise<AgentImage> {
  const id = `fl_${randomBytes(16).toString("hex")}`;
  const size = i.bytes.length;
  const threadId = thread.shareId ?? thread.agentId;
  return withTx(db, async (trx) => {
    // Also, two uploads at once would each miss the other's image.
    await lockImages(trx, threadId);
    await trx
      .insertInto("app.agent_images")
      .values({
        id,
        agent_id: thread.agentId,
        share_id: thread.shareId,
        name: i.name,
        media_type: i.mediaType,
        size,
        data: i.bytes,
      })
      .execute();
    await sql`delete from app.agent_images where id in (
      select id from app.agent_images
      where coalesce(share_id, agent_id) = ${threadId} and turn_id is null
      order by created_at desc, id offset ${UNSENT_KEPT})`.execute(trx);
    return { id, name: i.name, mediaType: i.mediaType, size };
  });
}

/** The image, if it is in the thread; its turn may be sent or not. */
export async function readImage(
  db: Db,
  threadId: string,
  id: string,
): Promise<{ mediaType: string; data: Buffer } | null> {
  const row = await db.kysely
    .selectFrom("app.agent_images")
    .select(["media_type", "data"])
    .where("id", "=", id)
    .where(sql<boolean>`coalesce(share_id, agent_id) = ${threadId}`)
    .executeTakeFirst();
  return row === undefined
    ? null
    : { mediaType: row.media_type, data: row.data };
}

/**
 * 409 when the person already sent `SENDS_MAX` other messages with images in the last `SENDS_MS`, in any of their threads.
 * A message's images reach its pod as Secrets, and etcd keeps a deleted Secret until it compacts, so sends without a limit could fill it.
 */
export async function limitImageSends(
  trx: Tx,
  userId: string,
  turnId: string,
  now: number,
): Promise<void> {
  // Until the transaction ends: two sends at once would each miss the other.
  await sql`select pg_advisory_xact_lock(hashtext('agent_images.send'), hashtext(${userId}))`.execute(
    trx,
  );
  const { rows } = await sql`select 1 from app.agent_turns
    where image_count > 0 and id <> ${turnId}
      and created_at > ${new Date(now - SENDS_MS)}
      and coalesce(share_id, agent_id) in (
        select id from app.personal_agents where user_id = ${userId}
        union all select id from app.agent_shares where user_id = ${userId})
    limit ${SENDS_MAX}`.execute(trx);
  if (rows.length === SENDS_MAX)
    throw new HttpError(
      409,
      "personal_agent_chat_busy",
      "You've sent a lot of images. Wait a few minutes and send it again.",
    );
}

/** Gives a turn its images, in the order of `ids`; 400 unless every one is an unsent image of the thread. */
export async function attachImages(
  trx: Tx,
  threadId: string,
  turnId: string,
  ids: string[],
): Promise<AgentImage[]> {
  await lockImages(trx, threadId);
  const images: AgentImage[] = [];
  for (const [idx, id] of ids.entries()) {
    const row =
      idx < IMAGES_MAX
        ? await trx
            .updateTable("app.agent_images")
            .set({ turn_id: turnId, idx })
            .where("id", "=", id)
            .where(sql<boolean>`coalesce(share_id, agent_id) = ${threadId}`)
            .where("turn_id", "is", null)
            .returning(["id", "name", "media_type", "size"])
            .executeTakeFirst()
        : undefined;
    if (row === undefined)
      throw new HttpError(400, "invalid_request", "Attach the image again.");
    images.push(imageOf(row));
  }
  await trx
    .updateTable("app.agent_turns")
    .set({ image_count: images.length })
    .where("id", "=", turnId)
    .execute();
  return images;
}

/** Deletes the images of the thread's turns past its newest `turns`. */
export async function deleteOldImages(
  trx: Tx,
  threadId: string,
  turns: number,
): Promise<void> {
  await sql`delete from app.agent_images where turn_id in (
    select id from app.agent_turns
    where coalesce(share_id, agent_id) = ${threadId}
    order by created_at desc, id desc offset ${turns})`.execute(trx);
}

/** Each turn's images in their order, never their bytes; a turn with none has no entry. */
export async function imagesOfTurns(
  db: Db,
  turnIds: string[],
): Promise<Map<string, AgentImage[]>> {
  if (turnIds.length === 0) return new Map();
  const rows = await db.kysely
    .selectFrom("app.agent_images")
    .select(["turn_id", "id", "name", "media_type", "size"])
    .where("turn_id", "in", turnIds)
    .orderBy("idx")
    .execute();
  const byTurn = Map.groupBy(rows, (r) => r.turn_id as string);
  return new Map([...byTurn].map(([id, own]) => [id, own.map(imageOf)]));
}

/** One piece of the image's bytes. Throws when the image is gone, so no pod gets a cut one. */
export async function imagePiece(
  db: Db,
  id: string,
  piece: number,
): Promise<Buffer> {
  const row = await db.kysely
    .selectFrom("app.agent_images")
    .select(
      sql<Uint8Array>`substring(data from ${piece * IMAGE_PIECE_BYTES + 1}::int for ${IMAGE_PIECE_BYTES}::int)`.as(
        "bytes",
      ),
    )
    .where("id", "=", id)
    .executeTakeFirst();
  if (row === undefined) throw new Error("the image is gone");
  // PGlite gives a plain Uint8Array.
  return Buffer.from(row.bytes);
}
