/* eslint-disable max-lines -- this suite pins the list, the move, the record and both deletes against the real migrations of the two schemas the store spans, so it grows a case at a time and a smaller split would separate each case from the fixtures it needs. */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { SessionStore, type Turn } from '@kilocode/harness-sdk';
import { layerNodeStore } from '@kilocode/harness-sdk/plugins/store/node';
import { Effect } from 'effect';
import { monotonicFactory } from 'ulid';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CHAT_PAGE_SIZE,
  type ChatDatabase,
  type ChatPageCursor,
  chatSummaryOf,
  deleteChat,
  forgetSession,
  listChats,
  listChatsPage,
  mergeAppendedPageRows,
  mergeFirstPageRows,
  moveChat,
  NO_RECORD,
  reconcileChatRows,
  recordOfChat,
  recordUsage,
  rememberChat,
  renameChat,
  scopeOfChat,
  summaryOfChat,
  toolsOfSession,
  wipeChats,
} from './store';
import { chatPlaceOf } from './scope';
import { DERIVED_CHAT_TEXT_MAX_LENGTH, DERIVED_CHAT_TEXT_SOURCE_WINDOW } from './title';
import type * as TitleModule from './title';

const derivedCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('./title', async importOriginal => {
  const actual = await importOriginal<typeof TitleModule>();
  return {
    ...actual,
    derivedChatText: (text: string) => {
      derivedCalls.count += 1;
      return actual.derivedChatText(text);
    },
  };
});

/**
 * The list and the delete run against the real schema of both owners: the SDK's
 * store plugin creates its own tables, and the app's `chats` table comes from
 * the migration the app ships. Neither is restated here, so a schema that moves
 * breaks this suite rather than passing against a copy that no longer matches.
 */

const CHATS = [
  '0001_safe_hellfire_club.sql',
  '0002_majestic_old_lace.sql',
  '0003_quick_chat_titles.sql',
]
  .map(file => readFileSync(new URL(`../../../drizzle/${file}`, import.meta.url), 'utf8'))
  .join('--> statement-breakpoint');

const chatDatabase = (database: DatabaseSync): ChatDatabase => {
  const db: ChatDatabase = {
    getAllSync: <T>(source: string, params: (string | number)[]) =>
      database.prepare(source).all(...params) as T[],
    runSync: (source: string, params: (string | number)[]) => {
      database.prepare(source).run(...params);
    },
    withTransactionSync: (work: () => void) => {
      database.exec('begin');
      try {
        work();
        database.exec('commit');
      } catch (error) {
        database.exec('rollback');
        throw error;
      }
    },
    isInTransactionSync: () => database.isTransaction,
  };
  return db;
};

/**
 * The same database with a `runSync` a test can count and refuse at a chosen
 * statement. A transaction wraps its own statements, so a refusal rolls back
 * everything that transaction deleted.
 */
const watchedDatabase = (database: DatabaseSync, refuseAt?: number) => {
  const counts = { statements: [] as string[], transactions: 0, reads: [] as number[] };
  const plain = chatDatabase(database);
  const db: ChatDatabase = {
    ...plain,
    getAllSync: <T>(source: string, params: (string | number)[]) => {
      /* The transaction count at the moment of the read, so a test can tell
         whether the ids were read inside the unit that deletes them. */
      counts.reads.push(counts.transactions);
      return plain.getAllSync<T>(source, params);
    },
    runSync: (source: string, params: (string | number)[]) => {
      counts.statements.push(source);
      if (counts.statements.length === refuseAt) {
        throw new Error('the database refused the statement');
      }
      plain.runSync(source, params);
    },
    withTransactionSync: (work: () => void) => {
      counts.transactions += 1;
      plain.withTransactionSync(work);
    },
  };
  return { db, counts };
};

/**
 * The same database with its reads recorded, so a test can ask SQLite how it
 * would run the statement the store actually built rather than a copy.
 */
const recordingDatabase = (database: DatabaseSync) => {
  const plain = chatDatabase(database);
  const queries: { readonly source: string; readonly params: (string | number)[] }[] = [];
  const rowCounts: number[] = [];
  const db: ChatDatabase = {
    ...plain,
    getAllSync: <T>(source: string, params: (string | number)[]) => {
      queries.push({ source, params });
      const rows = plain.getAllSync<T>(source, params);
      rowCounts.push(rows.length);
      return rows;
    },
  };
  return { db, queries, rowCounts };
};

/**
 * How many rows one of the store's count queries answers, read back as a number.
 */
const tally = (source: string): number => db.getAllSync<{ n: number }>(source, [])[0]?.n ?? 0;

/**
 * Part ids order by insertion in the store's own schema — an id is a ULID — and
 * both the title and the preview subqueries read them in that order. The fixture
 * ids therefore have to be monotonic rather than merely unique.
 */
const nextId = monotonicFactory();

const said = (sessionId: string, role: Turn['role'], body: string): Turn => ({
  id: nextId(),
  sessionId,
  role,
  parts: [{ id: nextId(), kind: 'text', body }],
});

let database = new DatabaseSync(':memory:');
let db: ChatDatabase = chatDatabase(database);

/** Writes a session and one exchange through the SDK, as the app does. */
const conversation = (sessionId: string, model: string, question: string) =>
  Effect.gen(function* conversing() {
    const store = yield* SessionStore;
    yield* store.create({ id: sessionId, system: 'be brief', model });
    yield* store.append({
      sessionId,
      turns: [said(sessionId, 'user', question), said(sessionId, 'assistant', 'ok')],
      prompted: 10,
    });
    yield* store.flush();
  });

const write = async (work: Effect.Effect<void, unknown, SessionStore>) => {
  await Effect.runPromise(Effect.provide(work, layerNodeStore(database)) as Effect.Effect<void>);
};

beforeEach(async () => {
  derivedCalls.count = 0;
  database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  for (const statement of CHATS.split('--> statement-breakpoint')) {
    database.exec(statement);
  }
  db = chatDatabase(database);
  // Opening the store is what creates its tables, and the list reads them even
  // when this test writes no conversation of its own.
  await write(Effect.void);
});

describe('listChats', () => {
  it('lists one scope newest first, titled by the first thing the user said', async () => {
    await write(conversation('s1', 'kilo/one', 'what is a monad'));
    await write(conversation('s2', 'kilo/two', 'and a functor'));
    await write(conversation('s3', 'kilo/one', 'not yours'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    rememberChat(db, { sessionId: 's2', scope: 'me:personal', at: 200 });
    rememberChat(db, { sessionId: 's3', scope: 'me:acme', at: 300 });

    expect(listChats(db, 'me:personal')).toEqual([
      { sessionId: 's2', model: 'kilo/two', title: 'and a functor', preview: 'ok', updatedAt: 200 },
      {
        sessionId: 's1',
        model: 'kilo/one',
        title: 'what is a monad',
        preview: 'ok',
        updatedAt: 100,
      },
    ]);
  });

  it('leaves out a chat whose session was never written', () => {
    rememberChat(db, { sessionId: 'ghost', scope: 'me:personal', at: 100 });

    expect(listChats(db, 'me:personal')).toEqual([]);
  });

  it('gives an empty title to a chat nothing was said in', async () => {
    await write(
      Effect.gen(function* opening() {
        const store = yield* SessionStore;
        yield* store.create({ id: 'fresh', system: 'be brief', model: 'kilo/one' });
        yield* store.flush();
      })
    );
    rememberChat(db, { sessionId: 'fresh', scope: 'me:personal', at: 1 });

    expect(listChats(db, 'me:personal')[0]?.title).toBe('');
  });

  it('reduces a long first message to one short line for the title and the preview', async () => {
    const long = `${'tell me about the composer '.repeat(200)}\nand then some`;
    await write(
      Effect.gen(function* conversing() {
        const store = yield* SessionStore;
        yield* store.create({ id: 'long', system: 'be brief', model: 'kilo/one' });
        yield* store.append({
          sessionId: 'long',
          turns: [said('long', 'user', long)],
          prompted: 10,
        });
        yield* store.flush();
      })
    );
    rememberChat(db, { sessionId: 'long', scope: 'me:personal', at: 1 });

    const [row] = listChats(db, 'me:personal');
    expect(row?.title).toHaveLength(DERIVED_CHAT_TEXT_MAX_LENGTH);
    expect(row?.title.endsWith('…')).toBe(true);
    expect(row?.title.startsWith('tell me about the composer')).toBe(true);
    expect(row?.preview).toBe(row?.title);
  });

  it('reads only the derived-text window of the first and latest bodies', async () => {
    const codePointLength = (value: string): number => value.match(/[\s\S]/gu)?.length ?? 0;
    const first = `first ascii ${'ascii '.repeat(1000)}`;
    const latest = `latest astral ${'🚀'.repeat(5000)}`;
    await write(
      Effect.gen(function* conversing() {
        const store = yield* SessionStore;
        yield* store.create({ id: 'bounded', system: 'be brief', model: 'kilo/one' });
        yield* store.append({
          sessionId: 'bounded',
          turns: [said('bounded', 'user', first), said('bounded', 'assistant', latest)],
          prompted: 10,
        });
        yield* store.flush();
      })
    );
    rememberChat(db, { sessionId: 'bounded', scope: 'me:personal', at: 1 });

    const plain = chatDatabase(database);
    const rows: { readonly title: string | null; readonly preview: string | null }[] = [];
    const recording: ChatDatabase = {
      ...plain,
      getAllSync: <T>(source: string, params: (string | number)[]) => {
        const result = plain.getAllSync<T>(source, params);
        rows.push(
          ...(result as unknown as {
            readonly title: string | null;
            readonly preview: string | null;
          }[])
        );
        return result;
      },
    };

    const [row] = listChats(recording, 'me:personal');
    expect(rows).toHaveLength(1);
    const [stored] = rows;
    expect(stored).toBeDefined();
    expect(codePointLength(stored?.title ?? '')).toBe(
      Math.min(DERIVED_CHAT_TEXT_SOURCE_WINDOW, codePointLength(first))
    );
    expect(codePointLength(stored?.preview ?? '')).toBe(
      Math.min(DERIVED_CHAT_TEXT_SOURCE_WINDOW, codePointLength(latest))
    );
    expect(stored?.preview?.endsWith('🚀')).toBe(true);
    expect(row?.title).toHaveLength(DERIVED_CHAT_TEXT_MAX_LENGTH);
    expect(row?.title.startsWith('first ascii')).toBe(true);
    expect(row?.title.endsWith('…')).toBe(true);
    expect(codePointLength(row?.preview ?? '')).toBe(DERIVED_CHAT_TEXT_MAX_LENGTH);
    expect(row?.preview.startsWith('latest astral 🚀')).toBe(true);
    expect(row?.preview.endsWith('…')).toBe(true);
  });

  it('shows a name the person gave a long chat exactly as it was typed', async () => {
    const long = 'tell me about the composer '.repeat(200);
    await write(conversation('named', 'kilo/one', long));
    rememberChat(db, { sessionId: 'named', scope: 'me:personal', at: 1 });
    renameChat(db, 'named', '  Composer notes  ');

    expect(listChats(db, 'me:personal')[0]?.title).toBe('  Composer notes  ');
  });

  it('answers both subqueries from the parts session index without scanning or sorting', () => {
    const recording = recordingDatabase(database);
    listChats(recording.db, 'me:personal');

    expect(recording.queries).toHaveLength(1);
    const query = recording.queries[0];
    if (!query) {
      throw new Error('the list did not query the database');
    }
    const details = database
      .prepare(`EXPLAIN QUERY PLAN ${query.source}`)
      .all(...query.params)
      .map(row => String(row.detail));
    expect(details.filter(detail => detail.includes('parts'))).toEqual([
      'SEARCH parts USING INDEX parts_session_id_id (session_id=?)',
      'SEARCH parts USING INDEX parts_session_id_id (session_id=?)',
    ]);
    expect(details.some(detail => detail.includes('SCAN parts'))).toBe(false);
    expect(details.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
  });

  it('reads only one bounded page of a large scope and derives bounded labels', () => {
    for (let index = 0; index < 25; index += 1) {
      const sessionId = `bulk-${String(index).padStart(2, '0')}`;
      database
        .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
        .run(sessionId, 'be brief', 'kilo/one');
      database
        .prepare('insert into turns (id, session_id, role) values (?, ?, ?)')
        .run(`${sessionId}-t0`, sessionId, 'user');
      database
        .prepare('insert into turns (id, session_id, role) values (?, ?, ?)')
        .run(`${sessionId}-t1`, sessionId, 'assistant');
      database
        .prepare('insert into parts (id, turn_id, session_id, kind, body) values (?, ?, ?, ?, ?)')
        .run(`${sessionId}-p0`, `${sessionId}-t0`, sessionId, 'text', `question ${index}`);
      database
        .prepare('insert into parts (id, turn_id, session_id, kind, body) values (?, ?, ?, ?, ?)')
        .run(`${sessionId}-p1`, `${sessionId}-t1`, sessionId, 'text', 'answer');
      rememberChat(db, { sessionId, scope: 'me:personal', at: index + 1 });
    }
    const plain = chatDatabase(database);
    const readRows: number[] = [];
    const counting: ChatDatabase = {
      ...plain,
      getAllSync: <T>(source: string, params: (string | number)[]) => {
        const rows = plain.getAllSync<T>(source, params);
        readRows.push(rows.length);
        return rows;
      },
    };

    derivedCalls.count = 0;
    const page = listChatsPage(counting, 'me:personal');
    expect(page.chats).toHaveLength(CHAT_PAGE_SIZE);
    expect(page.nextCursor).not.toBeNull();
    expect(readRows).toEqual([CHAT_PAGE_SIZE + 1]);
    expect(derivedCalls.count).toBeLessThanOrEqual(page.chats.length * 2);

    derivedCalls.count = 0;
    readRows.length = 0;
    const first = listChats(counting, 'me:personal');
    expect(first).toHaveLength(CHAT_PAGE_SIZE);
    expect(readRows).toEqual([CHAT_PAGE_SIZE + 1]);
    expect(derivedCalls.count).toBeLessThanOrEqual(first.length * 2);
  });

  it('walks every page through the keyset cursor without duplicates', () => {
    for (let index = 1; index <= 7; index += 1) {
      const sessionId = `page-${index}`;
      database
        .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
        .run(sessionId, 'be brief', 'kilo/one');
      rememberChat(db, { sessionId, scope: 'me:personal', at: index * 10 });
    }
    const seen: string[] = [];
    let cursor: ChatPageCursor | null = null;
    let pages = 0;
    do {
      const page = listChatsPage(db, 'me:personal', { pageSize: 3, cursor });
      expect(page.chats.length).toBeLessThanOrEqual(3);
      seen.push(...page.chats.map(row => row.sessionId));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);

    expect(pages).toBe(3);
    expect(seen).toEqual(['page-7', 'page-6', 'page-5', 'page-4', 'page-3', 'page-2', 'page-1']);
  });

  it('keeps every equal-timestamp chat reachable across page boundaries', () => {
    for (let index = 1; index <= 6; index += 1) {
      const sessionId = `tie-${index}`;
      database
        .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
        .run(sessionId, 'be brief', 'kilo/one');
      rememberChat(db, { sessionId, scope: 'me:personal', at: 100 });
    }
    const seen: string[] = [];
    let cursor: ChatPageCursor | null = null;
    let pages = 0;
    do {
      const page = listChatsPage(db, 'me:personal', { pageSize: 2, cursor });
      expect(page.chats).toHaveLength(2);
      seen.push(...page.chats.map(row => row.sessionId));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);

    expect(pages).toBe(3);
    expect(seen).toEqual(['tie-6', 'tie-5', 'tie-4', 'tie-3', 'tie-2', 'tie-1']);
  });

  it('answers no trailing page at an exact boundary and answers empty for an empty scope', () => {
    expect(listChatsPage(db, 'me:personal', { pageSize: 2 })).toEqual({
      chats: [],
      nextCursor: null,
    });
    for (let index = 1; index <= 4; index += 1) {
      const sessionId = `exact-${index}`;
      database
        .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
        .run(sessionId, 'be brief', 'kilo/one');
      rememberChat(db, { sessionId, scope: 'me:personal', at: index });
    }
    const first = listChatsPage(db, 'me:personal', { pageSize: 2 });
    expect(first.chats.map(row => row.sessionId)).toEqual(['exact-4', 'exact-3']);
    expect(first.nextCursor).not.toBeNull();
    const second = listChatsPage(db, 'me:personal', {
      pageSize: 2,
      cursor: first.nextCursor,
    });
    expect(second.chats.map(row => row.sessionId)).toEqual(['exact-2', 'exact-1']);
    expect(second.nextCursor).toBeNull();
  });

  it('excludes ghost chats while still reaching older real chats on the next page', () => {
    const seed = (sessionId: string, at: number, real: boolean) => {
      if (real) {
        database
          .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
          .run(sessionId, 'be brief', 'kilo/one');
      }
      rememberChat(db, { sessionId, scope: 'me:personal', at });
    };
    seed('real-new', 50, true);
    seed('ghost-new', 40, false);
    seed('real-mid', 30, true);
    seed('ghost-mid', 20, false);
    seed('real-old', 10, true);
    seed('ghost-only', 60, false);

    const seen: string[] = [];
    let cursor: ChatPageCursor | null = null;
    do {
      const page = listChatsPage(db, 'me:personal', { pageSize: 1, cursor });
      seen.push(...page.chats.map(row => row.sessionId));
      cursor = page.nextCursor;
    } while (cursor !== null && seen.length < 10);

    expect(seen).toEqual(['real-new', 'real-mid', 'real-old']);
    expect(cursor).toBeNull();
  });

  it('isolates pages by scope and keeps the plan on the scope index without sorting', () => {
    const seed = (sessionId: string, scope: string, at: number) => {
      database
        .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
        .run(sessionId, 'be brief', 'kilo/one');
      rememberChat(db, { sessionId, scope, at });
    };
    seed('mine-new', 'me:personal', 30);
    seed('theirs-new', 'you:personal', 25);
    seed('mine-old', 'me:personal', 10);
    seed('theirs-old', 'you:personal', 5);
    seed('mine-other-org', 'me:acme', 40);

    const recording = recordingDatabase(database);
    const first = listChatsPage(recording.db, 'me:personal', { pageSize: 1 });
    expect(first.chats.map(row => row.sessionId)).toEqual(['mine-new']);
    const second = listChatsPage(recording.db, 'me:personal', {
      pageSize: 1,
      cursor: first.nextCursor,
    });
    expect(second.chats.map(row => row.sessionId)).toEqual(['mine-old']);
    expect(second.nextCursor).toBeNull();

    expect(recording.queries).toHaveLength(2);
    for (const query of recording.queries) {
      const details = database
        .prepare(`EXPLAIN QUERY PLAN ${query.source}`)
        .all(...query.params)
        .map(row => String(row.detail));
      expect(
        details.some(detail => detail.includes('SEARCH chats USING INDEX chats_scope_updated_at'))
      ).toBe(true);
      expect(details.some(detail => detail.includes('SCAN chats'))).toBe(false);
      expect(details.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
      expect(details.some(detail => detail.includes('SCAN parts'))).toBe(false);
    }
  });

  it('reconciles a refreshed first page without dropping loaded older rows', () => {
    for (let index = 1; index <= 4; index += 1) {
      const sessionId = `merge-${index}`;
      database
        .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
        .run(sessionId, 'be brief', 'kilo/one');
      rememberChat(db, { sessionId, scope: 'me:personal', at: index * 10 });
    }
    const first = listChatsPage(db, 'me:personal', { pageSize: 2 });
    expect(first.chats.map(row => row.sessionId)).toEqual(['merge-4', 'merge-3']);

    const second = listChatsPage(db, 'me:personal', {
      pageSize: 2,
      cursor: first.nextCursor,
    });
    const loaded = mergeAppendedPageRows(first.chats, second.chats);
    expect(loaded.map(row => row.sessionId)).toEqual(['merge-4', 'merge-3', 'merge-2', 'merge-1']);

    database
      .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
      .run('merge-5', 'be brief', 'kilo/one');
    rememberChat(db, { sessionId: 'merge-5', scope: 'me:personal', at: 50 });
    const refreshed = listChatsPage(db, 'me:personal', { pageSize: 2 });
    expect(refreshed.chats.map(row => row.sessionId)).toEqual(['merge-5', 'merge-4']);

    const merged = mergeFirstPageRows(loaded, first.nextCursor !== null, {
      chats: refreshed.chats,
      hasMore: refreshed.nextCursor !== null,
    });
    expect(merged.rows.map(row => row.sessionId)).toEqual([
      'merge-5',
      'merge-4',
      'merge-3',
      'merge-2',
      'merge-1',
    ]);
    expect(merged.hasMore).toBe(true);

    const renamed = chatSummaryOf(db, 'me:personal', 'merge-2');
    const updated = renamed === null ? null : { ...renamed, title: 'Renamed' };
    const afterRename = reconcileChatRows(merged.rows, new Map([['merge-2', updated]]));
    expect(afterRename.changed).toBe(true);
    expect(afterRename.rows.find(row => row.sessionId === 'merge-2')?.title).toBe('Renamed');
    const afterDelete = reconcileChatRows(afterRename.rows, new Map([['merge-3', null]]));
    expect(afterDelete.rows.map(row => row.sessionId)).toEqual([
      'merge-5',
      'merge-4',
      'merge-2',
      'merge-1',
    ]);
  });

  it('reads one scoped session summary without the rest of the list', () => {
    database
      .prepare('insert into sessions (id, system, model) values (?, ?, ?)')
      .run('old', 'be brief', 'kilo/one');
    database
      .prepare('insert into turns (id, session_id, role) values (?, ?, ?)')
      .run('old-t0', 'old', 'user');
    database
      .prepare('insert into parts (id, turn_id, session_id, kind, body) values (?, ?, ?, ?, ?)')
      .run('old-p0', 'old-t0', 'old', 'text', 'an old question');
    rememberChat(db, { sessionId: 'old', scope: 'me:personal', at: 10 });
    rememberChat(db, { sessionId: 'ghost', scope: 'me:personal', at: 20 });

    expect(chatSummaryOf(db, 'me:personal', 'old')).toMatchObject({
      sessionId: 'old',
      model: 'kilo/one',
      title: 'an old question',
      preview: 'an old question',
      updatedAt: 10,
    });
    expect(chatSummaryOf(db, 'other:scope', 'old')).toBeNull();
    expect(chatSummaryOf(db, 'me:personal', 'ghost')).toBeNull();
  });
});

describe('summaryOfChat', () => {
  it('answers the same row the list draws for one chat in its own scope', async () => {
    await write(conversation('s1', 'kilo/one', 'what is a monad'));
    await write(conversation('s2', 'kilo/two', 'and a functor'));
    await write(conversation('s3', 'kilo/one', 'not yours'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    rememberChat(db, { sessionId: 's2', scope: 'me:personal', at: 200 });
    rememberChat(db, { sessionId: 's3', scope: 'me:acme', at: 300 });
    renameChat(db, 's2', '  Named chat  ');

    const listed = new Map(listChats(db, 'me:personal').map(chat => [chat.sessionId, chat]));
    expect(summaryOfChat(db, 'me:personal', 's1')).toEqual(listed.get('s1'));
    expect(summaryOfChat(db, 'me:personal', 's2')).toEqual(listed.get('s2'));
    expect(summaryOfChat(db, 'me:personal', 's2')?.title).toBe('  Named chat  ');
  });

  it('answers null for a missing session or a chat in another scope', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });

    expect(summaryOfChat(db, 'me:personal', 'missing')).toBeNull();
    expect(summaryOfChat(db, 'me:acme', 's1')).toBeNull();
  });

  it('reads one row through the session lookup instead of scanning chats', async () => {
    await write(
      Effect.forEach(
        Array.from({ length: 12 }, (_, index) => index),
        index => conversation(`s${index}`, 'kilo/one', `question ${index}`)
      ).pipe(Effect.asVoid)
    );
    for (let index = 0; index < 12; index += 1) {
      rememberChat(db, { sessionId: `s${index}`, scope: 'me:personal', at: index });
    }
    const recording = recordingDatabase(database);

    const summary = summaryOfChat(recording.db, 'me:personal', 's7');

    expect(summary?.sessionId).toBe('s7');
    expect(recording.queries).toHaveLength(1);
    expect(recording.rowCounts).toEqual([1]);
    const query = recording.queries[0];
    if (!query) {
      throw new Error('the summary did not query the database');
    }
    const details = database
      .prepare(`EXPLAIN QUERY PLAN ${query.source}`)
      .all(...query.params)
      .map(row => String(row.detail));
    const chats = details.filter(detail => detail.includes('chats'));
    expect(chats).toHaveLength(1);
    expect(chats[0]).toContain('SEARCH chats');
    expect(chats[0]).toContain('(session_id=?)');
    expect(details.some(detail => detail.includes('SCAN chats'))).toBe(false);
    expect(details.filter(detail => detail.includes('parts'))).toEqual([
      'SEARCH parts USING INDEX parts_session_id_id (session_id=?)',
      'SEARCH parts USING INDEX parts_session_id_id (session_id=?)',
    ]);
    expect(details.some(detail => detail.includes('SCAN parts'))).toBe(false);
    expect(details.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
  });
});

describe('toolsOfSession', () => {
  it('answers the names the session was opened with, in the order they were given', async () => {
    await write(
      Effect.gen(function* opening() {
        const store = yield* SessionStore;
        yield* store.create({
          id: 's1',
          system: 'be brief',
          model: 'kilo/one',
          tools: ['time', 'settings_list', 'settings_set'],
        });
        yield* store.flush();
      })
    );

    expect(toolsOfSession(db, 's1')).toEqual(['time', 'settings_list', 'settings_set']);
  });

  it('answers nothing for a session stored without tools, so the caller moves', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));

    expect(toolsOfSession(db, 's1')).toBeNull();
  });

  it('answers nothing for a session the store never wrote', () => {
    expect(toolsOfSession(db, 'missing')).toBeNull();
  });
});

describe('moveChat', () => {
  it('keeps one row when a chat moves onto another model', async () => {
    await write(conversation('old', 'kilo/one', 'hello'));
    await write(conversation('new', 'kilo/two', 'hello'));
    rememberChat(db, { sessionId: 'old', scope: 'me:personal', at: 100 });

    moveChat(db, { from: 'old', to: 'new', at: 400 });

    expect(listChats(db, 'me:personal')).toEqual([
      { sessionId: 'new', model: 'kilo/two', title: 'hello', preview: 'ok', updatedAt: 400 },
    ]);
    expect(scopeOfChat(db, 'old')).toBeNull();
    expect(scopeOfChat(db, 'new')).toBe('me:personal');
  });

  it('keeps the name a person gave the chat', async () => {
    await write(conversation('old', 'kilo/one', 'hello'));
    await write(conversation('new', 'kilo/two', 'hello'));
    rememberChat(db, { sessionId: 'old', scope: 'me:personal', at: 100 });
    renameChat(db, 'old', 'Greetings');

    moveChat(db, { from: 'old', to: 'new', at: 400 });

    expect(listChats(db, 'me:personal')).toEqual([
      { sessionId: 'new', model: 'kilo/two', title: 'Greetings', preview: 'ok', updatedAt: 400 },
    ]);
  });
});

describe('recordOfChat', () => {
  const used = { inputTokens: 3, outputTokens: 4, cacheReadTokens: 90, cacheWriteTokens: 0 };

  it('reads the start, the usage, and the SDK prompted count back', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    recordUsage(db, 's1', { 'kilo/one': { ...used, cost: 0.01 } });

    expect(recordOfChat(db, 's1')).toEqual({
      createdAt: 100,
      updatedAt: 100,
      usage: { 'kilo/one': { ...used, cost: 0.01 } },
      prompted: 10,
      effort: null,
    });
  });

  it('keeps the start and the usage when a model switch moves the chat', async () => {
    await write(conversation('old', 'kilo/one', 'hello'));
    await write(conversation('new', 'kilo/two', 'hello'));
    rememberChat(db, { sessionId: 'old', scope: 'me:personal', at: 100 });
    recordUsage(db, 'old', { 'kilo/one': used });

    moveChat(db, { from: 'old', to: 'new', at: 400 });

    expect(recordOfChat(db, 'new')).toMatchObject({
      createdAt: 100,
      updatedAt: 400,
      usage: { 'kilo/one': used },
    });
  });

  it('marks a chat that predates the count with no start', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    database
      .prepare("insert into chats (session_id, scope, updated_at) values ('s1', 'me', 5)")
      .run();

    expect(recordOfChat(db, 's1')).toMatchObject({ createdAt: null, usage: {} });
  });

  it('reads a usage column it cannot parse as nothing used', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    database.prepare('update chats set usage = \'{"kilo/one":{"inputTokens":-1}}\'').run();

    expect(recordOfChat(db, 's1').usage).toEqual({});
  });

  it('answers no record for a chat that is not there', () => {
    expect(recordOfChat(db, 'missing')).toBe(NO_RECORD);
  });
});

describe('deleteChat', () => {
  it('removes the row and the conversation under it', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });

    await deleteChat(db, 's1');

    expect(listChats(db, 'me:personal')).toEqual([]);
    for (const table of ['sessions', 'turns', 'parts']) {
      expect(database.prepare(`select count(*) as n from ${table}`).get()).toEqual({ n: 0 });
    }
  });

  it('deletes all four tables in one transaction, children first', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    const watched = watchedDatabase(database);

    await deleteChat(watched.db, 's1');

    expect(watched.counts.transactions).toBe(1);
    expect(watched.counts.statements).toHaveLength(4);
    expect(watched.counts.statements[0]).toMatch(/^delete from parts /);
    expect(watched.counts.statements[1]).toMatch(/^delete from turns /);
    expect(watched.counts.statements[2]).toMatch(/^delete from sessions /);
    expect(watched.counts.statements[3]).toMatch(/^delete from chats /);
  });

  it('rolls back every table when a statement fails midway', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    const watched = watchedDatabase(database, 3);

    await expect(deleteChat(watched.db, 's1')).rejects.toThrow(
      'the database refused the statement'
    );

    expect(tally('select count(*) as n from parts')).toBeGreaterThan(0);
    expect(tally('select count(*) as n from turns')).toBeGreaterThan(0);
    expect(tally('select count(*) as n from sessions')).toBe(1);
    expect(tally('select count(*) as n from chats')).toBe(1);
  });

  it('waits for an open store unit before deleting, so the delete survives its rollback', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    /* The SDK store holds a transaction across awaits. The delete must wait for
       that unit to close before opening its own, or its BEGIN nests and the
       store's failure rolls back both. */
    database.exec('begin');
    database
      .prepare('insert into turns (id, session_id, role) values (?, ?, ?)')
      .run('trn_pending', 's1', 'user');
    const storeUnit = Promise.withResolvers<undefined>();
    const closing = (async () => {
      await storeUnit.promise;
      database.exec('rollback');
    })();

    const deleting = deleteChat(db, 's1');
    expect(database.isTransaction).toBe(true);
    expect(tally('select count(*) as n from chats')).toBe(1);
    expect(tally('select count(*) as n from sessions')).toBe(1);

    storeUnit.resolve(undefined);
    await closing;
    await deleting;

    for (const table of ['chats', 'sessions', 'turns', 'parts']) {
      expect(tally(`select count(*) as n from ${table}`)).toBe(0);
    }
  });
});

describe('forgetSession', () => {
  it('deletes parts, turns and sessions in one transaction', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    const watched = watchedDatabase(database);

    await forgetSession(watched.db, 's1');

    expect(watched.counts.transactions).toBe(1);
    expect(watched.counts.statements).toHaveLength(3);
    expect(watched.counts.statements[0]).toMatch(/^delete from parts /);
    expect(watched.counts.statements[1]).toMatch(/^delete from turns /);
    expect(watched.counts.statements[2]).toMatch(/^delete from sessions /);
    expect(tally('select count(*) as n from parts')).toBe(0);
    expect(tally('select count(*) as n from turns')).toBe(0);
    expect(tally('select count(*) as n from sessions')).toBe(0);
    expect(tally('select count(*) as n from chats')).toBe(1);
  });

  it('rolls back all three tables when a statement fails midway', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    const watched = watchedDatabase(database, 2);

    await expect(forgetSession(watched.db, 's1')).rejects.toThrow(
      'the database refused the statement'
    );

    expect(tally('select count(*) as n from parts')).toBeGreaterThan(0);
    expect(tally('select count(*) as n from turns')).toBeGreaterThan(0);
    expect(tally('select count(*) as n from sessions')).toBe(1);
    expect(tally('select count(*) as n from chats')).toBe(1);
  });

  it('waits for an open store unit before forgetting, so the delete survives its rollback', async () => {
    await write(conversation('s1', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 's1', scope: 'me:personal', at: 100 });
    database.exec('begin');
    database
      .prepare('insert into turns (id, session_id, role) values (?, ?, ?)')
      .run('trn_pending', 's1', 'user');
    const storeUnit = Promise.withResolvers<undefined>();
    const closing = (async () => {
      await storeUnit.promise;
      database.exec('rollback');
    })();

    const forgetting = forgetSession(db, 's1');
    expect(database.isTransaction).toBe(true);
    expect(tally('select count(*) as n from sessions')).toBe(1);

    storeUnit.resolve(undefined);
    await closing;
    await forgetting;

    for (const table of ['sessions', 'turns', 'parts']) {
      expect(tally(`select count(*) as n from ${table}`)).toBe(0);
    }
    expect(tally('select count(*) as n from chats')).toBe(1);
  });
});

describe('wipeChats', () => {
  it('clears one scope and leaves the other alone', async () => {
    await write(conversation('mine', 'kilo/one', 'hello'));
    await write(conversation('theirs', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 'mine', scope: 'me:personal', at: 100 });
    rememberChat(db, { sessionId: 'theirs', scope: 'you:personal', at: 100 });

    await wipeChats(db, 'me');

    expect(listChats(db, 'me:personal')).toEqual([]);
    expect(listChats(db, 'you:personal')).toHaveLength(1);
    expect(database.prepare('select count(*) as n from sessions').get()).toEqual({ n: 1 });
  });

  it('takes every account when the account is unknown', async () => {
    await write(conversation('mine', 'kilo/one', 'hello'));
    await write(conversation('theirs', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 'mine', scope: 'me:acme', at: 100 });
    rememberChat(db, { sessionId: 'theirs', scope: 'you:personal', at: 100 });

    await wipeChats(db, null);

    expect(database.prepare('select count(*) as n from chats').get()).toEqual({ n: 0 });
    expect(database.prepare('select count(*) as n from sessions').get()).toEqual({ n: 0 });
  });

  it('keeps another account whose identifier starts the same way', async () => {
    await write(conversation('mine', 'kilo/one', 'hello'));
    await write(conversation('theirs', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 'mine', scope: 'me:personal', at: 100 });
    rememberChat(db, { sessionId: 'theirs', scope: 'mendel:personal', at: 100 });

    await wipeChats(db, 'me');

    expect(listChats(db, 'mendel:personal')).toHaveLength(1);
  });

  it('treats SQL wildcard characters in the account as literal', async () => {
    const mine = chatPlaceOf('me_x', null)?.chatScope;
    const wildcard = chatPlaceOf('me%x', null)?.chatScope;
    const otherUnderscore = chatPlaceOf('meax', null)?.chatScope;
    const otherPercent = chatPlaceOf('meZZx', null)?.chatScope;
    for (const [sessionId, scope] of [
      ['mine', mine],
      ['wildcard', wildcard],
      ['otherUnderscore', otherUnderscore],
      ['otherPercent', otherPercent],
    ] as const) {
      if (scope === undefined) {
        throw new Error('missing chat scope');
      }
      rememberChat(db, { sessionId, scope, at: 100 });
    }

    expect(await wipeChats(db, 'me_x')).toEqual(['mine']);
    expect(scopeOfChat(db, 'otherUnderscore')).toBe(otherUnderscore);
    expect(scopeOfChat(db, 'wildcard')).toBe(wildcard);

    expect(await wipeChats(db, 'me%x')).toEqual(['wildcard']);
    expect(scopeOfChat(db, 'otherPercent')).toBe(otherPercent);
  });

  it('answers with the chats it removed, so their settings go with them', async () => {
    await write(conversation('mine', 'kilo/one', 'hello'));
    await write(conversation('theirs', 'kilo/one', 'hello'));
    rememberChat(db, { sessionId: 'mine', scope: 'me:personal', at: 100 });
    rememberChat(db, { sessionId: 'theirs', scope: 'you:personal', at: 100 });

    expect(await wipeChats(db, 'me')).toEqual(['mine']);
  });

  it('takes every row under both chats of the account, down to their parts', async () => {
    await write(conversation('one', 'kilo/one', 'first'));
    await write(conversation('two', 'kilo/one', 'second'));
    await write(conversation('theirs', 'kilo/one', 'not mine'));
    rememberChat(db, { sessionId: 'one', scope: 'me:personal', at: 100 });
    rememberChat(db, { sessionId: 'two', scope: 'me:acme', at: 200 });
    rememberChat(db, { sessionId: 'theirs', scope: 'you:personal', at: 300 });
    const watched = watchedDatabase(database);

    expect(await wipeChats(watched.db, 'me')).toEqual(['one', 'two']);

    for (const table of ['parts', 'turns']) {
      const wiped = `select count(*) as n from ${table} where session_id in ('one', 'two')`;
      expect(tally(wiped)).toBe(0);
      expect(tally(`select count(*) as n from ${table}`)).toBe(2);
    }
    expect(listChats(db, 'you:personal')).toHaveLength(1);
  });

  it('rolls the whole account back when the database refuses a statement', async () => {
    await write(conversation('one', 'kilo/one', 'first'));
    await write(conversation('two', 'kilo/one', 'second'));
    rememberChat(db, { sessionId: 'one', scope: 'me:personal', at: 100 });
    rememberChat(db, { sessionId: 'two', scope: 'me:personal', at: 200 });
    const rowCounts = () =>
      ['parts', 'turns', 'sessions', 'chats'].map(table =>
        tally(`select count(*) as n from ${table}`)
      );

    await expect(wipeChats(watchedDatabase(database, 3).db, 'me')).rejects.toThrow(
      'the database refused the statement'
    );

    // The refusal landed on the third statement, with the parts of both chats
    // already deleted, and the wipe's own transaction put every row back.
    expect(rowCounts()).toEqual([4, 4, 2, 2]);
    expect(await wipeChats(db, 'me')).toEqual(['one', 'two']);
    expect(rowCounts()).toEqual([0, 0, 0, 0]);
  });

  it('waits for a unit the store left open, and its deletes survive that unit rolling back', async () => {
    await write(conversation('one', 'kilo/one', 'first'));
    await write(conversation('two', 'kilo/one', 'second'));
    rememberChat(db, { sessionId: 'one', scope: 'me:personal', at: 100 });
    rememberChat(db, { sessionId: 'two', scope: 'me:personal', at: 200 });
    /* The store writes an exchange between a `BEGIN` and its `COMMIT`, and an
       interrupted answer stops the fiber waiting on that write without stopping
       the write. What is left is an open transaction on the connection the wipe
       uses. The wipe waits for it to close, so what it deletes is its own unit
       and not a passenger of that write. */
    database.exec('begin');
    database
      .prepare('insert into turns (id, session_id, role) values (?, ?, ?)')
      .run('trn_pending', 'one', 'user');
    const storeUnit = Promise.withResolvers<undefined>();
    const closing = (async () => {
      await storeUnit.promise;
      database.exec('rollback');
    })();

    const wiping = wipeChats(db, 'me');
    /* The store's write is unfinished while the wipe is asked, so the wipe has
       not deleted anything yet: a delete inside that unit would be undone with
       it, and the account's conversations would come back on the next launch. */
    expect(database.isTransaction).toBe(true);
    storeUnit.resolve(undefined);
    await closing;
    /* A chat started in the window between the store closing its unit and the
       wipe deleting is deleted by the same subquery as the rest, so it must be
       in the answer too: the caller drops its pending question and its settings
       from the ids, and one missing there outlives the account. */
    rememberChat(db, { sessionId: 'late', scope: 'me:personal', at: 300 });

    expect(await wiping).toEqual(['one', 'two', 'late']);
    for (const table of ['chats', 'sessions', 'turns', 'parts']) {
      expect(tally(`select count(*) as n from ${table}`)).toBe(0);
    }
  });

  it('refuses to wipe inside a store unit that never closes', async () => {
    await write(conversation('one', 'kilo/one', 'first'));
    rememberChat(db, { sessionId: 'one', scope: 'me:personal', at: 100 });
    database.exec('begin');
    try {
      await expect(wipeChats(db, 'me')).rejects.toThrow(
        'the store did not finish its write, so the chats were not wiped'
      );
      // Nothing was deleted, so the account is whole and the next sign-out
      // retries it.
      expect(tally('select count(*) as n from chats')).toBe(1);
    } finally {
      database.exec('rollback');
    }
  });

  it('runs one statement per table however many chats the account has', async () => {
    await write(conversation('a', 'kilo/one', 'hello'));
    await write(conversation('b', 'kilo/one', 'hello'));
    await write(conversation('c', 'kilo/one', 'hello'));
    for (const sessionId of ['a', 'b', 'c']) {
      rememberChat(db, { sessionId, scope: 'me:personal', at: 100 });
    }
    const watched = watchedDatabase(database);

    // A statement per table, not per chat, is what keeps a sign-out from
    // blocking the thread in proportion to how much history the account has.
    expect(await wipeChats(watched.db, 'me')).toEqual(['a', 'b', 'c']);
    expect(watched.counts.statements).toHaveLength(4);
    expect(watched.counts.transactions).toBe(1);
    /* The ids are read inside the unit that deletes them, so a chat that lands
       between the read and the deletes cannot be deleted without being named —
       its pending question and its settings are dropped by the ids the wipe
       answers, and one missing there outlives the account. */
    expect(watched.counts.reads).toEqual([1]);
    for (const table of ['chats', 'sessions', 'turns', 'parts']) {
      expect(tally(`select count(*) as n from ${table}`)).toBe(0);
    }
  });
});
