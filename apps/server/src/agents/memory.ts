import type { Db } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import type { Actor } from "../automations/service.js";
import { HttpError } from "../http/errors.js";
import type { AgentDeps } from "./service.js";
import type { AgentAccess } from "./shares.js";
import { iso, type Person } from "./view.js";

/** The client's caps (AM2), in JS string length. */
export const MEMORY_MAX = 20_000;
export const MEMORY_NOTE_MAX = 2_000;

/** One appended note is one line, so `fitMemory` never cuts it in half. */
export const oneLine = (note: string) => note.replace(/\s*\n\s*/g, " ");

export type MemoryRow = {
  agent_id: string;
  notes: string;
  version: number;
  updated_by: string | null;
  updated_at: Date;
};

export type MemorySource = "edit" | "note" | "request" | "duplicate";

type MemoryDeps = Pick<AgentDeps, "db" | "now" | "log">;

const CONFLICT = "personal_agent_memory_conflict";

export function readMemory(
  db: Db,
  agentId: string,
): Promise<MemoryRow | undefined> {
  return db.kysely
    .selectFrom("app.agent_memory")
    .selectAll()
    .where("agent_id", "=", agentId)
    .executeTakeFirst();
}

/** AM3: writes only at `expectedVersion` (0 when there is no row), else 409. */
export async function writeMemory(
  deps: MemoryDeps,
  agentId: string,
  input: {
    notes: string;
    expectedVersion: number;
    updatedBy: string | null;
    source: MemorySource;
  },
  actor: Actor,
): Promise<MemoryRow> {
  const { notes, expectedVersion, updatedBy } = input;
  const updated_at = new Date(deps.now());
  return auditedWrite(
    deps,
    {
      actorSub: actor.userId,
      actorKind: "user",
      ip: actor.ip,
      action: "personal_agent.memory_write",
      targetType: "personal_agent",
      targetId: agentId,
      // AM10: never the notes.
      after: {
        source: input.source,
        version: expectedVersion + 1,
        chars: notes.length,
      },
    },
    async (trx) => {
      const row =
        expectedVersion === 0
          ? await trx
              .insertInto("app.agent_memory")
              .values({
                agent_id: agentId,
                notes,
                version: 1,
                updated_by: updatedBy,
                updated_at,
              })
              .onConflict((oc) => oc.column("agent_id").doNothing())
              .returningAll()
              .executeTakeFirst()
          : await trx
              .updateTable("app.agent_memory")
              .set((eb) => ({
                notes,
                version: eb("version", "+", 1),
                updated_by: updatedBy,
                updated_at,
              }))
              .where("agent_id", "=", agentId)
              .where("version", "=", expectedVersion)
              .returningAll()
              .executeTakeFirst();
      if (row === undefined)
        throw new HttpError(
          409,
          CONFLICT,
          "Someone else changed the memory. Reload it and try again.",
        );
      return row;
    },
  );
}

/** Adds `note` on its own line through the version check; three tries when another write lands first. */
export async function appendNote(
  deps: MemoryDeps,
  agentId: string,
  note: string,
  by: { updatedBy: string | null; source: MemorySource },
  actor: Actor,
): Promise<MemoryRow> {
  for (let attempt = 1; ; attempt++) {
    const row = await readMemory(deps.db, agentId);
    const stored = row?.notes ?? "";
    const notes = stored === "" ? note : `${stored}\n${note}`;
    if (notes.length > MEMORY_MAX)
      throw new HttpError(
        409,
        "personal_agent_memory_full",
        "This agent's memory is full. Edit the memory to make room.",
      );
    try {
      return await writeMemory(
        deps,
        agentId,
        { notes, expectedVersion: row?.version ?? 0, ...by },
        actor,
      );
    } catch (e) {
      if (attempt >= 3 || !(e instanceof HttpError) || e.code !== CONFLICT)
        throw e;
    }
  }
}

/** The client's PersonalAgentMemory (AM4); `updatedBy` is null when the agent wrote the notes. */
export function memoryOf(
  row: MemoryRow | undefined,
  a: AgentAccess,
  updatedBy: Person | null,
) {
  return {
    notes: row?.notes ?? "",
    version: row?.version ?? 0,
    updatedAt: row === undefined ? null : iso(row.updated_at),
    updatedBy,
    canEdit: a.role !== "collaborator" && a.agent.archived_at === null,
    routines: [],
  };
}
