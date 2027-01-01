import 'server-only';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  cli_sessions_v2,
  todo_item_sessions,
  todo_items,
  todo_lists,
  type TodoItemRow,
  type TodoListRow,
} from '@kilocode/db/schema';
import { TodoItemSessionOrigin } from '@kilocode/db/schema-types';
import { STORED_SESSION_ID_MAX_LENGTH } from '@kilocode/session-ingest-contracts';
import { SESSION_SYNC_LIST_MAX_LIMIT } from '@kilocode/worker-utils/session-sync-internal-contract';
import { TRPCError } from '@trpc/server';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  max,
  min,
  ne,
  sql,
  type SQL,
} from 'drizzle-orm';
import * as z from 'zod';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';
import {
  TODO_LIST_EMOJI_MAX_LENGTH,
  TODO_LIST_NAME_MAX_LENGTH,
  TODO_NOTES_MAX_LENGTH,
  TODO_TITLE_MAX_LENGTH,
} from '@kilocode/app-shared/utils';
import { readHostedSessionCandidates } from '@/lib/cloud-agent/hosted-session-rows';
import {
  hostedSummariesConfigured,
  logHostedSummaryFallback,
} from '@/lib/cloud-agent/session-sync-summaries';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { sameGitProject } from '@/lib/todos/git-url-project';
import { positionBetween } from '@/lib/todos/position';

type Executor = typeof db | DrizzleTransaction;
type ProcedureContext = Parameters<typeof ensureOrganizationAccess>[0];

type TodoList = {
  id: string;
  organizationId: string | null;
  name: string;
  emoji: string | null;
  gitUrl: string | null;
  mode: string | null;
  model: string | null;
  variant: string | null;
  position: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  openCount: number;
  totalCount: number;
};

type TodoLinkedSession = {
  sessionId: string;
  title: string | null;
  status: string | null;
  prUrl: string | null;
  prVerified: boolean;
  lastActivityAt: string | null;
  origin: TodoItemSessionOrigin;
  linkedAt: string;
};

type TodoItem = {
  id: string;
  listId: string;
  title: string;
  notes: string | null;
  doneAt: string | null;
  position: string;
  createdAt: string;
  updatedAt: string;
  sessions: TodoLinkedSession[];
};

const idSchema = z.uuid().transform(id => id.toLowerCase());
const organizationIdSchema = idSchema.nullable().optional();
const neighbourIdSchema = idSchema.nullable().optional();
const sessionIdSchema = z.string().min(1).max(STORED_SESSION_ID_MAX_LENGTH);
const nameSchema = z.string().trim().min(1).max(TODO_LIST_NAME_MAX_LENGTH);
const emojiSchema = z
  .string()
  .trim()
  .max(TODO_LIST_EMOJI_MAX_LENGTH)
  .nullable()
  .transform(emoji => emoji || null);
const repositorySchema = z.string().trim().min(1).max(500).nullable();
const sessionDefaultSchema = z.string().trim().min(1).max(200).nullable();
const titleSchema = z.string().trim().min(1).max(TODO_TITLE_MAX_LENGTH);
const notesSchema = z
  .string()
  .max(TODO_NOTES_MAX_LENGTH)
  .nullable()
  .transform(notes => (notes?.trim() ? notes : null));
const originSchema = z.enum([TodoItemSessionOrigin.Started, TodoItemSessionOrigin.Linked]);

const moveInputSchema = z.object({
  id: idSchema,
  beforeId: neighbourIdSchema,
  afterId: neighbourIdSchema,
});

function toIso(value: string): string {
  return new Date(value).toISOString();
}

function notFound(message: string): TRPCError {
  return new TRPCError({ code: 'NOT_FOUND', message });
}

async function resolveOrganizationScope(
  ctx: ProcedureContext,
  organizationId: string | null | undefined
): Promise<string | null> {
  assertSignedOrganizationScope(ctx, organizationId ?? undefined);
  if (organizationId === undefined || organizationId === null) return null;
  await ensureOrganizationAccess(ctx, organizationId);
  return organizationId;
}

/**
 * A by-id read or write answers to its list's stored tenant: an organization
 * list needs live membership (and a matching signed tenant), and a personal
 * list is refused to an organization-bound credential. The shared row
 * loaders below enforce it, so every procedure that reaches a list or item
 * by id is covered without repeating the check.
 */
async function assertTodoListTenant(
  ctx: ProcedureContext,
  organizationId: string | null
): Promise<void> {
  assertSignedOrganizationScope(ctx, organizationId ?? undefined);
  if (organizationId) {
    await ensureOrganizationAccess(ctx, organizationId);
  }
}

/** The tenant predicate a list write binds to the tenant it authorized. */
function listTenantCondition(organizationId: string | null): SQL {
  return organizationId === null
    ? isNull(todo_lists.organization_id)
    : eq(todo_lists.organization_id, organizationId);
}

function listScopeCondition(userId: string, organizationId: string | null): SQL | undefined {
  return and(eq(todo_lists.kilo_user_id, userId), listTenantCondition(organizationId));
}

// Serializes every ordering write for one user so concurrent creates and moves
// never compute the same fractional key.
async function lockPositions(tx: DrizzleTransaction, userId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('todo_positions'), hashtext(${userId}))`
  );
}

type OrderedMoveRow = { id: string; parent: string | null; position: string };

type OrderedMoveParams = {
  tx: DrizzleTransaction;
  userId: string;
  authorized: { id: string; parent: string | null };
  beforeId: string | null | undefined;
  afterId: string | null | undefined;
  notFoundMessage: string;
  parentCondition: (parent: string | null) => SQL;
};

type ListMoveParams = OrderedMoveParams & {
  table: typeof todo_lists;
  parentColumn: typeof todo_lists.organization_id;
};

type ItemMoveParams = OrderedMoveParams & {
  table: typeof todo_items;
  parentColumn: typeof todo_items.list_id;
};

async function moveOrderedRow(params: ListMoveParams): Promise<TodoListRow | null>;
async function moveOrderedRow(params: ItemMoveParams): Promise<TodoItemRow | null>;
async function moveOrderedRow(
  params: ListMoveParams | ItemMoveParams
): Promise<TodoListRow | TodoItemRow | null> {
  const { tx, userId, authorized, beforeId, afterId, notFoundMessage, parentCondition } = params;
  // Both tables expose the same id, owner, parent, and position columns; query
  // through one concrete table shape and let the overloads narrow the result.
  const table = params.table as typeof todo_lists;
  const parentColumn = params.parentColumn as typeof todo_lists.organization_id;
  await lockPositions(tx, userId);
  const ids = [authorized.id];
  if (beforeId != null) ids.push(beforeId);
  if (afterId != null) ids.push(afterId);
  const rows = await tx
    .select({
      id: table.id,
      parent: parentColumn,
      position: table.position,
    })
    .from(table)
    .where(and(eq(table.kilo_user_id, userId), inArray(table.id, ids)));
  const byId = new Map<string, OrderedMoveRow>(
    rows.map(row => [row.id, { id: row.id, parent: row.parent, position: row.position }])
  );
  const moved = byId.get(authorized.id);
  if (!moved || moved.parent !== authorized.parent) {
    throw notFound(notFoundMessage);
  }
  const neighbourPosition = (id: string | null | undefined): string | null => {
    if (id == null) return null;
    if (id === moved.id) throw notFound(notFoundMessage);
    const neighbour = byId.get(id);
    if (!neighbour || neighbour.parent !== moved.parent) {
      throw notFound(notFoundMessage);
    }
    return neighbour.position;
  };
  const siblings = and(
    eq(table.kilo_user_id, userId),
    parentCondition(moved.parent),
    ne(table.id, moved.id)
  );
  const position = await positionForMove(
    neighbourPosition(beforeId),
    neighbourPosition(afterId),
    async (direction, key) => {
      const [row] = await tx
        .select({
          position: direction === 'next' ? min(table.position) : max(table.position),
        })
        .from(table)
        .where(
          and(siblings, direction === 'next' ? gt(table.position, key) : lt(table.position, key))
        );
      return row?.position ?? null;
    }
  );
  if (position === null) return null;
  const [row] = await tx
    .update(table)
    .set({ position })
    .where(
      and(eq(table.id, moved.id), eq(table.kilo_user_id, userId), parentCondition(moved.parent))
    )
    .returning();
  if (!row) throw notFound(notFoundMessage);
  return row;
}

/**
 * The key for a row moved between `before` and `after`. The client names the
 * rows it shows around the drop point, but hidden rows (done to-dos,
 * archived lists) can sit between them: a `positionBetween` over a
 * non-adjacent pair can return a key an existing row already holds. Only a
 * truly adjacent `after` is used directly; anything else lands the row right
 * below `before`. Returns `null` when the client named no neighbour.
 */
async function positionForMove(
  before: string | null,
  after: string | null,
  adjacent: (direction: 'previous' | 'next', key: string) => Promise<string | null>
): Promise<string | null> {
  if (before !== null) {
    const next = await adjacent('next', before);
    if (after === null || after <= before || after !== next) {
      return positionBetween(before, next);
    }
    return positionBetween(before, after);
  }
  if (after !== null) {
    return positionBetween(await adjacent('previous', after), after);
  }
  return null;
}

function serializeList(row: TodoListRow, openCount: number, totalCount: number): TodoList {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    emoji: row.emoji,
    gitUrl: row.git_url,
    mode: row.mode,
    model: row.model,
    variant: row.variant,
    position: row.position,
    archivedAt: row.archived_at === null ? null : toIso(row.archived_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    openCount,
    totalCount,
  };
}

async function selectLists(executor: Executor, where: SQL | undefined): Promise<TodoList[]> {
  // A left join, not a correlated subquery: Drizzle writes an interpolated
  // column unqualified, so inside a subquery `todo_lists.id` would resolve to
  // the subquery's own `todo_items.id`. The join includes finished items so
  // one pass counts both totals and open items.
  const rows = await executor
    .select({
      list: todo_lists,
      openCount: sql<number>`count(${todo_items.id}) filter (where ${todo_items.done_at} is null)`,
      totalCount: count(todo_items.id),
    })
    .from(todo_lists)
    .leftJoin(
      todo_items,
      and(
        eq(todo_items.list_id, todo_lists.id),
        eq(todo_items.kilo_user_id, todo_lists.kilo_user_id)
      )
    )
    .where(where)
    .groupBy(todo_lists.id)
    .orderBy(asc(todo_lists.position), asc(todo_lists.id));
  return rows.map(row => serializeList(row.list, Number(row.openCount), Number(row.totalCount)));
}

async function loadListRow(executor: Executor, userId: string, id: string): Promise<TodoListRow> {
  const [row] = await executor
    .select()
    .from(todo_lists)
    .where(and(eq(todo_lists.kilo_user_id, userId), eq(todo_lists.id, id)));
  if (!row) throw notFound('List not found');
  return row;
}

async function requireListRow(
  executor: Executor,
  ctx: ProcedureContext,
  id: string
): Promise<TodoListRow> {
  const row = await loadListRow(executor, ctx.user.id, id);
  await assertTodoListTenant(ctx, row.organization_id);
  return row;
}

async function requireItemWithList(
  executor: Executor,
  ctx: ProcedureContext,
  id: string
): Promise<{ item: TodoItemRow; list: TodoListRow }> {
  const [row] = await executor
    .select({ item: todo_items, list: todo_lists })
    .from(todo_items)
    .innerJoin(
      todo_lists,
      and(
        eq(todo_lists.id, todo_items.list_id),
        eq(todo_lists.kilo_user_id, todo_items.kilo_user_id)
      )
    )
    .where(and(eq(todo_items.kilo_user_id, ctx.user.id), eq(todo_items.id, id)));
  if (!row) throw notFound('To-do not found');
  await assertTodoListTenant(ctx, row.list.organization_id);
  return row;
}

async function countListItems(
  executor: Executor,
  userId: string,
  listId: string
): Promise<{ openCount: number; totalCount: number }> {
  const [row] = await executor
    .select({
      openCount: sql<number>`count(${todo_items.id}) filter (where ${todo_items.done_at} is null)`,
      totalCount: count(todo_items.id),
    })
    .from(todo_items)
    .where(and(eq(todo_items.kilo_user_id, userId), eq(todo_items.list_id, listId)));
  return {
    openCount: Number(row?.openCount ?? 0),
    totalCount: Number(row?.totalCount ?? 0),
  };
}

async function loadLinkedSessions(
  executor: Executor,
  userId: string,
  organizationId: string | null,
  itemIds: string[]
): Promise<Map<string, TodoLinkedSession[]>> {
  const sessionsByItem = new Map<string, TodoLinkedSession[]>();
  if (itemIds.length === 0) return sessionsByItem;
  const rows = await executor
    .select({
      todoItemId: todo_item_sessions.todo_item_id,
      sessionId: todo_item_sessions.session_id,
      origin: todo_item_sessions.origin,
      linkedAt: todo_item_sessions.linked_at,
      title: cli_sessions_v2.title,
      status: cli_sessions_v2.status,
      prUrl: cli_sessions_v2.pr_url,
      prLinkVerifiedAt: cli_sessions_v2.pr_link_verified_at,
      lastActivityAt: cli_sessions_v2.last_activity_at,
    })
    .from(todo_item_sessions)
    .innerJoin(
      cli_sessions_v2,
      and(
        eq(cli_sessions_v2.session_id, todo_item_sessions.session_id),
        eq(cli_sessions_v2.kilo_user_id, todo_item_sessions.kilo_user_id),
        organizationId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, organizationId)
      )
    )
    .where(
      and(
        eq(todo_item_sessions.kilo_user_id, userId),
        inArray(todo_item_sessions.todo_item_id, itemIds)
      )
    )
    .orderBy(desc(todo_item_sessions.linked_at), asc(todo_item_sessions.session_id));

  for (const row of rows) {
    // An unverified PR link is a guess and is never surfaced.
    const prUrl = row.prLinkVerifiedAt === null ? null : row.prUrl;
    const session: TodoLinkedSession = {
      sessionId: row.sessionId,
      title: row.title,
      status: row.status,
      prUrl,
      prVerified: prUrl !== null,
      lastActivityAt: row.lastActivityAt === null ? null : toIso(row.lastActivityAt),
      origin: row.origin,
      linkedAt: toIso(row.linkedAt),
    };
    const sessions = sessionsByItem.get(row.todoItemId);
    if (sessions) sessions.push(session);
    else sessionsByItem.set(row.todoItemId, [session]);
  }
  return sessionsByItem;
}

function serializeItem(row: TodoItemRow, sessions: TodoLinkedSession[]): TodoItem {
  return {
    id: row.id,
    listId: row.list_id,
    title: row.title,
    notes: row.notes,
    doneAt: row.done_at === null ? null : toIso(row.done_at),
    position: row.position,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    sessions,
  };
}

async function serializeItems(
  executor: Executor,
  userId: string,
  organizationId: string | null,
  rows: TodoItemRow[]
): Promise<TodoItem[]> {
  const sessionsByItem = await loadLinkedSessions(
    executor,
    userId,
    organizationId,
    rows.map(row => row.id)
  );
  return rows.map(row => serializeItem(row, sessionsByItem.get(row.id) ?? []));
}

async function selectOpenItemsWithList(
  userId: string,
  organizationId: string | null,
  limit?: number
) {
  const query = db
    .select({ item: todo_items, list: todo_lists })
    .from(todo_items)
    .innerJoin(
      todo_lists,
      and(
        eq(todo_lists.id, todo_items.list_id),
        eq(todo_lists.kilo_user_id, todo_items.kilo_user_id)
      )
    )
    .where(
      and(
        listScopeCondition(userId, organizationId),
        isNull(todo_lists.archived_at),
        isNull(todo_items.done_at)
      )
    )
    .orderBy(
      asc(todo_lists.position),
      asc(todo_lists.id),
      asc(todo_items.position),
      asc(todo_items.id)
    );
  const rows = limit === undefined ? await query : await query.limit(limit);
  const items = await serializeItems(
    db,
    userId,
    organizationId,
    rows.map(row => row.item)
  );
  return rows.flatMap((row, index) => {
    const item = items[index];
    return item ? [{ item, list: row.list }] : [];
  });
}

const CANDIDATES_LIMIT = 100;
const SESSION_CANDIDATES_LIMIT = 50;

const utf8Encoder = new TextEncoder();

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function percentEncoded(char: string): string {
  return Array.from(
    utf8Encoder.encode(char),
    byte => `%${byte.toString(16).padStart(2, '0')}`
  ).join('');
}

function gitUrlCaseVariants(char: string): string[] {
  const variants = new Set([char]);
  for (const variant of [char.toLowerCase(), char.toUpperCase()]) {
    // A codepoint whose case fold expands to several characters is not a
    // single-character spelling of this position.
    if (Array.from(variant).length === 1) variants.add(variant);
  }
  return [...variants];
}

function isAsciiOnly(value: string): boolean {
  return Array.from(value).every(char => (char.codePointAt(0) ?? 0) <= 0x7f);
}

/**
 * Every single stored character `sameGitProject` folds to `char` after
 * lowercasing. U+0130 (`İ`) is the only code point whose lowercase expands to
 * several code points (`i` + combining dot above), so it is handled as a
 * two-character sequence by the callers.
 */
function gitUrlOriginCharacters(char: string): string[] {
  if (char === 'k') return ['\u212a'];
  return [];
}

function gitUrlCharAlternatives(char: string, encoded: boolean): Set<string> {
  const alternatives = new Set<string>();
  for (const variant of [char, ...gitUrlCaseVariants(char), ...gitUrlOriginCharacters(char)]) {
    // `sameGitProject` folds to a single code point here, so a spelling that
    // expands to several characters does not name this position.
    if (Array.from(variant).length !== 1) continue;
    alternatives.add(escapeRegexLiteral(variant));
    if (encoded) alternatives.add(percentEncoded(variant));
  }
  if (!isAsciiOnly(char)) {
    // A non-ASCII character whose simple case mapping does not invert (for
    // example `ẞ` lowercasing to `ß`) or that uses a different UTF-8 spelling
    // must still reach the post-filter instead of being rejected by the
    // prefilter. Both anchors are fixed-width per position, so a longer
    // repository name still cannot match.
    alternatives.add('[^/?#\\s]');
    if (encoded) alternatives.add('(?:%[0-9a-f]{2}){2,4}');
  }
  return alternatives;
}

function joinAlternatives(alternatives: Set<string>): string {
  return alternatives.size === 1 ? [...alternatives][0] : `(?:${[...alternatives].join('|')})`;
}

const combiningDotAbove = '\u0307';
const uppercaseIDot = '\u0130';

function gitUrlSequencePattern(value: string): string {
  const chars = Array.from(value);
  const parts: string[] = [];
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    if (char === undefined) continue;
    if (char === '/') {
      // Any run of literal or percent-encoded separators folds to one or more
      // `/` characters once decoded and empty segments are dropped.
      parts.push('(?:/|%2f)+');
      continue;
    }
    if (char === 'i' && chars[index + 1] === combiningDotAbove) {
      const decoded = `${joinAlternatives(gitUrlCharAlternatives('i', true))}${joinAlternatives(
        gitUrlCharAlternatives(combiningDotAbove, true)
      )}`;
      const expanded = joinAlternatives(gitUrlCharAlternatives(uppercaseIDot, true));
      parts.push(`(?:${decoded}|${expanded})`);
      index++;
      continue;
    }
    parts.push(joinAlternatives(gitUrlCharAlternatives(char, true)));
  }
  return parts.join('');
}

function gitUrlLiteralPattern(value: string): string {
  const chars = Array.from(value);
  const parts: string[] = [];
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    if (char === undefined) continue;
    if (char === 'i' && chars[index + 1] === combiningDotAbove) {
      const decoded = `${joinAlternatives(gitUrlCharAlternatives('i', false))}${joinAlternatives(
        gitUrlCharAlternatives(combiningDotAbove, false)
      )}`;
      const expanded = joinAlternatives(gitUrlCharAlternatives(uppercaseIDot, false));
      parts.push(`(?:${decoded}|${expanded})`);
      index++;
      continue;
    }
    parts.push(joinAlternatives(gitUrlCharAlternatives(char, false)));
  }
  return parts.join('');
}

/**
 * A SQL prefilter for `sameGitProject`, so repository matching happens before
 * the LIMIT instead of after it. The URL branch accepts the same https, ssh,
 * scp-style, `.git`, GitLab `/-/`, and percent-encoded UTF-8 spellings as the
 * shared formatter, and anchors the repository path so a longer name
 * (`owner/repo-extra`) cannot crowd out exact matches. The bare branch matches
 * only the unparsed `owner/repo` form, which the formatter does not strip or
 * decode. The final `sameGitProject` check keeps the exact comparison
 * semantics.
 */
function gitUrlRepositoryPattern(gitUrl: string): string {
  const project = formatGitUrlProject(gitUrl).trim().toLowerCase();
  const path = gitUrlSequencePattern(project);
  const gitSuffix = gitUrlSequencePattern('.git');
  const prefix = `(?:(?:(?:https?|ssh|git)://[^/?#\\s]+/*)|(?:[^@/\\s:]+@[^:/\\s]+:/*))`;
  const urlPattern = `^${prefix}${path}(?:${gitSuffix})?/*(?:/-/.*)?(?:[?#].*)?$`;
  // A bare stored value is not parsed or decoded by the formatter, and
  // `sameGitProject` trims it before comparing.
  const barePattern = `^\\s*${gitUrlLiteralPattern(project)}\\s*$`;
  return `(?:${urlPattern})|(?:${barePattern})`;
}

async function selectOpenItemCandidates(
  userId: string,
  organizationId: string | null,
  listIds: string[],
  limit: number
): Promise<Array<{ id: string; listId: string; title: string; listName: string }>> {
  if (listIds.length === 0 || limit <= 0) return [];
  return db
    .select({
      id: todo_items.id,
      listId: todo_items.list_id,
      title: todo_items.title,
      listName: todo_lists.name,
    })
    .from(todo_items)
    .innerJoin(
      todo_lists,
      and(
        eq(todo_lists.id, todo_items.list_id),
        eq(todo_lists.kilo_user_id, todo_items.kilo_user_id)
      )
    )
    .where(
      and(
        listScopeCondition(userId, organizationId),
        isNull(todo_lists.archived_at),
        isNull(todo_items.done_at),
        inArray(todo_lists.id, listIds)
      )
    )
    .orderBy(
      asc(todo_lists.position),
      asc(todo_lists.id),
      asc(todo_items.position),
      asc(todo_items.id)
    )
    .limit(limit);
}

const listsRouter = createTRPCRouter({
  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosRead })
    .input(
      z.object({
        organizationId: organizationIdSchema,
        includeArchived: z.boolean().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const organizationId = await resolveOrganizationScope(ctx, input.organizationId);
      return selectLists(
        db,
        and(
          listScopeCondition(ctx.user.id, organizationId),
          input.includeArchived ? undefined : isNull(todo_lists.archived_at)
        )
      );
    }),

  create: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(
      z.object({
        organizationId: organizationIdSchema,
        name: nameSchema,
        emoji: emojiSchema.optional(),
        gitUrl: repositorySchema.optional(),
        mode: sessionDefaultSchema.optional(),
        model: sessionDefaultSchema.optional(),
        variant: sessionDefaultSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = await resolveOrganizationScope(ctx, input.organizationId);
      return db.transaction(async tx => {
        await lockPositions(tx, ctx.user.id);
        const [last] = await tx
          .select({ position: max(todo_lists.position) })
          .from(todo_lists)
          .where(listScopeCondition(ctx.user.id, organizationId));
        const [row] = await tx
          .insert(todo_lists)
          .values({
            kilo_user_id: ctx.user.id,
            organization_id: organizationId,
            name: input.name,
            emoji: input.emoji ?? null,
            git_url: input.gitUrl ?? null,
            mode: input.mode ?? null,
            model: input.model ?? null,
            variant: input.variant ?? null,
            position: positionBetween(last?.position ?? null, null),
          })
          .returning();
        if (!row) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'List creation failed' });
        }
        return serializeList(row, 0, 0);
      });
    }),

  update: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(
      z
        .object({
          id: idSchema,
          name: nameSchema.optional(),
          emoji: emojiSchema.optional(),
          gitUrl: repositorySchema.optional(),
          mode: sessionDefaultSchema.optional(),
          model: sessionDefaultSchema.optional(),
          variant: sessionDefaultSchema.optional(),
          archived: z.boolean().optional(),
        })
        .refine(
          input =>
            [
              input.name,
              input.emoji,
              input.gitUrl,
              input.mode,
              input.model,
              input.variant,
              input.archived,
            ].some(change => change !== undefined),
          { message: 'Provide at least one change' }
        )
    )
    .mutation(async ({ ctx, input }) => {
      const existing = await requireListRow(db, ctx, input.id);
      const [row] = await db
        .update(todo_lists)
        .set({
          name: input.name,
          emoji: input.emoji,
          git_url: input.gitUrl,
          mode: input.mode,
          model: input.model,
          variant: input.variant,
          archived_at:
            input.archived === undefined
              ? undefined
              : input.archived
                ? sql`coalesce(${todo_lists.archived_at}, now())`
                : null,
        })
        .where(
          and(
            eq(todo_lists.kilo_user_id, ctx.user.id),
            eq(todo_lists.id, input.id),
            listTenantCondition(existing.organization_id)
          )
        )
        .returning();
      if (!row) throw notFound('List not found');
      const counts = await countListItems(db, ctx.user.id, row.id);
      return serializeList(row, counts.openCount, counts.totalCount);
    }),

  move: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(moveInputSchema)
    .mutation(async ({ ctx, input }) => {
      const authorized = await requireListRow(db, ctx, input.id);
      if (input.beforeId == null && input.afterId == null) {
        const counts = await countListItems(db, ctx.user.id, authorized.id);
        return serializeList(authorized, counts.openCount, counts.totalCount);
      }
      const updated = await db.transaction(tx =>
        moveOrderedRow({
          tx,
          userId: ctx.user.id,
          table: todo_lists,
          parentColumn: todo_lists.organization_id,
          authorized: { id: authorized.id, parent: authorized.organization_id },
          beforeId: input.beforeId,
          afterId: input.afterId,
          notFoundMessage: 'List not found',
          parentCondition: listTenantCondition,
        })
      );
      const row = updated ?? authorized;
      const counts = await countListItems(db, ctx.user.id, row.id);
      return serializeList(row, counts.openCount, counts.totalCount);
    }),

  delete: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(z.object({ id: idSchema }))
    .mutation(async ({ ctx, input }) => {
      const existing = await requireListRow(db, ctx, input.id);
      const [row] = await db
        .delete(todo_lists)
        .where(
          and(
            eq(todo_lists.kilo_user_id, ctx.user.id),
            eq(todo_lists.id, input.id),
            listTenantCondition(existing.organization_id)
          )
        )
        .returning({ id: todo_lists.id });
      if (!row) throw notFound('List not found');
      return { id: row.id };
    }),
});

const itemsRouter = createTRPCRouter({
  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosRead })
    .input(z.object({ listId: idSchema }))
    .query(async ({ ctx, input }) => {
      const list = await requireListRow(db, ctx, input.listId);
      const rows = await db
        .select()
        .from(todo_items)
        .where(and(eq(todo_items.kilo_user_id, ctx.user.id), eq(todo_items.list_id, input.listId)))
        .orderBy(
          sql`${todo_items.done_at} IS NOT NULL`,
          desc(todo_items.done_at),
          asc(todo_items.position),
          asc(todo_items.id)
        );
      return serializeItems(db, ctx.user.id, list.organization_id, rows);
    }),

  upNext: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosRead })
    .input(
      z.object({
        organizationId: organizationIdSchema,
        limit: z.number().int().min(1).max(10).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const organizationId = await resolveOrganizationScope(ctx, input.organizationId);
      const rows = await selectOpenItemsWithList(ctx.user.id, organizationId, input.limit ?? 3);
      return rows.map(({ item, list }) => ({
        ...item,
        listName: list.name,
        listEmoji: list.emoji,
        organizationId: list.organization_id,
        gitUrl: list.git_url,
        mode: list.mode,
        model: list.model,
        variant: list.variant,
      }));
    }),

  sessionCandidates: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosRead, mcpExcluded: true })
    .input(z.object({ id: idSchema }))
    .query(async ({ ctx, input }) => {
      const { item, list } = await requireItemWithList(db, ctx, input.id);
      const listGitUrl = list.git_url;
      const hostedAvailable = hostedSummariesConfigured();
      const [rows, hosted] = await Promise.all([
        db
          .select({
            sessionId: cli_sessions_v2.session_id,
            title: cli_sessions_v2.title,
            gitUrl: cli_sessions_v2.git_url,
            updatedAt: cli_sessions_v2.updated_at,
          })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
              sql`${cli_sessions_v2.organization_id} IS NOT DISTINCT FROM ${list.organization_id}`,
              isNull(cli_sessions_v2.parent_session_id),
              sql`(
                ${cli_sessions_v2.title} IS NOT NULL
                OR ${cli_sessions_v2.status} IS NOT NULL
                OR ${cli_sessions_v2.created_on_platform} != 'unknown'
                OR ${cli_sessions_v2.total_cost_microdollars} IS NOT NULL
              )`,
              sql`NOT EXISTS (
                SELECT 1
                FROM todo_item_sessions AS linked
                WHERE linked.session_id = cli_sessions_v2.session_id
                  AND linked.kilo_user_id = cli_sessions_v2.kilo_user_id
                  AND linked.todo_item_id = ${item.id}
              )`,
              listGitUrl === null
                ? undefined
                : sql`${cli_sessions_v2.git_url} ~* ${gitUrlRepositoryPattern(listGitUrl)}`
            )
          )
          .orderBy(desc(cli_sessions_v2.updated_at))
          .limit(SESSION_CANDIDATES_LIMIT),
        hostedAvailable
          ? readHostedSessionCandidates(db, {
              userId: ctx.user.id,
              organizationId: list.organization_id,
              limit: SESSION_SYNC_LIST_MAX_LIMIT,
            })
          : Promise.resolve(null),
      ]);

      const candidates = new Map<
        string,
        { sessionId: string; title: string | null; gitUrl: string | null; updatedAt: number }
      >();
      for (const row of rows) {
        if (
          listGitUrl !== null &&
          (row.gitUrl === null || !sameGitProject(row.gitUrl, listGitUrl))
        ) {
          continue;
        }
        candidates.set(row.sessionId, {
          sessionId: row.sessionId,
          title: row.title,
          gitUrl: row.gitUrl,
          updatedAt: Date.parse(row.updatedAt),
        });
      }

      if (hosted !== null) {
        if (!hosted.ok) {
          logHostedSummaryFallback('session_list', {
            userId: ctx.user.id,
            organizationId: list.organization_id,
          });
        } else {
          const linkedSessionIds = new Set(
            hosted.candidates.length === 0
              ? []
              : (
                  await db
                    .select({ sessionId: todo_item_sessions.session_id })
                    .from(todo_item_sessions)
                    .where(
                      and(
                        eq(todo_item_sessions.todo_item_id, item.id),
                        eq(todo_item_sessions.kilo_user_id, ctx.user.id)
                      )
                    )
                ).map(row => row.sessionId)
          );
          // Session Sync owns hosted session summaries and workspace repository
          // metadata, so its candidates replace their Postgres row just like
          // the session list merges the two sources.
          for (const candidate of hosted.candidates) {
            candidates.delete(candidate.summary.sessionID);
          }
          for (const candidate of hosted.candidates) {
            const sessionId = candidate.summary.sessionID;
            if (linkedSessionIds.has(sessionId)) continue;
            if (
              listGitUrl !== null &&
              (candidate.gitUrl === null || !sameGitProject(candidate.gitUrl, listGitUrl))
            ) {
              continue;
            }
            candidates.set(sessionId, {
              sessionId,
              title: candidate.summary.title,
              gitUrl: candidate.gitUrl,
              updatedAt: candidate.summary.updatedAt,
            });
          }
        }
      }

      return [...candidates.values()]
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, SESSION_CANDIDATES_LIMIT)
        .map(({ sessionId, title, gitUrl }) => ({ sessionId, title, gitUrl }));
    }),

  get: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosRead })
    .input(z.object({ id: idSchema }))
    .query(async ({ ctx, input }) => {
      const { item, list } = await requireItemWithList(db, ctx, input.id);
      const [sessions, counts] = await Promise.all([
        loadLinkedSessions(db, ctx.user.id, list.organization_id, [item.id]),
        countListItems(db, ctx.user.id, list.id),
      ]);
      return {
        ...serializeItem(item, sessions.get(item.id) ?? []),
        list: serializeList(list, counts.openCount, counts.totalCount),
      };
    }),

  create: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(z.object({ listId: idSchema, title: titleSchema, notes: notesSchema.optional() }))
    .mutation(async ({ ctx, input }) => {
      await requireListRow(db, ctx, input.listId);
      const row = await db.transaction(async tx => {
        await lockPositions(tx, ctx.user.id);
        const [first] = await tx
          .select({ position: min(todo_items.position) })
          .from(todo_items)
          .where(
            and(eq(todo_items.kilo_user_id, ctx.user.id), eq(todo_items.list_id, input.listId))
          );
        try {
          const [inserted] = await tx
            .insert(todo_items)
            .values({
              list_id: input.listId,
              kilo_user_id: ctx.user.id,
              title: input.title,
              notes: input.notes ?? null,
              position: positionBetween(null, first?.position ?? null),
            })
            .returning();
          if (!inserted) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'To-do creation failed',
            });
          }
          return inserted;
        } catch (error) {
          if (getPostgresErrorCode(error) === '23503') {
            throw notFound('List not found');
          }
          throw error;
        }
      });
      return serializeItem(row, []);
    }),

  update: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(
      z
        .object({
          id: idSchema,
          title: titleSchema.optional(),
          notes: notesSchema.optional(),
          done: z.boolean().optional(),
        })
        .refine(
          input =>
            input.title !== undefined || input.notes !== undefined || input.done !== undefined,
          { message: 'Provide at least one change' }
        )
    )
    .mutation(async ({ ctx, input }) => {
      const { item: existing, list } = await requireItemWithList(db, ctx, input.id);
      const [row] = await db
        .update(todo_items)
        .set({
          title: input.title,
          notes: input.notes,
          done_at:
            input.done === undefined
              ? undefined
              : input.done
                ? sql`coalesce(${todo_items.done_at}, now())`
                : null,
        })
        .where(
          and(
            eq(todo_items.kilo_user_id, ctx.user.id),
            eq(todo_items.id, input.id),
            eq(todo_items.list_id, existing.list_id)
          )
        )
        .returning();
      if (!row) throw notFound('To-do not found');
      const sessions = await loadLinkedSessions(db, ctx.user.id, list.organization_id, [row.id]);
      return serializeItem(row, sessions.get(row.id) ?? []);
    }),

  move: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(moveInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { item: authorized, list } = await requireItemWithList(db, ctx, input.id);
      if (input.beforeId == null && input.afterId == null) {
        const sessions = await loadLinkedSessions(db, ctx.user.id, list.organization_id, [
          authorized.id,
        ]);
        return serializeItem(authorized, sessions.get(authorized.id) ?? []);
      }
      const updated = await db.transaction(tx =>
        moveOrderedRow({
          tx,
          userId: ctx.user.id,
          table: todo_items,
          parentColumn: todo_items.list_id,
          authorized: { id: authorized.id, parent: authorized.list_id },
          beforeId: input.beforeId,
          afterId: input.afterId,
          notFoundMessage: 'To-do not found',
          parentCondition: parent => eq(todo_items.list_id, parent as string),
        })
      );
      const row = updated ?? authorized;
      const sessions = await loadLinkedSessions(db, ctx.user.id, list.organization_id, [row.id]);
      return serializeItem(row, sessions.get(row.id) ?? []);
    }),

  delete: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(z.object({ id: idSchema }))
    .mutation(async ({ ctx, input }) => {
      const { item: existing } = await requireItemWithList(db, ctx, input.id);
      const [row] = await db
        .delete(todo_items)
        .where(
          and(
            eq(todo_items.kilo_user_id, ctx.user.id),
            eq(todo_items.id, input.id),
            eq(todo_items.list_id, existing.list_id)
          )
        )
        .returning({ id: todo_items.id });
      if (!row) throw notFound('To-do not found');
      return { id: row.id };
    }),

  linkSession: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(z.object({ id: idSchema, sessionId: sessionIdSchema, origin: originSchema }))
    .mutation(async ({ ctx, input }) => {
      const { item, list } = await requireItemWithList(db, ctx, input.id);
      const [session] = await db
        .select({
          sessionId: cli_sessions_v2.session_id,
          organizationId: cli_sessions_v2.organization_id,
        })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
            eq(cli_sessions_v2.session_id, input.sessionId)
          )
        );
      if (!session || session.organizationId !== list.organization_id)
        throw notFound('Session not found');
      await db
        .insert(todo_item_sessions)
        .values({
          todo_item_id: item.id,
          session_id: session.sessionId,
          kilo_user_id: ctx.user.id,
          origin: input.origin,
        })
        .onConflictDoUpdate({
          target: [todo_item_sessions.session_id, todo_item_sessions.kilo_user_id],
          set: { todo_item_id: item.id, origin: input.origin, linked_at: sql`now()` },
          setWhere: ne(todo_item_sessions.todo_item_id, item.id),
        });
      const sessions = await loadLinkedSessions(db, ctx.user.id, list.organization_id, [item.id]);
      return serializeItem(item, sessions.get(item.id) ?? []);
    }),

  unlinkSession: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosWrite })
    .input(z.object({ id: idSchema, sessionId: sessionIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const { item, list } = await requireItemWithList(db, ctx, input.id);
      await db
        .delete(todo_item_sessions)
        .where(
          and(
            eq(todo_item_sessions.kilo_user_id, ctx.user.id),
            eq(todo_item_sessions.session_id, input.sessionId),
            eq(todo_item_sessions.todo_item_id, item.id)
          )
        );
      const sessions = await loadLinkedSessions(db, ctx.user.id, list.organization_id, [item.id]);
      return serializeItem(item, sessions.get(item.id) ?? []);
    }),

  forSession: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosRead })
    .input(z.object({ sessionId: sessionIdSchema }))
    .query(async ({ ctx, input }) => {
      const [row] = await db
        .select({
          id: todo_items.id,
          title: todo_items.title,
          listId: todo_lists.id,
          listName: todo_lists.name,
          organizationId: todo_lists.organization_id,
        })
        .from(todo_item_sessions)
        .innerJoin(
          todo_items,
          and(
            eq(todo_items.id, todo_item_sessions.todo_item_id),
            eq(todo_items.kilo_user_id, todo_item_sessions.kilo_user_id)
          )
        )
        .innerJoin(
          todo_lists,
          and(
            eq(todo_lists.id, todo_items.list_id),
            eq(todo_lists.kilo_user_id, todo_items.kilo_user_id)
          )
        )
        .innerJoin(
          cli_sessions_v2,
          and(
            eq(cli_sessions_v2.session_id, todo_item_sessions.session_id),
            eq(cli_sessions_v2.kilo_user_id, todo_item_sessions.kilo_user_id),
            sql`${cli_sessions_v2.organization_id} IS NOT DISTINCT FROM ${todo_lists.organization_id}`
          )
        )
        .where(
          and(
            eq(todo_item_sessions.kilo_user_id, ctx.user.id),
            eq(todo_item_sessions.session_id, input.sessionId)
          )
        );
      if (row) await assertTodoListTenant(ctx, row.organizationId);
      return row
        ? { id: row.id, title: row.title, listId: row.listId, listName: row.listName }
        : null;
    }),

  candidatesForSession: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.todosRead })
    .input(z.object({ sessionId: sessionIdSchema }))
    .query(async ({ ctx, input }) => {
      const [session] = await db
        .select({
          gitUrl: cli_sessions_v2.git_url,
          organizationId: cli_sessions_v2.organization_id,
        })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
            eq(cli_sessions_v2.session_id, input.sessionId)
          )
        );
      if (!session) throw notFound('Session not found');
      assertSignedOrganizationScope(ctx, session.organizationId ?? undefined);
      if (session.organizationId) {
        try {
          await ensureOrganizationAccess(ctx, session.organizationId);
        } catch (error) {
          if (error instanceof TRPCError && error.code === 'UNAUTHORIZED') return [];
          throw error;
        }
      }
      const organizationId = session.organizationId;
      const lists = await db
        .select({ id: todo_lists.id, gitUrl: todo_lists.git_url })
        .from(todo_lists)
        .where(and(listScopeCondition(ctx.user.id, organizationId), isNull(todo_lists.archived_at)))
        .orderBy(asc(todo_lists.position), asc(todo_lists.id));
      const sameRepoListIds: string[] = [];
      const otherListIds: string[] = [];
      for (const list of lists) {
        const sameRepo =
          session.gitUrl !== null &&
          list.gitUrl !== null &&
          sameGitProject(session.gitUrl, list.gitUrl);
        if (sameRepo) sameRepoListIds.push(list.id);
        else otherListIds.push(list.id);
      }
      const sameRepoRows = await selectOpenItemCandidates(
        ctx.user.id,
        organizationId,
        sameRepoListIds,
        CANDIDATES_LIMIT
      );
      const otherRows = await selectOpenItemCandidates(
        ctx.user.id,
        organizationId,
        otherListIds,
        CANDIDATES_LIMIT - sameRepoRows.length
      );
      return [
        ...sameRepoRows.map(row => ({ ...row, sameRepo: true })),
        ...otherRows.map(row => ({ ...row, sameRepo: false })),
      ];
    }),
});

export const todosRouter = createTRPCRouter({
  lists: listsRouter,
  items: itemsRouter,
});
