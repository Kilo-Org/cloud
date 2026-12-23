import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { FactoryDatabase, FactoryTransaction } from './database';
import { factoryJournal } from './schema';

export type FactoryJournalActor = { kind: 'user'; userId: string } | { kind: 'factory' };

export class FactoryJournalCursorError extends Error {
  constructor() {
    super('Factory journal cursor is invalid');
  }
}

const journalCursorSchema = z.uuid();
const journalLimitSchema = z.number().int().min(1).max(100);

type FactoryJournalRow = typeof factoryJournal.$inferSelect;

function serializeJournalEntry(row: FactoryJournalRow) {
  const base = {
    id: row.id,
    timestamp: row.timestamp,
    action: row.action,
    target: row.target,
    outcome: row.outcome,
    planId: row.planId,
    ...(row.configurationId !== null ? { configurationId: row.configurationId } : {}),
    ...(row.revisionId !== null ? { revisionId: row.revisionId } : {}),
    ...(row.taskId !== null ? { taskId: row.taskId } : {}),
    ...(row.taskRevisionId !== null ? { taskRevisionId: row.taskRevisionId } : {}),
    ...(row.documentId !== null ? { documentId: row.documentId } : {}),
    ...(row.documentRevisionId !== null ? { documentRevisionId: row.documentRevisionId } : {}),
    ...(row.version !== null ? { version: row.version } : {}),
  };
  if (row.actorKind === 'user') {
    return {
      ...base,
      actor: { kind: 'user' as const, userId: row.actor },
    };
  }
  if (row.actorKind === 'factory') {
    return {
      ...base,
      actor: { kind: 'factory' as const },
    };
  }
  throw new Error('Factory journal entry is missing actor attribution');
}

export async function appendFactoryJournalEntry(
  tx: FactoryTransaction,
  input: {
    ownerId: string;
    actor: FactoryJournalActor;
    action: string;
    target: string;
    outcome: string;
    planId?: string | null;
    configurationId?: string | null;
    revisionId?: string | null;
    taskId?: string | null;
    taskRevisionId?: string | null;
    documentId?: string | null;
    documentRevisionId?: string | null;
    version?: number | null;
  }
) {
  if (input.actor.kind === 'user' && input.actor.userId.length === 0) {
    throw new Error('Factory journal actor is required');
  }
  if (
    input.version !== undefined &&
    input.version !== null &&
    (!Number.isInteger(input.version) || input.version < 1)
  ) {
    throw new Error('Factory journal version is invalid');
  }
  const [row] = await tx
    .insert(factoryJournal)
    .values({
      ownerId: input.ownerId,
      actor: input.actor.kind === 'user' ? input.actor.userId : input.actor.kind,
      actorKind: input.actor.kind,
      action: input.action,
      target: input.target,
      outcome: input.outcome,
      planId: input.planId ?? null,
      configurationId: input.configurationId ?? null,
      revisionId: input.revisionId ?? null,
      taskId: input.taskId ?? null,
      taskRevisionId: input.taskRevisionId ?? null,
      documentId: input.documentId ?? null,
      documentRevisionId: input.documentRevisionId ?? null,
      version: input.version ?? null,
    })
    .returning();
  if (!row) throw new Error('Factory journal entry was not recorded');
  return serializeJournalEntry(row);
}

export async function readFactoryJournalPage(
  db: FactoryDatabase,
  input: {
    ownerId: string;
    configurationId?: string;
    taskId?: string;
    limit?: number;
    cursor?: string | null;
  }
) {
  if (input.configurationId !== undefined && input.taskId !== undefined) {
    throw new Error('Factory journal scope is invalid');
  }
  const parsedLimit = journalLimitSchema.safeParse(input.limit ?? 20);
  if (!parsedLimit.success) throw new Error('Factory journal limit is invalid');
  const limit = parsedLimit.data;
  const scopeFilter =
    input.configurationId !== undefined
      ? eq(factoryJournal.configurationId, input.configurationId)
      : input.taskId !== undefined
        ? eq(factoryJournal.taskId, input.taskId)
        : undefined;

  let cursor: string | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsedCursor = journalCursorSchema.safeParse(input.cursor);
    if (!parsedCursor.success) throw new FactoryJournalCursorError();
    const [row] = await db
      .select({ id: factoryJournal.id })
      .from(factoryJournal)
      .where(
        and(
          eq(factoryJournal.id, parsedCursor.data),
          eq(factoryJournal.ownerId, input.ownerId),
          scopeFilter
        )
      )
      .limit(1);
    if (!row) throw new FactoryJournalCursorError();
    cursor = parsedCursor.data;
  }

  const rows = await db
    .select()
    .from(factoryJournal)
    .where(
      and(
        eq(factoryJournal.ownerId, input.ownerId),
        scopeFilter,
        cursor !== undefined
          ? sql`(${factoryJournal.timestamp}, ${factoryJournal.id}) < (
              select anchor.timestamp, anchor.id
              from ${factoryJournal} anchor
              where anchor.id = ${cursor} and anchor.owner_id = ${input.ownerId}${
                input.configurationId !== undefined
                  ? sql` and anchor.configuration_id = ${input.configurationId}`
                  : input.taskId !== undefined
                    ? sql` and anchor.task_id = ${input.taskId}`
                    : sql``
              }
            )`
          : undefined
      )
    )
    .orderBy(desc(factoryJournal.timestamp), desc(factoryJournal.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const lastEntry = page.at(-1);
  return {
    entries: page.map(serializeJournalEntry),
    nextCursor: rows.length > limit && lastEntry ? lastEntry.id : null,
  };
}
