import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { kfactoryJournal, tasks } from './schema';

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

type KFactoryJournalEntry = ReturnType<typeof serializeJournalEntry>;

type JournalPageResultRow = Omit<KFactoryJournalRow, 'id' | 'timestamp'> & {
  id: string | null;
  timestamp: string | Date;
  taskExists: boolean;
  cursorValid: boolean;
};

export type KFactoryTaskJournalPageResult =
  | { status: 'ok'; entries: KFactoryJournalEntry[]; nextCursor: string | null }
  | { status: 'not_found' };

function buildJournalPage(rows: KFactoryJournalRow[], limit: number) {
  const page = rows.slice(0, limit);
  const lastEntry = page.at(-1);
  return {
    entries: page.map(serializeJournalEntry),
    nextCursor: rows.length > limit && lastEntry ? lastEntry.id : null,
  };
}

async function queryJournalPage(
  db: KFactoryDatabase,
  input: { ownerId: string; configurationId?: string; taskId?: string },
  options: {
    limit: number;
    cursor: string | undefined;
    cursorRequested: boolean;
    requireTask: boolean;
  }
) {
  const scopeCondition =
    input.configurationId !== undefined
      ? sql` and ${kfactoryJournal.configurationId} = ${input.configurationId}`
      : input.taskId !== undefined
        ? sql` and ${kfactoryJournal.taskId} = ${input.taskId}`
        : sql``;
  const taskExistsCte = options.requireTask
    ? sql`task_exists as (
        select 1 as present
        from ${tasks}
        where ${tasks.id} = ${input.taskId} and ${tasks.ownerId} = ${input.ownerId}
      ),`
    : sql``;
  const cursorAnchorCte =
    options.cursor !== undefined
      ? sql`cursor_anchor as (
          select ${kfactoryJournal.timestamp} as timestamp, ${kfactoryJournal.id} as id
          from ${kfactoryJournal}
          where ${kfactoryJournal.id} = ${options.cursor}
            and ${kfactoryJournal.ownerId} = ${input.ownerId}${scopeCondition}
        ),`
      : sql``;
  const cursorCondition = !options.cursorRequested
    ? sql`true`
    : options.cursor === undefined
      ? sql`false`
      : sql`exists (select 1 from cursor_anchor)
          and (${kfactoryJournal.timestamp}, ${kfactoryJournal.id}) < (
            select anchor.timestamp, anchor.id from cursor_anchor anchor
          )`;
  const taskExistsExpression = options.requireTask
    ? sql`exists (select 1 from task_exists)`
    : sql`true`;
  const cursorValidExpression = !options.cursorRequested
    ? sql`true`
    : options.cursor === undefined
      ? sql`false`
      : sql`exists (select 1 from cursor_anchor)`;

  const result = await db.execute<JournalPageResultRow>(sql`
    with
      ${taskExistsCte}
      ${cursorAnchorCte}
      page as (
        select *
        from ${kfactoryJournal}
        where ${kfactoryJournal.ownerId} = ${input.ownerId}${scopeCondition}
          and (${cursorCondition})
        order by ${kfactoryJournal.timestamp} desc, ${kfactoryJournal.id} desc
        limit ${options.limit + 1}
      )
    select
      ${taskExistsExpression} as "taskExists",
      ${cursorValidExpression} as "cursorValid",
      page.id as "id",
      page.timestamp as "timestamp",
      page.owner_id as "ownerId",
      page.actor as "actor",
      page.actor_kind as "actorKind",
      page.action as "action",
      page.target as "target",
      page.outcome as "outcome",
      page.plan_id as "planId",
      page.configuration_id as "configurationId",
      page.revision_id as "revisionId",
      page.task_id as "taskId",
      page.task_revision_id as "taskRevisionId",
      page.document_id as "documentId",
      page.document_revision_id as "documentRevisionId",
      page.unit_id as "unitId",
      page.condition_id as "conditionId",
      page.transition_id as "transitionId",
      page.from_state as "fromState",
      page.to_state as "toState",
      page.evidence as "evidence",
      page.version as "version"
    from (select 1) as seed
    left join page on true
    order by page.timestamp desc nulls last, page.id desc nulls last
  `);
  const firstRow = result.rows[0];
  const rows = result.rows
    .filter((row): row is JournalPageResultRow & { id: string } => row.id !== null)
    .map(row => ({
      ...row,
      timestamp: row.timestamp instanceof Date ? row.timestamp : new Date(row.timestamp),
    }));
  return {
    taskExists: firstRow?.taskExists ?? false,
    cursorValid: firstRow?.cursorValid ?? true,
    rows,
  };
}

function parseJournalCursor(cursor: string | null | undefined): {
  cursor: string | undefined;
  cursorRequested: boolean;
} {
  if (cursor === undefined || cursor === null) {
    return { cursor: undefined, cursorRequested: false };
  }
  const parsedCursor = journalCursorSchema.safeParse(cursor);
  return {
    cursor: parsedCursor.success ? parsedCursor.data : undefined,
    cursorRequested: true,
  };
}

function parseJournalLimit(limit: number | undefined): number {
  const parsedLimit = journalLimitSchema.safeParse(limit ?? 20);
  if (!parsedLimit.success) throw new Error('KFactory journal limit is invalid');
  return parsedLimit.data;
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
  const limit = parseJournalLimit(input.limit);
  const { cursor, cursorRequested } = parseJournalCursor(input.cursor);
  const result = await queryJournalPage(
    db,
    {
      ownerId: input.ownerId,
      ...(input.configurationId !== undefined ? { configurationId: input.configurationId } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    },
    { limit, cursor, cursorRequested, requireTask: false }
  );
  if (cursorRequested && !result.cursorValid) throw new KFactoryJournalCursorError();
  return buildJournalPage(result.rows, limit);
}

export async function readKFactoryTaskJournalPage(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    taskId: string;
    limit?: number;
    cursor?: string | null;
  }
): Promise<KFactoryTaskJournalPageResult> {
  const limit = parseJournalLimit(input.limit);
  const { cursor, cursorRequested } = parseJournalCursor(input.cursor);
  const result = await queryJournalPage(
    db,
    { ownerId: input.ownerId, taskId: input.taskId },
    { limit, cursor, cursorRequested, requireTask: true }
  );
  if (!result.taskExists) return { status: 'not_found' };
  if (cursorRequested && !result.cursorValid) throw new KFactoryJournalCursorError();
  return { status: 'ok', ...buildJournalPage(result.rows, limit) };
}
