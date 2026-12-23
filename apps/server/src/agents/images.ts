import { randomBytes } from "node:crypto";
import { type Db, sql, withTx } from "@open-cowork/core";

export const IMAGES_MAX = 4;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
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

type ImageType = (typeof IMAGE_TYPES)[number];

/** What the client sees of an image (its PersonalAgentImage). */
export type AgentImage = {
  id: string;
  name: string;
  mediaType: string;
  size: number;
};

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
    // Two uploads at once would each miss the other's image, or deadlock on the rows both delete.
    await sql`select pg_advisory_xact_lock(hashtext('agent_images.save'), hashtext(${threadId}))`.execute(
      trx,
    );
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
    // The outer `turn_id is null` is read again after a wait on a send, so an image it took stays.
    await sql`delete from app.agent_images where turn_id is null and id in (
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
