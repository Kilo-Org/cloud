import { and, desc, eq, lt, or } from 'drizzle-orm';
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
  if (row.actorKind === 'user') {
    return {
      id: row.id,
      timestamp: row.timestamp,
      actor: { kind: 'user' as const, userId: row.actor },
      action: row.action,
      target: row.target,
      outcome: row.outcome,
      planId: row.planId,
    };
  }
  if (row.actorKind === 'factory') {
    return {
      id: row.id,
      timestamp: row.timestamp,
      actor: { kind: 'factory' as const },
      action: row.action,
      target: row.target,
      outcome: row.outcome,
      planId: row.planId,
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
  }
) {
  if (input.actor.kind === 'user' && input.actor.userId.length === 0) {
    throw new Error('Factory journal actor is required');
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
    })
    .returning();
  if (!row) throw new Error('Factory journal entry was not recorded');
  return serializeJournalEntry(row);
}

export async function readFactoryJournalPage(
  db: FactoryDatabase,
  input: { ownerId: string; limit?: number; cursor?: string | null }
) {
  const parsedLimit = journalLimitSchema.safeParse(input.limit ?? 20);
  if (!parsedLimit.success) throw new Error('Factory journal limit is invalid');
  const limit = parsedLimit.data;

  let anchor: { id: string; timestamp: Date } | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsedCursor = journalCursorSchema.safeParse(input.cursor);
    if (!parsedCursor.success) throw new FactoryJournalCursorError();
    const [row] = await db
      .select({ id: factoryJournal.id, timestamp: factoryJournal.timestamp })
      .from(factoryJournal)
      .where(
        and(
          eq(factoryJournal.id, parsedCursor.data),
          eq(factoryJournal.ownerId, input.ownerId)
        )
      )
      .limit(1);
    if (!row) throw new FactoryJournalCursorError();
    anchor = row;
  }

  const rows = await db
    .select()
    .from(factoryJournal)
    .where(
      and(
        eq(factoryJournal.ownerId, input.ownerId),
        anchor
          ? or(
              lt(factoryJournal.timestamp, anchor.timestamp),
              and(
                eq(factoryJournal.timestamp, anchor.timestamp),
                lt(factoryJournal.id, anchor.id)
              )
            )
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
