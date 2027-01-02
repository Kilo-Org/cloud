/* eslint-disable max-lines -- the list page, single summary, and row merging share one query and order contract */
/**
 * Everything about *many* chats: which ones there are, what to call them, what
 * order they come in, and how one is thrown away.
 *
 * None of it belongs to the harness SDK. Its store saves one conversation and
 * reads it back, and that is the whole of its job — a list, a title and a
 * delete are the app's, because only the app knows who is signed in, which
 * organization is paying, and what a person expects a screen to show.
 *
 * So this file reads across two owners on the one database: the `chats` table
 * the app owns (`src/lib/persist/schema.ts`), and the `sessions`, `turns` and
 * `parts` tables the SDK's SQLite store plugin owns. The join is the point of
 * the file, and it is why the SQL is here in one place and nowhere else.
 */
import { type Effort } from '@kilocode/harness-sdk';
import { z } from 'zod';

import { type ChatUsage, parseChatUsage } from './chat-usage';
import { effortOf } from './effort';
import { accountScopePrefix } from './scope';
import { DERIVED_CHAT_TEXT_SOURCE_WINDOW, derivedChatText } from './title';

/** The tool names the SDK's store writes for a session: a JSON array of names. */
const toolsSchema = z.array(z.string());

/** What SQLite takes as a bound value here. Chats hold text and numbers. */
type SqlValue = string | number;

/**
 * The part of an Expo database this file uses, so a test can supply one.
 *
 * These are the members taken from the `SQLiteDatabase` that
 * `encryptedDatabase()` hands back. `withTransactionSync` runs its work between
 * a `BEGIN` and a `COMMIT` of its own; `isInTransactionSync` says whether a unit
 * is already open, which is what this connection can be asked because the
 * harness SDK's store keeps the conversations here and holds units of its own
 * across awaits. Both are required, so a handle that cannot answer the question
 * fails to compile rather than turning the wait below into a no-op.
 */
export type ChatDatabase = {
  readonly getAllSync: <T>(source: string, params: SqlValue[]) => T[];
  readonly runSync: (source: string, params: SqlValue[]) => void;
  readonly withTransactionSync: (work: () => void) => void;
  readonly isInTransactionSync: () => boolean;
};

/** One row of the chat list. */
export type ChatSummary = {
  readonly sessionId: string;
  /** The model the conversation is on now, which a switch changes. */
  readonly model: string;
  /** The name the person gave it, else the first thing they said, else empty. */
  readonly title: string;
  /**
   * The newest thing said in the conversation, from either side. Two chats
   * opened from the same first message share a title, so the row shows this
   * beside it whenever the two differ.
   */
  readonly preview: string;
  readonly updatedAt: number;
};

type SummaryRow = {
  readonly row_id: number;
  readonly session_id: string;
  readonly model: string;
  /** The name the person gave the chat, and nothing else: null until they set one. */
  readonly stored_title: string | null;
  readonly title: string | null;
  readonly preview: string | null;
  readonly updated_at: number;
};

/** The default number of chat rows one list read returns. */
export const CHAT_PAGE_SIZE = 20;

/**
 * Where the next page continues: the keyset of the last row of this page.
 *
 * `updatedAt` is the chat's list order and `rowId` is SQLite's implicit
 * tie-breaker inside the existing `chats_scope_updated_at` index. Cursor
 * pagination keeps the read bounded to one page instead of scanning or sorting
 * every chat in the scope.
 */
export type ChatPageCursor = {
  readonly updatedAt: number;
  readonly rowId: number;
};

/** One chat row and the keyset cursor that places it in the list. */
export type ChatPageItem = ChatSummary & {
  readonly cursor: ChatPageCursor;
};

/** One bounded page of chats, newest first. */
type ChatPage = {
  readonly chats: readonly ChatPageItem[];
  /** Null once this page reached the end of the scope. */
  readonly nextCursor: ChatPageCursor | null;
};

type ChatPageOptions = {
  /** How many rows the page holds; one extra row may be read to detect more. */
  readonly pageSize?: number;
  readonly cursor?: ChatPageCursor | null;
};

/** One page slice in list order, with whether another row exists below it. */
type ChatPageSlice = {
  readonly chats: readonly ChatPageItem[];
  readonly hasMore: boolean;
};

/** Merged loaded rows and whether an older page still exists. */
type ChatPageRows = {
  readonly rows: readonly ChatPageItem[];
  readonly hasMore: boolean;
};

/**
 * The columns of a chat row, shared by the list and the single-chat read.
 *
 * The title is the name the person gave the chat, else the first thing they
 * said, read as a subquery rather than by loading every turn of every
 * conversation to draw one screen. Both subqueries are answered by the store's
 * own `(session_id, id)` indexes.
 *
 * A chat whose session the SDK never wrote — a create that failed half way —
 * is left out by the join rather than drawn as a row that opens onto nothing.
 */
const SUMMARY_SELECT = `
  select
    chats.rowid as row_id,
    chats.session_id,
    sessions.model,
    chats.updated_at,
    chats.title as stored_title,
    coalesce(chats.title, (
      select substr(parts.body, 1, ${DERIVED_CHAT_TEXT_SOURCE_WINDOW}) from parts
      join turns on parts.turn_id = turns.id
      where turns.session_id = chats.session_id
        and parts.session_id = chats.session_id
        and turns.role = 'user' and parts.kind = 'text'
      order by parts.id limit 1
    )) as title,
    (
      select substr(parts.body, 1, ${DERIVED_CHAT_TEXT_SOURCE_WINDOW}) from parts
      join turns on parts.turn_id = turns.id
      where turns.session_id = chats.session_id
        and parts.session_id = chats.session_id and parts.kind = 'text'
      order by parts.id desc limit 1
    ) as preview
  from chats
  join sessions on sessions.id = chats.session_id
`;

const FIRST_PAGE = `${SUMMARY_SELECT}
  where chats.scope = ?
  order by chats.updated_at desc, chats.rowid desc
  limit ?
`;

const NEXT_PAGE = `${SUMMARY_SELECT}
  where chats.scope = ?
    and (chats.updated_at < ? or (chats.updated_at = ? and chats.rowid < ?))
  order by chats.updated_at desc, chats.rowid desc
  limit ?
`;

const SUMMARY = `${SUMMARY_SELECT}
  where chats.session_id = ? and chats.scope = ?
  limit 1
`;

function summaryOfRow(row: SummaryRow): ChatPageItem {
  return {
    sessionId: row.session_id,
    model: row.model,
    // A name someone gave the chat is theirs and is shown as typed; the first
    // thing said stands in for a name, and that is a message body, so it is
    // reduced to one short line rather than handed to the header whole.
    title: row.stored_title ?? derivedChatText(row.title ?? ''),
    preview: derivedChatText(row.preview ?? ''),
    updatedAt: row.updated_at,
    cursor: { updatedAt: row.updated_at, rowId: row.row_id },
  };
}

/** Whether `a` is newer than `b` in the list order (descending updated_at, then rowid). */
function compareChatOrder(a: ChatPageItem, b: ChatPageItem): number {
  return b.cursor.updatedAt - a.cursor.updatedAt || b.cursor.rowId - a.cursor.rowId;
}

/**
 * Reads one bounded page of a scope in descending `(updated_at, rowid)` order.
 *
 * At most `pageSize + 1` rows are selected: the extra row only decides whether
 * another page exists, so an exact boundary does not produce an empty trailing
 * page. Chats without an SDK session are excluded by the join.
 */
export function listChatsPage(
  db: ChatDatabase,
  scope: string,
  options: ChatPageOptions = {}
): ChatPage {
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? CHAT_PAGE_SIZE));
  const cursor = options.cursor ?? null;
  const rows =
    cursor === null
      ? db.getAllSync<SummaryRow>(FIRST_PAGE, [scope, pageSize + 1])
      : db.getAllSync<SummaryRow>(NEXT_PAGE, [
          scope,
          cursor.updatedAt,
          cursor.updatedAt,
          cursor.rowId,
          pageSize + 1,
        ]);
  const hasMore = rows.length > pageSize;
  const kept = hasMore ? rows.slice(0, pageSize) : rows;
  const chats = kept.map(row => summaryOfRow(row));
  const last = chats.at(-1);
  return { chats, nextCursor: hasMore && last !== undefined ? last.cursor : null };
}

/** The first bounded page of a scope, newest first. */
export function listChats(db: ChatDatabase, scope: string): ChatSummary[] {
  return listChatsPage(db, scope).chats.map(({ cursor: _cursor, ...summary }) => summary);
}

/** One chat summary inside a scope, without reading the rest of the list. */
export function chatSummaryOf(
  db: ChatDatabase,
  scope: string,
  sessionId: string
): ChatPageItem | null {
  const [row] = db.getAllSync<SummaryRow>(SUMMARY, [sessionId, scope]);
  return row === undefined ? null : summaryOfRow(row);
}

/**
 * One chat's row, in the same shape the list draws, read through the chats
 * session lookup and the parts session index. Missing sessions and chats in
 * another scope answer null rather than another chat's row.
 */
export function summaryOfChat(
  db: ChatDatabase,
  scope: string,
  sessionId: string
): ChatSummary | null {
  const summary = chatSummaryOf(db, scope, sessionId);
  if (summary === null) {
    return null;
  }
  const { cursor: _cursor, ...row } = summary;
  return row;
}

/**
 * Merges a fresh first page over rows already loaded further down the list.
 *
 * Rows still in the first page are authoritative, rows that slid off the first
 * page because new chats arrived stay in place, and rows that are no longer in
 * the list order (deleted, moved, or otherwise stale) are dropped. When the
 * first page reached the end of the scope, nothing older can remain.
 */
export function mergeFirstPageRows(
  previous: readonly ChatPageItem[],
  previousHasMore: boolean,
  first: ChatPageSlice
): ChatPageRows {
  if (!first.hasMore) {
    return { rows: [...first.chats].sort(compareChatOrder), hasMore: false };
  }
  const lastFirst = first.chats.at(-1);
  if (lastFirst === undefined) {
    return { rows: [], hasMore: false };
  }
  const byId = new Map<string, ChatPageItem>();
  for (const row of previous) {
    if (compareChatOrder(row, lastFirst) >= 0) {
      byId.set(row.sessionId, row);
    }
  }
  for (const row of first.chats) {
    byId.set(row.sessionId, row);
  }
  const rows = [...byId.values()].sort(compareChatOrder);
  const hasOlder = rows.some(row => compareChatOrder(row, lastFirst) > 0);
  return { rows, hasMore: hasOlder ? previousHasMore : first.hasMore };
}

/** Appends a page below the rows already loaded, deduplicating by session. */
export function mergeAppendedPageRows(
  current: readonly ChatPageItem[],
  page: readonly ChatPageItem[]
): readonly ChatPageItem[] {
  const byId = new Map<string, ChatPageItem>();
  for (const row of current) {
    byId.set(row.sessionId, row);
  }
  for (const row of page) {
    byId.set(row.sessionId, row);
  }
  return [...byId.values()].sort(compareChatOrder);
}

/**
 * Reconciles affected summaries into loaded rows: a null summary removes the
 * row (deleted or moved off its session), otherwise a loaded row is replaced
 * and the list re-ordered so moves and timestamp changes stay consistent.
 */
export function reconcileChatRows(
  rows: readonly ChatPageItem[],
  updates: ReadonlyMap<string, ChatPageItem | null>
): { readonly rows: readonly ChatPageItem[]; readonly changed: boolean } {
  const byId = new Map(rows.map(row => [row.sessionId, row]));
  let changed = false;
  for (const [sessionId, summary] of updates) {
    if (summary === null) {
      if (byId.delete(sessionId)) {
        changed = true;
      }
    } else if (byId.has(sessionId)) {
      byId.set(sessionId, summary);
      changed = true;
    }
  }
  return changed
    ? { rows: [...byId.values()].sort(compareChatOrder), changed: true }
    : { rows, changed: false };
}

/** The scope a chat belongs to, or null when the chat is not one of ours. */
export function scopeOfChat(db: ChatDatabase, sessionId: string): string | null {
  const rows = db.getAllSync<{ scope: string }>('select scope from chats where session_id = ?', [
    sessionId,
  ]);
  return rows[0]?.scope ?? null;
}

/** The model a session was opened on, which the SDK's store holds. */
export function modelOfSession(db: ChatDatabase, sessionId: string): string | null {
  const rows = db.getAllSync<{ model: string }>('select model from sessions where id = ?', [
    sessionId,
  ]);
  return rows[0]?.model ?? null;
}

/** The effort a session was opened with, which the SDK's store holds. */
export function effortOfSession(db: ChatDatabase, sessionId: string): Effort | null {
  const rows = db.getAllSync<{ effort: string | null }>(
    'select effort from sessions where id = ?',
    [sessionId]
  );
  return effortOf(rows[0]?.effort);
}

/**
 * The tool names a session was opened with, which the SDK's store holds.
 *
 * A session freezes its tools, so this is what the live session still offers.
 * Comparing it with the names the switches name now is how a chat already on
 * them is told from one that has to move: rewriting a session that changed
 * nothing would churn it for no reason. A session the store never wrote, or one
 * stored without tools, answers null and the caller moves rather than assuming.
 */
export function toolsOfSession(db: ChatDatabase, sessionId: string): readonly string[] | null {
  const rows = db.getAllSync<{ tools: string | null }>('select tools from sessions where id = ?', [
    sessionId,
  ]);
  const stored = rows[0]?.tools;
  if (stored === null || stored === undefined) {
    return null;
  }
  try {
    /* A column this app does not own: the SDK's store writes it, and another
       build or a crash can leave it holding something else. */
    const names = toolsSchema.safeParse(JSON.parse(stored));
    return names.success ? names.data : null;
  } catch {
    return null;
  }
}

/**
 * What the details sheet reads of a chat besides its turns.
 *
 * `prompted` and `effort` are the SDK's: what the last call put in front of the
 * model, and the effort the session was opened with. The rest is the app's.
 */
export type ChatRecord = {
  /** Null for a chat started before this was kept; its usage misses the earlier answers. */
  readonly createdAt: number | null;
  readonly updatedAt: number | null;
  readonly usage: ChatUsage;
  readonly prompted: number;
  readonly effort: string | null;
};

export const NO_RECORD: ChatRecord = {
  createdAt: null,
  updatedAt: null,
  usage: {},
  prompted: 0,
  effort: null,
};

type RecordRow = {
  readonly created_at: number | null;
  readonly updated_at: number;
  readonly usage: string | null;
  readonly prompted: number | null;
  readonly effort: string | null;
};

export function recordOfChat(db: ChatDatabase, sessionId: string): ChatRecord {
  const [row] = db.getAllSync<RecordRow>(
    'select chats.created_at, chats.updated_at, chats.usage, sessions.prompted, sessions.effort ' +
      'from chats left join sessions on sessions.id = chats.session_id where chats.session_id = ?',
    [sessionId]
  );
  if (row === undefined) {
    return NO_RECORD;
  }
  return {
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    usage: parseChatUsage(row.usage),
    prompted: row.prompted ?? 0,
    effort: row.effort,
  };
}

/** Writes what the chat has used so far, which a reopened chat reads back. */
export function recordUsage(db: ChatDatabase, sessionId: string, usage: ChatUsage): void {
  db.runSync('update chats set usage = ? where session_id = ?', [JSON.stringify(usage), sessionId]);
}

/** Records a chat, so the list has it. A new chat's usage is counted from its first answer. */
export function rememberChat(
  db: ChatDatabase,
  chat: { readonly sessionId: string; readonly scope: string; readonly at: number }
): void {
  db.runSync(
    'insert into chats (session_id, scope, updated_at, created_at, usage) values (?, ?, ?, ?, ?) ' +
      'on conflict (session_id) do update set updated_at = excluded.updated_at',
    [chat.sessionId, chat.scope, chat.at, chat.at, '{}']
  );
}

/** Moves a chat to the top of the list. Called when something is said in it. */
export function touchChat(db: ChatDatabase, sessionId: string, at: number): void {
  db.runSync('update chats set updated_at = ? where session_id = ?', [at, sessionId]);
}

/**
 * Moves a chat onto another session, keeping its place in the list.
 *
 * Switching models is what moves one: the harness copies the conversation onto
 * a session opened on the other model, and the chat the person is looking at is
 * now that session. The row is updated rather than added to, so one
 * conversation stays one row.
 */
export function moveChat(
  db: ChatDatabase,
  move: { readonly from: string; readonly to: string; readonly at: number }
): void {
  db.runSync('update chats set session_id = ?, updated_at = ? where session_id = ?', [
    move.to,
    move.at,
    move.from,
  ]);
}

/** The longest name a chat takes, the same limit a session title has. */
export const CHAT_TITLE_MAX_LENGTH = 200;

/**
 * Names a chat. The name lives on the row, so a model switch, which moves the
 * row onto another session, keeps it.
 */
export function renameChat(db: ChatDatabase, sessionId: string, title: string): void {
  db.runSync('update chats set title = ? where session_id = ?', [title, sessionId]);
}

/**
 * Deletes a session's conversation rows.
 *
 * Children first: the store runs with foreign keys on, so a session deleted out
 * from under its own turns is refused. The caller owns the transaction, so a
 * half delete can neither commit nor leave turns nothing can reach.
 */
function deleteSessionRows(db: ChatDatabase, sessionId: string): void {
  db.runSync('delete from parts where session_id = ?', [sessionId]);
  db.runSync('delete from turns where session_id = ?', [sessionId]);
  db.runSync('delete from sessions where id = ?', [sessionId]);
}

/**
 * How long a delete or wipe lets the store finish a unit it left open, in
 * milliseconds.
 *
 * That unit belongs to a write whose answer was interrupted: its promise chain
 * keeps running and reaches its own `COMMIT` or `ROLLBACK` on the next turns of
 * the loop. A delete or sign-out happens once, so waiting is free; a store
 * locked past this bound is a database that is not finishing anything, and the
 * call throws rather than deleting inside a unit it does not own.
 */
const STORE_UNIT_WAIT_MS = 5_000;

/** One turn of the loop, which is what lets an interrupted write reach its end. */
const turn = (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(resolve, 0);
  return promise;
};

/**
 * Runs work in a transaction of its own once no unit is open on this
 * connection, or throws when the store is still inside one after the wait.
 *
 * The SDK store keeps its conversations on this same connection and holds a
 * unit across awaits. Starting a nested `BEGIN` would make expo-sqlite roll
 * back that outer write, so the work waits for it to close before it begins.
 * The transaction starts in the same turn that observes the connection idle,
 * leaving no window for another write to open a unit in between.
 */
async function inOwnUnit(db: ChatDatabase, refusal: string, work: () => void): Promise<void> {
  const until = Date.now() + STORE_UNIT_WAIT_MS;
  while (db.isInTransactionSync() && Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop -- each turn lets the write that holds the unit run on
    await turn();
  }
  if (db.isInTransactionSync()) {
    throw new Error(refusal);
  }
  db.withTransactionSync(work);
}

/**
 * Forgets the conversation the SDK holds under one session.
 *
 * All three deletes run in one transaction of their own, after any store unit
 * closes, so a refused statement rolls the whole conversation back instead of
 * leaving orphans behind.
 */
export async function forgetSession(db: ChatDatabase, sessionId: string): Promise<void> {
  await inOwnUnit(db, 'the store did not finish its write, so the session was not deleted', () => {
    deleteSessionRows(db, sessionId);
  });
}

/**
 * Forgets a chat: the row that lists it, and the conversation under it.
 *
 * The list row and all three conversation tables are deleted in one
 * transaction of their own, after any store unit closes, so the row never
 * points at a conversation that is already gone.
 */
export async function deleteChat(db: ChatDatabase, sessionId: string): Promise<void> {
  await inOwnUnit(db, 'the store did not finish its write, so the chat was not deleted', () => {
    deleteSessionRows(db, sessionId);
    db.runSync('delete from chats where session_id = ?', [sessionId]);
  });
}

/**
 * Forgets every chat of one account, which is what signing out does.
 *
 * A conversation is the most personal thing this app keeps on the device, so it
 * goes when the account does rather than waiting for the next person to sign in
 * under the same install. An account with several organizations has a scope for
 * each, so this takes the account rather than one scope.
 *
 * An unknown account wipes the lot, because privacy wins over keeping someone
 * else's chats through a sign-out that could not name them.
 *
 * The identifiers are answered back so the settings kept beside each chat — the
 * per-chat MCP preference — go with the rows rather than being left behind for
 * a session that no longer exists.
 *
 * One transaction of its own, and one statement per table rather than one delete
 * per chat: signing out must not block the thread in proportion to how much
 * history the account has, and a refusal halfway through must not leave the list
 * pointing at conversations whose turns are already gone. Rolled back, the whole
 * account is still there and the next sign-out retries it.
 *
 * The unit is this call's own because the rows have to be gone from the file,
 * not only from this connection's view: a delete joined to the SDK store's unit
 * would live or die with that write. That store keeps the conversations here and
 * holds a unit across awaits, so the wipe waits for it to close first — an
 * interrupted answer leaves one standing, and its own chain finishes it.
 *
 * The identifiers are read inside that unit, not before the wait: a chat started
 * while the store was finishing its write would otherwise be deleted by the
 * subquery and missing from the answer, which leaves its pending question and
 * its settings behind for a session that no longer exists.
 */
export async function wipeChats(
  db: ChatDatabase,
  userId: string | null
): Promise<readonly string[]> {
  const prefix = userId === null ? null : accountScopePrefix(userId);
  const account =
    prefix === null
      ? { where: '', args: [] as SqlValue[] }
      : {
          where: 'where substr(scope, 1, length(?)) = ?',
          args: [prefix, prefix] as SqlValue[],
        };
  const owned = `(select session_id from chats ${account.where})`;
  let stored: readonly string[] = [];
  await inOwnUnit(db, 'the store did not finish its write, so the chats were not wiped', () => {
    stored = db
      .getAllSync<{ session_id: string }>(
        `select session_id from chats ${account.where}`,
        account.args
      )
      .map(row => row.session_id);
    db.runSync(`delete from parts where session_id in ${owned}`, account.args);
    db.runSync(`delete from turns where session_id in ${owned}`, account.args);
    db.runSync(`delete from sessions where id in ${owned}`, account.args);
    db.runSync(`delete from chats ${account.where}`, account.args);
  });
  return stored;
}
