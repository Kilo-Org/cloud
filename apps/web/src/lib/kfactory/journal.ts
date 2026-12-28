import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { kfactoryJournal } from './schema';

export type KFactoryJournalActor = { kind: 'user'; userId: string } | { kind: 'factory' };

export class KFactoryJournalCursorError extends Error {
  constructor() {
    super('KFactory journal cursor is invalid');
  }
}

const journalCursorSchema = z.uuid();
const journalLimitSchema = z.number().int().min(1).max(100);

type KFactoryJournalRow = typeof kfactoryJournal.$inferSelect;

function serializeJournalEntry(row: KFactoryJournalRow) {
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
    ...(row.unitId !== null ? { unitId: row.unitId } : {}),
    ...(row.conditionId !== null ? { conditionId: row.conditionId } : {}),
    ...(row.transitionId !== null ? { transitionId: row.transitionId } : {}),
    ...(row.fromState !== null ? { fromState: row.fromState } : {}),
    ...(row.toState !== null ? { toState: row.toState } : {}),
    ...(row.evidence !== null ? { evidence: row.evidence } : {}),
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
  throw new Error('KFactory journal entry is missing actor attribution');
}

export async function appendKFactoryJournalEntry(
  tx: KFactoryTransaction,
  input: {
    ownerId: string;
    actor: KFactoryJournalActor;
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
    unitId?: string | null;
    conditionId?: string | null;
    transitionId?: string | null;
    fromState?: string | null;
    toState?: string | null;
    evidence?: Record<string, unknown> | null;
    version?: number | null;
  }
) {
  if (input.actor.kind === 'user' && input.actor.userId.length === 0) {
    throw new Error('KFactory journal actor is required');
  }
  if (
    input.version !== undefined &&
    input.version !== null &&
    (!Number.isInteger(input.version) || input.version < 1)
  ) {
    throw new Error('KFactory journal version is invalid');
  }
  const [row] = await tx
    .insert(kfactoryJournal)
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
      unitId: input.unitId ?? null,
      conditionId: input.conditionId ?? null,
      transitionId: input.transitionId ?? null,
      fromState: input.fromState ?? null,
      toState: input.toState ?? null,
      evidence: input.evidence ?? null,
      version: input.version ?? null,
    })
    .returning();
  if (!row) throw new Error('KFactory journal entry was not recorded');
  return serializeJournalEntry(row);
}

export async function readKFactoryJournalPage(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    configurationId?: string;
    taskId?: string;
    limit?: number;
    cursor?: string | null;
  }
) {
  if (input.configurationId !== undefined && input.taskId !== undefined) {
    throw new Error('KFactory journal scope is invalid');
  }
  const parsedLimit = journalLimitSchema.safeParse(input.limit ?? 20);
  if (!parsedLimit.success) throw new Error('KFactory journal limit is invalid');
  const limit = parsedLimit.data;
  const scopeFilter =
    input.configurationId !== undefined
      ? eq(kfactoryJournal.configurationId, input.configurationId)
      : input.taskId !== undefined
        ? eq(kfactoryJournal.taskId, input.taskId)
        : undefined;

  let cursor: string | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsedCursor = journalCursorSchema.safeParse(input.cursor);
    if (!parsedCursor.success) throw new KFactoryJournalCursorError();
    const [row] = await db
      .select({ id: kfactoryJournal.id })
      .from(kfactoryJournal)
      .where(
        and(
          eq(kfactoryJournal.id, parsedCursor.data),
          eq(kfactoryJournal.ownerId, input.ownerId),
          scopeFilter
        )
      )
      .limit(1);
    if (!row) throw new KFactoryJournalCursorError();
    cursor = parsedCursor.data;
  }

  const rows = await db
    .select()
    .from(kfactoryJournal)
    .where(
      and(
        eq(kfactoryJournal.ownerId, input.ownerId),
        scopeFilter,
        cursor !== undefined
          ? sql`(${kfactoryJournal.timestamp}, ${kfactoryJournal.id}) < (
              select anchor.timestamp, anchor.id
              from ${kfactoryJournal} anchor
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
    .orderBy(desc(kfactoryJournal.timestamp), desc(kfactoryJournal.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const lastEntry = page.at(-1);
  return {
    entries: page.map(serializeJournalEntry),
    nextCursor: rows.length > limit && lastEntry ? lastEntry.id : null,
  };
}
