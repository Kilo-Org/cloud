import type * as OrganizationUtils from '@kilocode/web-shared/routers/organizations/utils';
import type { ensureOrganizationAccess as EnsureOrganizationAccessFn } from '@kilocode/web-shared/routers/organizations/utils';
import type { HostedSessionCandidate } from '@/lib/cloud-agent/hosted-session-rows';
import type { todosRouter as TodosRouterValue } from './todos-router';

let activeTransactionDepth = 0;
let ensureCallsInsideTransaction = 0;
const mockHostedState = { configured: false };
const mockReadHostedSessionCandidates =
  jest.fn<(...args: unknown[]) => Promise<{ ok: boolean; candidates: HostedSessionCandidate[] }>>();

jest.mock('@/lib/cloud-agent/session-sync-summaries', () => ({
  hostedSummariesConfigured: () => mockHostedState.configured,
  logHostedSummaryFallback: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/hosted-session-rows', () => ({
  readHostedSessionCandidates: (...args: unknown[]) => mockReadHostedSessionCandidates(...args),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<typeof OrganizationUtils>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureOrganizationAccess: jest.fn(
      (...args: Parameters<typeof actual.ensureOrganizationAccess>) => {
        if (activeTransactionDepth > 0) ensureCallsInsideTransaction++;
        return actual.ensureOrganizationAccess(...args);
      }
    ),
  };
});

import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  TODO_LIST_EMOJI_MAX_LENGTH,
  TODO_LIST_NAME_MAX_LENGTH,
  TODO_NOTES_MAX_LENGTH,
  TODO_TITLE_MAX_LENGTH,
} from '@kilocode/app-shared/utils';
import {
  cli_sessions_v2,
  organization_memberships,
  organizations,
  todo_item_sessions,
  todo_items,
  todo_lists,
  type NewCliSessionV2,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

let todosRouter: typeof TodosRouterValue;
let ensureOrganizationAccess: typeof EnsureOrganizationAccessFn;

const USER_ID = 'oauth/github|todo-owner';
const OTHER_USER_ID = 'oauth/github|other-todo-owner';
const ORGANIZATION_ID = '3c384401-b75d-4375-a1ba-e319a02e18b7';
const FOREIGN_ORGANIZATION_ID = '4c384401-b75d-4375-a1ba-e319a02e18b7';

let user: User;
let otherUser: User;

describe('todos input limits', () => {
  it('accepts values exactly at the shared limits and rejects over-limit values', async () => {
    expect(TODO_TITLE_MAX_LENGTH).toBe(500);
    expect(TODO_NOTES_MAX_LENGTH).toBe(10_000);
    expect(TODO_LIST_NAME_MAX_LENGTH).toBe(100);
    expect(TODO_LIST_EMOJI_MAX_LENGTH).toBe(16);

    const caller = callerFor();
    const list = await caller.lists.create({ name: 'limits' });

    await expect(
      caller.items.create({ listId: list.id, title: 't'.repeat(500) })
    ).resolves.toMatchObject({ title: 't'.repeat(500) });
    await expect(
      caller.items.create({ listId: list.id, title: 't'.repeat(501) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const item = await caller.items.create({ listId: list.id, title: 'notes' });
    await expect(
      caller.items.update({ id: item.id, notes: 'n'.repeat(10_000) })
    ).resolves.toMatchObject({ notes: 'n'.repeat(10_000) });
    await expect(
      caller.items.update({ id: item.id, notes: 'n'.repeat(10_001) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await expect(
      caller.lists.create({ name: 'l'.repeat(100), emoji: 'e'.repeat(16) })
    ).resolves.toMatchObject({ name: 'l'.repeat(100), emoji: 'e'.repeat(16) });
    await expect(caller.lists.create({ name: 'l'.repeat(101) })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      caller.lists.create({ name: 'emoji', emoji: 'e'.repeat(17) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

function callerFor(account = user) {
  return todosRouter.createCaller({ user: account });
}

async function insertSession(overrides: Partial<NewCliSessionV2> = {}) {
  const [session] = await db
    .insert(cli_sessions_v2)
    .values({
      session_id: `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`,
      kilo_user_id: USER_ID,
      title: 'Linked session',
      created_on_platform: 'cloud-agent-web',
      ...overrides,
    })
    .returning();
  if (!session) throw new Error('Session fixture was not inserted');
  return session;
}

async function readLinks() {
  return db
    .select()
    .from(todo_item_sessions)
    .where(inArray(todo_item_sessions.kilo_user_id, [USER_ID, OTHER_USER_ID]));
}

async function listNames(caller = callerFor(), organizationId: string | null = null) {
  return (await caller.lists.list({ organizationId })).map(list => list.name);
}

async function openTitles(listId: string) {
  return (await callerFor().items.list({ listId }))
    .filter(item => item.doneAt === null)
    .map(item => item.title);
}

type QueryCounts = {
  execute: number;
  select: number;
  insert: number;
  update: number;
  delete: number;
};
const QUERY_METHODS = ['execute', 'select', 'insert', 'update', 'delete'] as const;

async function observeTransaction(run: () => Promise<unknown>) {
  const queries: QueryCounts = { execute: 0, select: 0, insert: 0, update: 0, delete: 0 };
  let outerDbCallsInsideTransaction = 0;
  let transactions = 0;
  ensureCallsInsideTransaction = 0;
  const ensureMock = jest.mocked(ensureOrganizationAccess);
  ensureMock.mockClear();

  const originalTransaction = db.transaction.bind(db);
  const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation((callback, config) => {
    transactions++;
    return originalTransaction(async tx => {
      activeTransactionDepth++;
      try {
        const wrapped = new Proxy(tx, {
          get(target, property) {
            const value: unknown = Reflect.get(target, property, target);
            if (typeof value !== 'function') return value;
            if (QUERY_METHODS.includes(property as (typeof QUERY_METHODS)[number])) {
              return (...args: unknown[]) => {
                queries[property as keyof QueryCounts]++;
                return (value as (...a: unknown[]) => unknown).apply(target, args);
              };
            }
            return value.bind(target);
          },
        });
        return await callback(wrapped);
      } finally {
        activeTransactionDepth--;
      }
    }, config);
  });

  const dbMethods = db as unknown as Record<string, (...args: unknown[]) => unknown>;
  const methodSpies = QUERY_METHODS.map(method => {
    const original = dbMethods[method];
    if (!original) throw new Error(`Missing db method ${method}`);
    const bound = original.bind(db);
    return jest.spyOn(dbMethods, method).mockImplementation((...args: unknown[]) => {
      if (activeTransactionDepth > 0) outerDbCallsInsideTransaction++;
      return bound(...args);
    });
  });

  try {
    await run();
  } finally {
    for (const spy of methodSpies) spy.mockRestore();
    transactionSpy.mockRestore();
  }

  return {
    transactions,
    queries,
    ensureCalls: ensureMock.mock.calls.length,
    ensureCallsInsideTransaction,
    outerDbCallsInsideTransaction,
  };
}

async function captureSelectSql(run: () => Promise<unknown>): Promise<string[]> {
  const sqls: string[] = [];
  const dbMethods = db as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originalSelect = dbMethods.select;
  if (!originalSelect) throw new Error('Missing db.select');
  const boundSelect = originalSelect.bind(db);
  const wrap = (builder: object): object =>
    new Proxy(builder, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (property === 'then') {
          const sqlValue =
            typeof (target as { toSQL?: () => { sql: string } }).toSQL === 'function'
              ? (target as { toSQL: () => { sql: string } }).toSQL().sql
              : null;
          if (sqlValue !== null) sqls.push(sqlValue);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) =>
            (value as (...a: unknown[]) => unknown).apply(target, args);
        }
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result: unknown = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result !== null && typeof result === 'object' ? wrap(result) : result;
        };
      },
    });
  const selectSpy = jest
    .spyOn(dbMethods, 'select')
    .mockImplementation((...args: unknown[]) =>
      wrap(boundSelect(...(args as Parameters<typeof db.select>)) as object)
    );
  try {
    await run();
  } finally {
    selectSpy.mockRestore();
  }
  return sqls;
}

beforeAll(async () => {
  // Load these after the module mock is registered: this transform does not
  // hoist `jest.mock` above static imports.
  ({ todosRouter } = await import('./todos-router'));
  ({ ensureOrganizationAccess } = await import('@kilocode/web-shared/routers/organizations/utils'));
  user = await insertTestUser({ id: USER_ID, is_admin: false });
  otherUser = await insertTestUser({ id: OTHER_USER_ID, is_admin: false });
  await db.insert(organizations).values([
    { id: ORGANIZATION_ID, name: 'To-do organization', created_by_kilo_user_id: USER_ID },
    {
      id: FOREIGN_ORGANIZATION_ID,
      name: 'Foreign to-do organization',
      created_by_kilo_user_id: OTHER_USER_ID,
    },
  ]);
});

beforeEach(async () => {
  mockHostedState.configured = false;
  mockReadHostedSessionCandidates.mockReset();
  const userIds = [USER_ID, OTHER_USER_ID];
  await db.delete(todo_lists).where(inArray(todo_lists.kilo_user_id, userIds));
  await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.kilo_user_id, userIds));
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.kilo_user_id, userIds));
  await db.insert(organization_memberships).values([
    { kilo_user_id: USER_ID, organization_id: ORGANIZATION_ID, role: 'member' },
    { kilo_user_id: OTHER_USER_ID, organization_id: FOREIGN_ORGANIZATION_ID, role: 'member' },
  ]);
});

describe('todos ownership', () => {
  it('lists only the caller’s lists in the requested organization context', async () => {
    await callerFor().lists.create({ name: 'Personal' });
    await callerFor().lists.create({ organizationId: ORGANIZATION_ID, name: 'Organization' });
    await callerFor(otherUser).lists.create({ name: 'Someone else' });

    expect(await listNames(callerFor())).toEqual(['Personal']);
    expect(await listNames(callerFor(), ORGANIZATION_ID)).toEqual(['Organization']);
    expect(await listNames(callerFor(otherUser))).toEqual(['Someone else']);
    await expect(
      callerFor().lists.list({ organizationId: FOREIGN_ORGANIZATION_ID })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('returns NOT_FOUND for another user’s lists, to-dos, and sessions', async () => {
    const list = await callerFor().lists.create({ name: 'Mine' });
    const item = await callerFor().items.create({ listId: list.id, title: 'Private' });
    const otherSession = await insertSession({ kilo_user_id: OTHER_USER_ID });
    const intruder = callerFor(otherUser);

    const attempts = [
      () => intruder.lists.update({ id: list.id, name: 'Taken' }),
      () => intruder.lists.move({ id: list.id, beforeId: null, afterId: null }),
      () => intruder.lists.delete({ id: list.id }),
      () => intruder.items.list({ listId: list.id }),
      () => intruder.items.get({ id: item.id }),
      () => intruder.items.create({ listId: list.id, title: 'Injected' }),
      () => intruder.items.update({ id: item.id, done: true }),
      () => intruder.items.move({ id: item.id, beforeId: null, afterId: null }),
      () => intruder.items.delete({ id: item.id }),
      () =>
        intruder.items.linkSession({
          id: item.id,
          sessionId: otherSession.session_id,
          origin: 'linked',
        }),
      () =>
        callerFor().items.linkSession({
          id: item.id,
          sessionId: otherSession.session_id,
          origin: 'linked',
        }),
      () => callerFor().items.candidatesForSession({ sessionId: otherSession.session_id }),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }

    expect(await callerFor().items.get({ id: item.id })).toMatchObject({
      title: 'Private',
      doneAt: null,
      sessions: [],
      list: { name: 'Mine', openCount: 1, totalCount: 1 },
    });
    expect(await readLinks()).toEqual([]);
  });
});

describe('todos ordering', () => {
  it('appends lists and moves them between neighbours', async () => {
    const caller = callerFor();
    const a = await caller.lists.create({ name: 'A' });
    const b = await caller.lists.create({ name: 'B' });
    const c = await caller.lists.create({ name: 'C' });
    expect(await listNames(caller)).toEqual(['A', 'B', 'C']);

    await caller.lists.move({ id: c.id, beforeId: a.id, afterId: b.id });
    expect(await listNames(caller)).toEqual(['A', 'C', 'B']);

    await caller.lists.move({ id: a.id, beforeId: b.id, afterId: null });
    expect(await listNames(caller)).toEqual(['C', 'B', 'A']);

    await caller.lists.move({ id: b.id, beforeId: null, afterId: c.id });
    expect(await listNames(caller)).toEqual(['B', 'C', 'A']);

    await caller.lists.update({ id: c.id, archived: true });
    expect(await listNames(caller)).toEqual(['B', 'A']);
    expect((await caller.lists.list({ includeArchived: true })).map(list => list.name)).toEqual([
      'B',
      'C',
      'A',
    ]);
  });

  it('places a moved row next to the named neighbour when the other side is stale', async () => {
    const caller = callerFor();
    const a = await caller.lists.create({ name: 'A' });
    const b = await caller.lists.create({ name: 'B' });
    const c = await caller.lists.create({ name: 'C' });

    await caller.lists.move({ id: c.id, beforeId: a.id, afterId: null });
    expect(await listNames(caller)).toEqual(['A', 'C', 'B']);

    await caller.lists.move({ id: a.id, beforeId: null, afterId: b.id });
    expect(await listNames(caller)).toEqual(['C', 'A', 'B']);
  });
  it('lands below the named neighbour when a hidden row sits between', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'List' });
    const a = await caller.items.create({ listId: list.id, title: 'A' });
    const b = await caller.items.create({ listId: list.id, title: 'B' });
    const c = await caller.items.create({ listId: list.id, title: 'C' });
    const d = await caller.items.create({ listId: list.id, title: 'D' });
    await caller.items.create({ listId: list.id, title: 'E' });
    await caller.items.update({ id: c.id, done: true });
    // Open order is E, D, B, A. Dropping A between the visible D and B
    // names a non-adjacent pair: the done C sits between them server-side.
    await caller.items.move({ id: a.id, beforeId: d.id, afterId: b.id });
    expect(await openTitles(list.id)).toEqual(['E', 'D', 'A', 'B']);
    const positions = await db
      .select({ position: todo_items.position })
      .from(todo_items)
      .where(eq(todo_items.list_id, list.id));
    expect(new Set(positions.map(row => row.position)).size).toEqual(positions.length);
  });

  it('rejects neighbours from another organization context', async () => {
    const caller = callerFor();
    const personal = await caller.lists.create({ name: 'Personal' });
    const organization = await caller.lists.create({
      organizationId: ORGANIZATION_ID,
      name: 'Organization',
    });
    await expect(
      caller.lists.move({ id: personal.id, beforeId: organization.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('prepends to-dos, moves them, and lists done to-dos last by completion time', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'List' });
    const first = await caller.items.create({ listId: list.id, title: 'First' });
    const second = await caller.items.create({ listId: list.id, title: 'Second' });
    const third = await caller.items.create({ listId: list.id, title: '  Third  ', notes: '  ' });
    expect(third).toMatchObject({ title: 'Third', notes: null });
    expect(await openTitles(list.id)).toEqual(['Third', 'Second', 'First']);

    await caller.items.move({ id: first.id, beforeId: third.id, afterId: second.id });
    expect(await openTitles(list.id)).toEqual(['Third', 'First', 'Second']);

    await caller.items.update({ id: second.id, done: true });
    await caller.items.update({ id: third.id, done: true });
    await db
      .update(todo_items)
      .set({ done_at: '2026-10-01T00:00:00.000Z' })
      .where(eq(todo_items.id, second.id));
    await db
      .update(todo_items)
      .set({ done_at: '2026-10-02T00:00:00.000Z' })
      .where(eq(todo_items.id, third.id));

    expect((await caller.items.list({ listId: list.id })).map(item => item.title)).toEqual([
      'First',
      'Third',
      'Second',
    ]);
    expect((await caller.lists.list({})).map(row => [row.openCount, row.totalCount])).toEqual([
      [1, 3],
    ]);
    expect(await caller.lists.update({ id: list.id, name: 'Renamed' })).toMatchObject({
      openCount: 1,
      totalCount: 3,
    });
    expect(await caller.lists.move({ id: list.id, beforeId: null, afterId: null })).toMatchObject({
      openCount: 1,
      totalCount: 3,
    });
    expect((await caller.items.get({ id: first.id })).list).toMatchObject({
      openCount: 1,
      totalCount: 3,
    });
    expect(await caller.lists.create({ name: 'Empty' })).toMatchObject({
      openCount: 0,
      totalCount: 0,
    });

    await caller.items.update({ id: third.id, done: false });
    expect(await openTitles(list.id)).toEqual(['Third', 'First']);

    const fourth = await caller.items.create({ listId: list.id, title: 'Fourth' });
    await caller.items.move({ id: fourth.id, beforeId: first.id, afterId: null });
    expect(await openTitles(list.id)).toEqual(['Third', 'First', 'Fourth']);
  });

  it('returns up-next to-dos from active lists in list then to-do order with list defaults', async () => {
    const caller = callerFor();
    const top = await caller.lists.create({
      name: 'Top',
      emoji: '🔥',
      gitUrl: 'kilo-org/cloud',
      mode: 'code',
      model: 'model-a',
      variant: 'high',
    });
    const archived = await caller.lists.create({ name: 'Archived' });
    const bottom = await caller.lists.create({ name: 'Bottom' });
    const organizationList = await caller.lists.create({
      organizationId: ORGANIZATION_ID,
      name: 'Organization',
      gitUrl: 'kilo-org/org',
      mode: 'plan',
      model: 'model-b',
      variant: null,
    });
    await caller.items.create({ listId: top.id, title: 'Top later' });
    await caller.items.create({ listId: top.id, title: 'Top now' });
    await caller.items.create({ listId: archived.id, title: 'Hidden' });
    await caller.items.create({ listId: bottom.id, title: 'Bottom one' });
    await caller.items.create({ listId: bottom.id, title: 'Bottom two' });
    await caller.items.create({ listId: organizationList.id, title: 'Organization task' });
    await caller.lists.update({ id: archived.id, archived: true });

    const personal = await caller.items.upNext({});
    expect(personal.map(item => [item.listName, item.listEmoji, item.title])).toEqual([
      ['Top', '🔥', 'Top now'],
      ['Top', '🔥', 'Top later'],
      ['Bottom', null, 'Bottom two'],
    ]);
    expect(personal[0]).toMatchObject({
      organizationId: null,
      gitUrl: 'kilo-org/cloud',
      mode: 'code',
      model: 'model-a',
      variant: 'high',
    });
    expect(personal[2]).toMatchObject({
      organizationId: null,
      gitUrl: null,
      mode: null,
      model: null,
      variant: null,
    });
    expect((await caller.items.upNext({ limit: 10 })).map(item => item.title)).toHaveLength(4);
    expect(await caller.items.upNext({ organizationId: ORGANIZATION_ID })).toMatchObject([
      {
        title: 'Organization task',
        organizationId: ORGANIZATION_ID,
        gitUrl: 'kilo-org/org',
        mode: 'plan',
        model: 'model-b',
        variant: null,
      },
    ]);
  });
});

describe('todos session links', () => {
  it('keeps each session on one to-do and moves the link when relinked', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'List' });
    const original = await caller.items.create({ listId: list.id, title: 'Original' });
    const next = await caller.items.create({ listId: list.id, title: 'Next' });
    const session = await insertSession({
      pr_url: 'https://github.com/kilo-org/cloud/pull/1',
      pr_link_verified_at: null,
    });

    const linked = await caller.items.linkSession({
      id: original.id,
      sessionId: session.session_id,
      origin: 'started',
    });
    expect(linked.sessions).toEqual([
      {
        sessionId: session.session_id,
        title: 'Linked session',
        status: null,
        prUrl: null,
        prVerified: false,
        lastActivityAt: null,
        origin: 'started',
        linkedAt: expect.any(String),
      },
    ]);

    const moved = await caller.items.linkSession({
      id: next.id,
      sessionId: session.session_id,
      origin: 'linked',
    });
    expect(moved.sessions).toMatchObject([{ sessionId: session.session_id, origin: 'linked' }]);
    expect((await caller.items.get({ id: original.id })).sessions).toEqual([]);
    expect(await caller.items.forSession({ sessionId: session.session_id })).toEqual({
      id: next.id,
      title: 'Next',
      listId: list.id,
      listName: 'List',
    });

    const repeated = await caller.items.linkSession({
      id: next.id,
      sessionId: session.session_id,
      origin: 'started',
    });
    expect(repeated.sessions).toEqual(moved.sessions);
    expect(await readLinks()).toHaveLength(1);

    await db
      .update(cli_sessions_v2)
      .set({ pr_link_verified_at: '2026-10-01 00:00:00+00' })
      .where(eq(cli_sessions_v2.session_id, session.session_id));
    expect((await caller.items.get({ id: next.id })).sessions).toMatchObject([
      { prUrl: 'https://github.com/kilo-org/cloud/pull/1', prVerified: true },
    ]);

    await caller.items.unlinkSession({ id: next.id, sessionId: session.session_id });
    expect(await caller.items.forSession({ sessionId: session.session_id })).toBeNull();
  });

  it('hides a pre-existing cross-tenant link from item reads and forSession', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'Personal' });
    const item = await caller.items.create({ listId: list.id, title: 'Personal item' });
    const organizationSession = await insertSession({ organization_id: ORGANIZATION_ID });
    await db.insert(todo_item_sessions).values({
      kilo_user_id: USER_ID,
      todo_item_id: item.id,
      session_id: organizationSession.session_id,
      origin: 'linked',
    });

    expect((await caller.items.get({ id: item.id })).sessions).toEqual([]);
    expect(await caller.items.forSession({ sessionId: organizationSession.session_id })).toBeNull();
  });

  it('ranks open to-dos from same-repository lists first', async () => {
    const caller = callerFor();
    const general = await caller.lists.create({ name: 'General' });
    const repo = await caller.lists.create({ name: 'Cloud', gitUrl: 'kilo-org/cloud' });
    const other = await caller.lists.create({ name: 'Other', gitUrl: 'kilo-org/kilocode' });
    await caller.items.create({ listId: general.id, title: 'General task' });
    await caller.items.create({ listId: repo.id, title: 'Cloud task' });
    await caller.items.create({ listId: other.id, title: 'Other task' });
    const done = await caller.items.create({ listId: repo.id, title: 'Done cloud task' });
    await caller.items.update({ id: done.id, done: true });
    const session = await insertSession({ git_url: 'https://github.com/Kilo-Org/cloud.git' });

    const candidates = await caller.items.candidatesForSession({ sessionId: session.session_id });
    expect(
      candidates.map(candidate => [candidate.listName, candidate.title, candidate.sameRepo])
    ).toEqual([
      ['Cloud', 'Cloud task', true],
      ['General', 'General task', false],
      ['Other', 'Other task', false],
    ]);
  });

  it('returns only the narrow candidate fields without notes or session-link queries', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'Cloud', gitUrl: 'kilo-org/cloud' });
    await caller.items.create({
      listId: list.id,
      title: 'Cloud task',
      notes: 'Up to ten kilobytes of notes that the picker never renders',
    });
    const session = await insertSession({ git_url: 'https://github.com/Kilo-Org/cloud.git' });

    let candidates: Awaited<ReturnType<typeof caller.items.candidatesForSession>> = [];
    const sqls = await captureSelectSql(async () => {
      candidates = await caller.items.candidatesForSession({ sessionId: session.session_id });
    });

    expect(candidates).toHaveLength(1);
    expect(Object.keys(candidates[0]!).sort()).toEqual([
      'id',
      'listId',
      'listName',
      'sameRepo',
      'title',
    ]);
    const allSql = sqls.join('\n');
    expect(allSql).not.toMatch(/\bnotes\b/);
    expect(allSql).not.toMatch(/\btodo_item_sessions\b/);
  });

  it('caps candidates at 100 while keeping same-repo lists ahead of other lists', async () => {
    const caller = callerFor();
    const general = await caller.lists.create({ name: 'General' });
    const repo = await caller.lists.create({ name: 'Cloud', gitUrl: 'kilo-org/cloud' });
    await db.insert(todo_items).values([
      ...Array.from({ length: 101 }, (_, index) => ({
        list_id: general.id,
        kilo_user_id: USER_ID,
        title: `General ${index}`,
        position: String(index).padStart(4, '0'),
      })),
      ...Array.from({ length: 2 }, (_, index) => ({
        list_id: repo.id,
        kilo_user_id: USER_ID,
        title: `Cloud ${index}`,
        position: String(index).padStart(4, '0'),
      })),
    ]);
    const session = await insertSession({ git_url: 'https://github.com/Kilo-Org/cloud.git' });

    const candidates = await caller.items.candidatesForSession({ sessionId: session.session_id });

    expect(candidates).toHaveLength(100);
    expect(candidates.slice(0, 2).map(candidate => [candidate.title, candidate.sameRepo])).toEqual([
      ['Cloud 0', true],
      ['Cloud 1', true],
    ]);
    expect(candidates.slice(2, 5).map(candidate => candidate.title)).toEqual([
      'General 0',
      'General 1',
      'General 2',
    ]);
    expect(candidates.every((candidate, index) => index < 2 || !candidate.sameRepo)).toBe(true);
    expect(candidates.some(candidate => candidate.title === 'General 100')).toBe(false);
  });

  it('offers the lists of the session’s own organization, not the caller’s other scope', async () => {
    const caller = callerFor();
    const personal = await caller.lists.create({ name: 'Personal' });
    const organization = await caller.lists.create({
      organizationId: ORGANIZATION_ID,
      name: 'Organization',
    });
    await caller.items.create({ listId: personal.id, title: 'Personal task' });
    await caller.items.create({ listId: organization.id, title: 'Organization task' });

    const personalSession = await insertSession();
    const personalCandidates = await caller.items.candidatesForSession({
      sessionId: personalSession.session_id,
    });
    expect(personalCandidates.map(candidate => candidate.listName)).toEqual(['Personal']);

    const organizationSession = await insertSession({ organization_id: ORGANIZATION_ID });
    const organizationCandidates = await caller.items.candidatesForSession({
      sessionId: organizationSession.session_id,
    });
    expect(organizationCandidates.map(candidate => candidate.listName)).toEqual(['Organization']);
  });

  it('offers no personal-list candidates to a session in an organization the caller is not in', async () => {
    const caller = callerFor();
    const personal = await caller.lists.create({ name: 'Personal' });
    await caller.items.create({ listId: personal.id, title: 'Personal task' });
    const session = await insertSession({ organization_id: FOREIGN_ORGANIZATION_ID });

    const candidates = await caller.items.candidatesForSession({
      sessionId: session.session_id,
    });
    expect(candidates).toEqual([]);
  });

  // The session row decides the scope; an extra scope on the wire neither widens nor narrows it.
  it('ignores a caller-supplied scope and keeps the session own organization', async () => {
    const caller = callerFor();
    const personal = await caller.lists.create({ name: 'Personal' });
    const organization = await caller.lists.create({
      organizationId: ORGANIZATION_ID,
      name: 'Organization',
    });
    await caller.items.create({ listId: personal.id, title: 'Personal task' });
    await caller.items.create({ listId: organization.id, title: 'Organization task' });

    const organizationSession = await insertSession({ organization_id: ORGANIZATION_ID });
    const organizationCandidates = await caller.items.candidatesForSession({
      sessionId: organizationSession.session_id,
      // @ts-expect-error the input schema takes no caller-supplied scope, but older clients still send one.
      organizationId: null,
    });
    expect(organizationCandidates.map(candidate => candidate.listName)).toEqual(['Organization']);

    const personalSession = await insertSession();
    const personalCandidates = await caller.items.candidatesForSession({
      sessionId: personalSession.session_id,
      // @ts-expect-error the input schema takes no caller-supplied scope, but older clients still send one.
      organizationId: ORGANIZATION_ID,
    });
    expect(personalCandidates.map(candidate => candidate.listName)).toEqual(['Personal']);
  });
});

describe('todos session candidates', () => {
  it('returns only the narrow unlinked candidates without wide session columns or joins', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'Cloud', gitUrl: 'kilo-org/cloud' });
    const item = await caller.items.create({ listId: list.id, title: 'Cloud task' });
    const session = await insertSession({
      title: 'Cloud session',
      git_url: 'https://github.com/Kilo-Org/cloud.git',
    });

    let candidates: Awaited<ReturnType<typeof caller.items.sessionCandidates>> = [];
    const sqls = await captureSelectSql(async () => {
      candidates = await caller.items.sessionCandidates({ id: item.id });
    });

    expect(candidates).toEqual([
      {
        sessionId: session.session_id,
        title: 'Cloud session',
        gitUrl: 'https://github.com/Kilo-Org/cloud.git',
      },
    ]);
    const allSql = sqls.join('\n');
    expect(allSql).not.toMatch(
      /cloud_agent_worktrees|live_summary|briefing_excerpt|pr_url|last_activity_at/
    );
    expect(allSql).toContain('todo_item_sessions');
    expect(allSql).toMatch(/IS NOT DISTINCT FROM/i);
    expect(allSql).toMatch(/NOT EXISTS/i);
    expect(allSql).toMatch(/ORDER BY .*updated_at.* DESC/i);
    expect(allSql).toMatch(/LIMIT/i);
  });

  it('excludes child, placeholder, other-tenant, and target-linked sessions while keeping other links', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'List' });
    const item = await caller.items.create({ listId: list.id, title: 'Target' });
    const otherItem = await caller.items.create({ listId: list.id, title: 'Other' });
    const visible = await insertSession({ title: 'Visible' });
    await insertSession({
      title: 'Child',
      parent_session_id: visible.session_id,
    });
    await insertSession({
      title: null,
      status: null,
      created_on_platform: 'unknown',
      total_cost_microdollars: null,
    });
    await insertSession({
      title: 'Partial placeholder',
      status: 'idle',
      total_cost_microdollars: null,
    });
    await insertSession({
      title: 'Other tenant',
      organization_id: ORGANIZATION_ID,
    });
    const linkedToTarget = await insertSession({ title: 'Linked target' });
    const linkedToOther = await insertSession({ title: 'Linked other' });
    await db.insert(todo_item_sessions).values([
      {
        kilo_user_id: USER_ID,
        todo_item_id: item.id,
        session_id: linkedToTarget.session_id,
        origin: 'linked',
      },
      {
        kilo_user_id: USER_ID,
        todo_item_id: otherItem.id,
        session_id: linkedToOther.session_id,
        origin: 'linked',
      },
    ]);

    const candidates = await caller.items.sessionCandidates({ id: item.id });
    expect(candidates.map(candidate => candidate.title).sort()).toEqual([
      'Linked other',
      'Partial placeholder',
      'Visible',
    ]);
    expect(candidates.map(candidate => candidate.sessionId)).not.toContain(
      linkedToTarget.session_id
    );

    await expect(
      callerFor(otherUser).items.sessionCandidates({ id: item.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('scopes organization candidates to the list tenant', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({
      organizationId: ORGANIZATION_ID,
      name: 'Organization',
    });
    const item = await caller.items.create({ listId: list.id, title: 'Org task' });
    const organizationSession = await insertSession({
      organization_id: ORGANIZATION_ID,
      title: 'Organization session',
    });
    await insertSession({ title: 'Personal session' });
    await insertSession({
      organization_id: FOREIGN_ORGANIZATION_ID,
      title: 'Foreign session',
    });

    const candidates = await caller.items.sessionCandidates({ id: item.id });
    expect(candidates.map(candidate => candidate.sessionId)).toEqual([
      organizationSession.session_id,
    ]);
  });

  it('filters accepted repository spellings in SQL before the limit and excludes name collisions', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'Notes', gitUrl: 'drain-labs/notes' });
    const item = await caller.items.create({ listId: list.id, title: 'Notes task' });
    const baseTime = Date.parse('2026-01-01T00:00:00Z');
    const collisionIds = Array.from({ length: 60 }, (_, index) => `ses_collision_${index}`);
    await db.insert(cli_sessions_v2).values(
      collisionIds.map((sessionId, index) => ({
        session_id: sessionId,
        kilo_user_id: USER_ID,
        title: `Collision ${index}`,
        created_on_platform: 'cloud-agent-web',
        git_url: 'https://github.com/drain-labs/notes-extra',
        updated_at: new Date(baseTime + (index + 100) * 1000).toISOString(),
      }))
    );

    const olderExact = await insertSession({
      title: 'Exact older',
      git_url: 'https://github.com/Drain-Labs/Notes.git',
      updated_at: new Date(baseTime).toISOString(),
    });
    const variants = [
      'https://github.com/drain-labs/notes.git',
      'https://github.com/drain-labs/notes',
      'ssh://git@github.com/drain-labs/notes.git',
      'git@github.com:drain-labs/notes.git',
      'drain-labs/notes',
      'https://GitHub.com/Drain-Labs/Notes.git',
      'https://gitlab.com/drain-labs/notes/-/tree/main',
    ];
    const variantSessions: Awaited<ReturnType<typeof insertSession>>[] = [];
    for (const [index, gitUrl] of variants.entries()) {
      variantSessions.push(
        await insertSession({
          title: `Variant ${index}`,
          git_url: gitUrl,
          updated_at: new Date(baseTime + (index + 1) * 1000).toISOString(),
        })
      );
    }
    await insertSession({
      title: 'Nested collision',
      git_url: 'https://github.com/other/drain-labs/notes',
      updated_at: new Date(baseTime + 200 * 1000).toISOString(),
    });
    const malformedIds = Array.from({ length: 60 }, (_, index) => `ses_malformed_${index}`);
    await db.insert(cli_sessions_v2).values(
      malformedIds.map((sessionId, index) => ({
        session_id: sessionId,
        kilo_user_id: USER_ID,
        title: `Malformed ${index}`,
        created_on_platform: 'cloud-agent-web',
        git_url: index % 2 === 0 ? 'https:///drain-labs/notes' : 'https://drain-labs/notes',
        updated_at: new Date(baseTime + (index + 300) * 1000).toISOString(),
      }))
    );
    const unparsedSuffixIds = Array.from({ length: 60 }, (_, index) => `ses_unparsed_${index}`);
    await db.insert(cli_sessions_v2).values(
      unparsedSuffixIds.map((sessionId, index) => ({
        session_id: sessionId,
        kilo_user_id: USER_ID,
        title: `Unparsed suffix ${index}`,
        created_on_platform: 'cloud-agent-web',
        git_url: index % 2 === 0 ? 'drain-labs/notes.git' : 'drain-labs/notes?x',
        updated_at: new Date(baseTime + (index + 500) * 1000).toISOString(),
      }))
    );

    const candidates = await caller.items.sessionCandidates({ id: item.id });
    const ids = candidates.map(candidate => candidate.sessionId);
    expect(ids).toContain(olderExact.session_id);
    expect(ids).toEqual(expect.arrayContaining(variantSessions.map(session => session.session_id)));
    expect(ids).not.toContain(collisionIds[0]);
    expect(ids).not.toContain(malformedIds[0]);
    expect(ids).not.toContain(malformedIds[1]);
    expect(ids).not.toContain(unparsedSuffixIds[0]);
    expect(ids).not.toContain(unparsedSuffixIds[1]);
    expect(
      candidates.every(
        candidate => candidate.gitUrl !== 'https://github.com/drain-labs/notes-extra'
      )
    ).toBe(true);

    const unicodeList = await caller.lists.create({
      name: 'Unicode',
      gitUrl: 'org/山田-API',
    });
    const unicodeItem = await caller.items.create({
      listId: unicodeList.id,
      title: 'Unicode task',
    });
    const encoded = await insertSession({
      title: 'Encoded session',
      git_url: 'https://github.com/org/%E5%B1%B1%E7%94%B0-API.git',
    });
    const unicodeCandidates = await caller.items.sessionCandidates({ id: unicodeItem.id });
    expect(unicodeCandidates.map(candidate => candidate.sessionId)).toEqual([encoded.session_id]);

    const foldedList = await caller.lists.create({
      name: 'Folded Unicode',
      gitUrl: 'org/Équipe',
    });
    const foldedItem = await caller.items.create({
      listId: foldedList.id,
      title: 'Folded Unicode task',
    });
    const encodedUpper = await insertSession({
      title: 'Encoded upper session',
      git_url: 'https://github.com/org/%c3%89quipe',
    });
    const foldedCandidates = await caller.items.sessionCandidates({ id: foldedItem.id });
    expect(foldedCandidates.map(candidate => candidate.sessionId)).toEqual([
      encodedUpper.session_id,
    ]);

    const nestedList = await caller.lists.create({
      name: 'Encoded separator',
      gitUrl: 'org/team/repo',
    });
    const nestedItem = await caller.items.create({
      listId: nestedList.id,
      title: 'Encoded separator task',
    });
    const encodedSlash = await insertSession({
      title: 'Encoded slash session',
      git_url: 'https://github.com/org/team%2Frepo.git',
    });
    const nestedCandidates = await caller.items.sessionCandidates({ id: nestedItem.id });
    expect(nestedCandidates.map(candidate => candidate.sessionId)).toEqual([
      encodedSlash.session_id,
    ]);

    const emptySegmentList = await caller.lists.create({
      name: 'Empty segment',
      gitUrl: 'org//repo',
    });
    const emptySegmentItem = await caller.items.create({
      listId: emptySegmentList.id,
      title: 'Empty segment task',
    });
    const encodedEmpty = await insertSession({
      title: 'Encoded empty segment session',
      git_url: 'https://github.com/org/%2Frepo',
    });
    const emptySegmentCandidates = await caller.items.sessionCandidates({
      id: emptySegmentItem.id,
    });
    expect(emptySegmentCandidates.map(candidate => candidate.sessionId)).toEqual([
      encodedEmpty.session_id,
    ]);

    const mixedSlashList = await caller.lists.create({
      name: 'Mixed encoded separator',
      gitUrl: 'org//repo',
    });
    const mixedSlashItem = await caller.items.create({
      listId: mixedSlashList.id,
      title: 'Mixed encoded separator task',
    });
    const mixedSlash = await insertSession({
      title: 'Mixed slash session',
      git_url: 'https://github.com/org//%2Frepo.git',
    });
    const mixedSlashCandidates = await caller.items.sessionCandidates({ id: mixedSlashItem.id });
    expect(mixedSlashCandidates.map(candidate => candidate.sessionId).sort()).toEqual(
      [mixedSlash.session_id, encodedEmpty.session_id].sort()
    );

    const expansionList = await caller.lists.create({
      name: 'Expanding lowercase',
      gitUrl: 'org/İrepo',
    });
    const expansionItem = await caller.items.create({
      listId: expansionList.id,
      title: 'Expanding lowercase task',
    });
    const expansionSession = await insertSession({
      title: 'Expanding lowercase session',
      git_url: 'https://github.com/org/%C4%B0repo.git',
    });
    const expansionCandidates = await caller.items.sessionCandidates({ id: expansionItem.id });
    expect(expansionCandidates.map(candidate => candidate.sessionId)).toEqual([
      expansionSession.session_id,
    ]);

    const kelvinList = await caller.lists.create({
      name: 'Kelvin',
      gitUrl: 'org/K',
    });
    const kelvinItem = await caller.items.create({ listId: kelvinList.id, title: 'Kelvin task' });
    const kelvinSession = await insertSession({
      title: 'Kelvin session',
      git_url: 'https://github.com/org/%E2%84%AA',
    });
    const kelvinCandidates = await caller.items.sessionCandidates({ id: kelvinItem.id });
    expect(kelvinCandidates.map(candidate => candidate.sessionId)).toEqual([
      kelvinSession.session_id,
    ]);
  });

  it('keeps Session Sync hosted sessions when the Postgres row is a placeholder or has stale repo metadata', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'Cloud', gitUrl: 'org/repo' });
    const item = await caller.items.create({ listId: list.id, title: 'Cloud task' });
    const placeholder = await insertSession({
      title: null,
      status: null,
      created_on_platform: 'unknown',
      total_cost_microdollars: null,
      git_url: null,
    });
    const stale = await insertSession({
      title: 'Stale title',
      git_url: 'https://github.com/other/repo.git',
    });
    mockHostedState.configured = true;
    mockReadHostedSessionCandidates.mockResolvedValue({
      ok: true,
      candidates: [placeholder, stale].map((session, index) => ({
        summary: {
          sessionID: session.session_id,
          tenant: { type: 'user', id: USER_ID },
          title: `Hosted ${index}`,
          status: 'idle',
          statusUpdatedAt: null,
          createdAt: index,
          updatedAt: index,
          lastActivityAt: index,
          cloudAgentSessionId: `workspace_${index}`,
          createdOnPlatform: 'cloud-agent-web',
        },
        worktreeId: null,
        gitUrl: 'https://github.com/org/repo.git',
        gitBranch: null,
        run: undefined,
        pr: null,
      })),
    });

    const candidates = await caller.items.sessionCandidates({ id: item.id });
    expect(candidates).toEqual([
      {
        sessionId: stale.session_id,
        title: 'Hosted 1',
        gitUrl: 'https://github.com/org/repo.git',
      },
      {
        sessionId: placeholder.session_id,
        title: 'Hosted 0',
        gitUrl: 'https://github.com/org/repo.git',
      },
    ]);
  });

  it('orders candidates by updated_at descending and caps them at 50', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'List' });
    const item = await caller.items.create({ listId: list.id, title: 'Task' });
    const baseTime = Date.parse('2026-01-01T00:00:00Z');
    await db.insert(cli_sessions_v2).values(
      Array.from({ length: 55 }, (_, index) => ({
        session_id: `ses_recent_${index}`,
        kilo_user_id: USER_ID,
        title: `Recent ${index}`,
        created_on_platform: 'cloud-agent-web',
        updated_at: new Date(baseTime + index * 1000).toISOString(),
      }))
    );

    const candidates = await caller.items.sessionCandidates({ id: item.id });
    expect(candidates).toHaveLength(50);
    expect(candidates[0]?.title).toBe('Recent 54');
    expect(candidates[49]?.title).toBe('Recent 5');
  });
});

describe('todos deletion', () => {
  it('deletes links but keeps sessions when a to-do or list is deleted', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'List' });
    const kept = await caller.items.create({ listId: list.id, title: 'Kept' });
    const removed = await caller.items.create({ listId: list.id, title: 'Removed' });
    const firstSession = await insertSession();
    const secondSession = await insertSession();
    await caller.items.linkSession({
      id: removed.id,
      sessionId: firstSession.session_id,
      origin: 'started',
    });
    await caller.items.linkSession({
      id: kept.id,
      sessionId: secondSession.session_id,
      origin: 'linked',
    });

    await expect(caller.items.delete({ id: removed.id })).resolves.toEqual({ id: removed.id });
    expect((await readLinks()).map(link => link.session_id)).toEqual([secondSession.session_id]);

    await expect(caller.lists.delete({ id: list.id })).resolves.toEqual({ id: list.id });
    expect(await readLinks()).toEqual([]);
    expect(await db.select().from(todo_items).where(eq(todo_items.list_id, list.id))).toEqual([]);
    const sessions = await db
      .select({ sessionId: cli_sessions_v2.session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, USER_ID),
          inArray(cli_sessions_v2.session_id, [firstSession.session_id, secondSession.session_id])
        )
      );
    expect(sessions).toHaveLength(2);
  });

  it('hides the link when its session is deleted', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ name: 'List' });
    const item = await caller.items.create({ listId: list.id, title: 'Item' });
    const session = await insertSession();
    await caller.items.linkSession({
      id: item.id,
      sessionId: session.session_id,
      origin: 'linked',
    });

    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, session.session_id));

    expect((await caller.items.get({ id: item.id })).sessions).toEqual([]);
    // The link keeps its session identity without a foreign key, so the reader hides it by join.
    expect((await readLinks()).map(link => link.session_id)).toEqual([session.session_id]);
  });
});

describe('todos move edge cases', () => {
  it('rejects self and cross-scope neighbours and short-circuits no-op moves', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ organizationId: ORGANIZATION_ID, name: 'Org' });
    const otherList = await caller.lists.create({ organizationId: ORGANIZATION_ID, name: 'Other' });
    const personalList = await caller.lists.create({ name: 'Personal' });
    const item = await caller.items.create({ listId: list.id, title: 'Item' });
    const otherItem = await caller.items.create({ listId: otherList.id, title: 'Other item' });
    const personalItem = await caller.items.create({
      listId: personalList.id,
      title: 'Personal item',
    });

    await expect(caller.lists.move({ id: list.id, beforeId: list.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(caller.items.move({ id: item.id, beforeId: item.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(caller.items.move({ id: item.id, beforeId: otherItem.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      caller.items.move({ id: item.id, beforeId: personalItem.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const itemNoop = await caller.items.move({ id: item.id, beforeId: null, afterId: null });
    expect(itemNoop.position).toBe(item.position);
    const listNoop = await caller.lists.move({ id: list.id, beforeId: null, afterId: null });
    expect(listNoop.position).toBe(list.position);
  });
});

describe('todos transaction structure', () => {
  it('authorizes outside advisory-locked transactions and bounds transaction queries', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ organizationId: ORGANIZATION_ID, name: 'Org' });
    const otherList = await caller.lists.create({
      organizationId: ORGANIZATION_ID,
      name: 'Other org',
    });
    const itemA = await caller.items.create({ listId: list.id, title: 'A' });
    const itemB = await caller.items.create({ listId: list.id, title: 'B' });
    const session = await insertSession({ organization_id: ORGANIZATION_ID });

    const bounded = [
      {
        name: 'lists.move',
        run: () => caller.lists.move({ id: otherList.id, beforeId: list.id, afterId: null }),
        transactions: 1,
        queries: { execute: 1, select: 2, insert: 0, update: 1, delete: 0 },
      },
      {
        name: 'items.create',
        run: () => caller.items.create({ listId: list.id, title: 'C' }),
        transactions: 1,
        queries: { execute: 1, select: 1, insert: 1, update: 0, delete: 0 },
      },
      {
        name: 'items.move',
        run: () => caller.items.move({ id: itemA.id, beforeId: itemB.id, afterId: null }),
        transactions: 1,
        queries: { execute: 1, select: 2, insert: 0, update: 1, delete: 0 },
      },
      {
        name: 'items.linkSession',
        run: () =>
          caller.items.linkSession({
            id: itemA.id,
            sessionId: session.session_id,
            origin: 'linked',
          }),
        transactions: 0,
        queries: { execute: 0, select: 0, insert: 0, update: 0, delete: 0 },
      },
    ];

    for (const testCase of bounded) {
      const observed = await observeTransaction(testCase.run);
      expect(observed.transactions).toBe(testCase.transactions);
      expect(observed.queries).toEqual(testCase.queries);
      expect(observed.ensureCalls).toBe(1);
      expect(observed.ensureCallsInsideTransaction).toBe(0);
      expect(observed.outerDbCallsInsideTransaction).toBe(0);
    }

    const listNoop = await observeTransaction(() =>
      caller.lists.move({ id: list.id, beforeId: null, afterId: null })
    );
    expect(listNoop.transactions).toBe(0);
    expect(listNoop.ensureCalls).toBe(1);

    const itemNoop = await observeTransaction(() =>
      caller.items.move({ id: itemA.id, beforeId: null, afterId: null })
    );
    expect(itemNoop.transactions).toBe(0);
    expect(itemNoop.ensureCalls).toBe(1);
  });

  it('checks organization access at most once for the remaining org-scoped mutations', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ organizationId: ORGANIZATION_ID, name: 'Org' });
    const item = await caller.items.create({ listId: list.id, title: 'Item' });
    const session = await insertSession({ organization_id: ORGANIZATION_ID });

    const operations = [
      {
        name: 'lists.update',
        run: () => caller.lists.update({ id: list.id, name: 'Renamed' }),
      },
      {
        name: 'items.update',
        run: () => caller.items.update({ id: item.id, title: 'Renamed item' }),
      },
      {
        name: 'items.linkSession',
        run: () =>
          caller.items.linkSession({
            id: item.id,
            sessionId: session.session_id,
            origin: 'linked',
          }),
      },
      {
        name: 'items.unlinkSession',
        run: () => caller.items.unlinkSession({ id: item.id, sessionId: session.session_id }),
      },
      {
        name: 'items.delete',
        run: () => caller.items.delete({ id: item.id }),
      },
    ];

    for (const operation of operations) {
      const observed = await observeTransaction(operation.run);
      expect(observed.ensureCalls).toBe(1);
      expect(observed.ensureCallsInsideTransaction).toBe(0);
      expect(observed.outerDbCallsInsideTransaction).toBe(0);
    }
  });

  it('loads linked sessions without joining item and list tables', async () => {
    const caller = callerFor();
    const list = await caller.lists.create({ organizationId: ORGANIZATION_ID, name: 'Org' });
    const item = await caller.items.create({ listId: list.id, title: 'Item' });
    const session = await insertSession({ organization_id: ORGANIZATION_ID });
    await caller.items.linkSession({
      id: item.id,
      sessionId: session.session_id,
      origin: 'linked',
    });

    const sqls = await captureSelectSql(() => caller.items.get({ id: item.id }));
    const linkedSessionsSql = sqls.find(query => query.includes('todo_item_sessions'));
    expect(linkedSessionsSql).toBeDefined();
    expect(linkedSessionsSql).toContain('cli_sessions_v2');
    expect(linkedSessionsSql).not.toMatch(/\btodo_items\b/);
    expect(linkedSessionsSql).not.toMatch(/\btodo_lists\b/);
  });
});
