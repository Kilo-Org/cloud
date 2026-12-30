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
  readonly session_id: string;
  readonly model: string;
  /** The name the person gave the chat, and nothing else: null until they set one. */
  readonly stored_title: string | null;
  readonly title: string | null;
  readonly preview: string | null;
  readonly updated_at: number;
};

/**
 * The list, newest first.
 *
 * The title is the name the person gave the chat, else the first thing they
 * said, read as a subquery rather than by loading every turn of every
 * conversation to draw one screen. Both subqueries are answered by the store's
 * own `(session_id, id)` indexes.
 *
 * A chat whose session the SDK never wrote — a create that failed half way —
 * is left out by the join rather than drawn as a row that opens onto nothing.
 */
const LIST = `
  select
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
  where chats.scope = ?
  order by chats.updated_at desc
`;

export function listChats(db: ChatDatabase, scope: string): ChatSummary[] {
  return db.getAllSync<SummaryRow>(LIST, [scope]).map(row => ({
    sessionId: row.session_id,
    model: row.model,
    // A name someone gave the chat is theirs and is shown as typed; the first
    // thing said stands in for a name, and that is a message body, so it is
    // reduced to one short line rather than handed to the header whole.
    title: row.stored_title ?? derivedChatText(row.title ?? ''),
    preview: derivedChatText(row.preview ?? ''),
    updatedAt: row.updated_at,
  }));
}

/** What one chat's header needs of its row, without the rest of the list. */
export type ChatSummaryTitle = {
  readonly sessionId: string;
  /** The name the person gave it, else the first thing they said, else empty. */
  readonly title: string;
};

type TitleRow = {
  readonly session_id: string;
  /** The name the person gave the chat, and nothing else: null until they set one. */
  readonly stored_title: string | null;
  readonly title: string | null;
};

/**
 * One chat of a scope, titled the same way the list titles its rows.
 *
 * The screen showing a conversation needs only its own name and whether it has
 * a row, not every chat in the scope: both predicates run on the primary key,
 * the sessions join is kept so a session the SDK never wrote is absent, and
 * only the stored or first user title is read, never a preview.
 */
const SUMMARY = `
  select
    chats.session_id,
    chats.title as stored_title,
    coalesce(chats.title, (
      select substr(parts.body, 1, ${DERIVED_CHAT_TEXT_SOURCE_WINDOW}) from parts
      join turns on parts.turn_id = turns.id
      where turns.session_id = chats.session_id
        and parts.session_id = chats.session_id
        and turns.role = 'user' and parts.kind = 'text'
      order by parts.id limit 1
    )) as title
  from chats
  join sessions on sessions.id = chats.session_id
  where chats.scope = ? and chats.session_id = ?
`;

export function summaryOfChat(
  db: ChatDatabase,
  scope: string,
  sessionId: string
): ChatSummaryTitle | null {
  const [row] = db.getAllSync<TitleRow>(SUMMARY, [scope, sessionId]);
  if (row === undefined) {
    return null;
  }
  return {
    sessionId: row.session_id,
    // A name someone gave the chat is shown as typed; a derived one is reduced
    // to one short line the same way the list reduces it.
    title: row.stored_title ?? derivedChatText(row.title ?? ''),
  };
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
 * Forgets the conversation the SDK holds under one session.
 *
 * Children first: the store runs with foreign keys on, so a session deleted out
 * from under its own turns is refused. Half a delete would leave turns nothing
 * can reach and nothing can remove.
 */
export function forgetSession(db: ChatDatabase, sessionId: string): void {
  db.runSync('delete from parts where session_id = ?', [sessionId]);
  db.runSync('delete from turns where session_id = ?', [sessionId]);
  db.runSync('delete from sessions where id = ?', [sessionId]);
}

/** Forgets a chat: the row that lists it, and the conversation under it. */
export function deleteChat(db: ChatDatabase, sessionId: string): void {
  forgetSession(db, sessionId);
  db.runSync('delete from chats where session_id = ?', [sessionId]);
}

/**
 * How long the wipe lets the store finish a unit it left open, in milliseconds.
 *
 * That unit belongs to a write whose answer was interrupted: its promise chain
 * keeps running and reaches its own `COMMIT` or `ROLLBACK` on the next turns of
 * the loop. A sign-out happens once, so waiting is free; a store locked past
 * this bound is a database that is not finishing anything, and the wipe throws
 * rather than deleting inside a unit it does not own.
 */
const STORE_UNIT_WAIT_MS = 5_000;

/** One turn of the loop, which is what lets an interrupted write reach its end. */
const turn = (): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(resolve, 0);
  return promise;
};

/**
 * Answers once no unit is open on this connection, or throws when the store is
 * still inside one after the wait.
 */
async function ownUnit(db: ChatDatabase): Promise<void> {
  const until = Date.now() + STORE_UNIT_WAIT_MS;
  while (db.isInTransactionSync() && Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop -- each turn lets the write that holds the unit run on
    await turn();
  }
  if (db.isInTransactionSync()) {
    throw new Error('the store did not finish its write, so the chats were not wiped');
  }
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
  await ownUnit(db);
  const owned = `(select session_id from chats ${account.where})`;
  let stored: readonly string[] = [];
  db.withTransactionSync(() => {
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
