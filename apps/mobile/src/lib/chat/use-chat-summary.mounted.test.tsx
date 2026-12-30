/* eslint-disable typescript-eslint/no-deprecated -- the DOM-free `test-renderer` mounts React trees under vitest (see src/test/render-with-providers.tsx) */
/* eslint-disable import/no-nodejs-modules -- runs the real SQLite chat migrations under vitest */
/* eslint-disable max-lines -- one real-SQL harness covers the mounted summary hook across lifecycle cases */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { SessionStore, type Turn } from '@kilocode/harness-sdk';
import { layerNodeStore } from '@kilocode/harness-sdk/plugins/store/node';
import { Effect } from 'effect';
import { createElement, useState } from 'react';
import { monotonicFactory } from 'ulid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';
import { type ChatDatabase, moveChat, rememberChat, summaryOfChat } from './store';
import { rememberAsked, rememberFirstQuestion } from './pending';
import { type ChatPlace } from './scope';
import { change, forgetState, moveState, notifyChatSummaryChanged } from './state';
import { type ChatList, type ChatSummaryView, useChatList, useChatSummary } from './use-chat';

const kv = vi.hoisted(() => ({
  entries: new Map<string, string>(),
  getItemsCalls: [] as { readonly scope: string; readonly keys: number }[],
  db: null as unknown,
}));

const registry = vi.hoisted(() => ({
  prepare: vi.fn<(place: unknown) => Promise<void>>(),
  release: vi.fn<(sessionId: string) => Promise<void>>(),
}));

vi.mock('./registry', () => ({
  enterChat: () => Promise.resolve(undefined),
  prepareChats: registry.prepare,
  releaseChat: registry.release,
  retryChat: () => Promise.resolve(undefined),
  say: () => Promise.resolve(undefined),
  startChat: () => Promise.resolve('started'),
  stopChat: () => Promise.resolve(undefined),
}));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: async () => {
    await Promise.resolve();
    return kv.db;
  },
  getItem: async (scope: string, key: string) => {
    await Promise.resolve();
    return kv.entries.get(`${scope}:${key}`) ?? null;
  },
  getItems: async (scope: string, keys: readonly string[]) => {
    await Promise.resolve();
    kv.getItemsCalls.push({ scope, keys: keys.length });
    const found = new Map<string, string>();
    for (const key of new Set(keys)) {
      const value = kv.entries.get(`${scope}:${key}`);
      if (value !== undefined) {
        found.set(key, value);
      }
    }
    return found;
  },
  setItem: async (scope: string, key: string, value: string) => {
    await Promise.resolve();
    kv.entries.set(`${scope}:${key}`, value);
  },
  removeItem: async (scope: string, key: string) => {
    await Promise.resolve();
    kv.entries.delete(`${scope}:${key}`);
  },
  removeKeyPrefix: async (scope: string, prefix: string) => {
    await Promise.resolve();
    const fullPrefix = `${scope}:${prefix}`;
    for (const key of kv.entries.keys()) {
      if (key.startsWith(fullPrefix)) {
        kv.entries.delete(key);
      }
    }
  },
  removeItemIfValue: async (scope: string, key: string, value: string) => {
    await Promise.resolve();
    if (kv.entries.get(`${scope}:${key}`) !== value) {
      return false;
    }
    kv.entries.delete(`${scope}:${key}`);
    return true;
  },
  listEntries: async (scope: string) => {
    await Promise.resolve();
    const prefix = `${scope}:`;
    return [...kv.entries.keys()]
      .filter(full => full.startsWith(prefix))
      .map(full => ({ k: full.slice(prefix.length), updatedAt: 0 }));
  },
}));
vi.mock('@/lib/context-scope', () => ({
  getAuthenticatedOwner: () => ({ authEpoch: 0, generation: 0, userId: 'u1', restored: false }),
  subscribeAuthenticatedOwner: () => () => undefined,
}));
vi.mock('@/lib/hooks/use-restored-account-id', () => ({
  useRestoredAccountId: () => 'u1',
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: null }),
}));

const CHATS = [
  '0001_safe_hellfire_club.sql',
  '0002_majestic_old_lace.sql',
  '0003_quick_chat_titles.sql',
]
  .map(file => readFileSync(new URL(`../../../drizzle/${file}`, import.meta.url), 'utf8'))
  .join('--> statement-breakpoint');

const nextId = monotonicFactory();

const said = (sessionId: string, role: Turn['role'], body: string): Turn => ({
  id: nextId(),
  sessionId,
  role,
  parts: [{ id: nextId(), kind: 'text', body }],
});

const personal: ChatPlace = { chatScope: 'u1:personal', org: { kind: 'personal' } };
const organization: ChatPlace = {
  chatScope: 'u1:org-1',
  org: { kind: 'organization', id: 'org-1' },
};

let database = new DatabaseSync(':memory:');
let reads: { readonly source: string; readonly rows: number }[] = [];
let trackedSessions: string[] = [];
let unmounts: (() => void)[] = [];

const chatDatabase = (source: DatabaseSync): ChatDatabase => {
  const plain: ChatDatabase = {
    getAllSync: <T,>(query: string, params: (string | number)[]) =>
      source.prepare(query).all(...params) as T[],
    runSync: (query: string, params: (string | number)[]) => {
      source.prepare(query).run(...params);
    },
    withTransactionSync: (work: () => void) => {
      source.exec('begin');
      try {
        work();
        source.exec('commit');
      } catch (error) {
        source.exec('rollback');
        throw error;
      }
    },
    isInTransactionSync: () => source.isTransaction,
  };
  return {
    ...plain,
    getAllSync: <T,>(query: string, params: (string | number)[]) => {
      const result = plain.getAllSync<T>(query, params);
      reads.push({ source: query, rows: result.length });
      return result;
    },
  };
};

let db: ChatDatabase = chatDatabase(database);

const write = async (work: Effect.Effect<void, unknown, SessionStore>) => {
  await Effect.runPromise(Effect.provide(work, layerNodeStore(database)) as Effect.Effect<void>);
};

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

const emptySession = (sessionId: string, model = 'kilo/one') =>
  Effect.gen(function* opening() {
    const store = yield* SessionStore;
    yield* store.create({ id: sessionId, system: 'be brief', model });
    yield* store.flush();
  });

type Target = { readonly place: ChatPlace | null; readonly sessionId: string };

function Probe({
  place,
  sessionId,
  onView,
}: Target & { readonly onView: (view: ChatSummaryView) => void }) {
  const view = useChatSummary(place, sessionId);
  onView(view);
  return null;
}

function Harness({
  initial,
  onView,
  control,
}: {
  readonly initial: Target;
  readonly onView: (view: ChatSummaryView) => void;
  readonly control: { set?: (next: Target) => void };
}) {
  const [target, setTarget] = useState(initial);
  control.set = setTarget;
  return createElement(Probe, { ...target, onView });
}

type DualView = { readonly list: ChatList; readonly summary: ChatSummaryView };

function DualProbe({
  place,
  sessionId,
  onView,
}: Target & { readonly onView: (view: DualView) => void }) {
  const list = useChatList(place);
  const summary = useChatSummary(place, sessionId);
  onView({ list, summary });
  return null;
}

async function mountSummary(initial: Target) {
  let latest: ChatSummaryView = {
    summary: null,
    rename: () => Promise.resolve(),
  };
  const control: { set?: (next: Target) => void } = {};
  const view = await renderWithProviders(
    createElement(Harness, {
      initial,
      onView: next => {
        latest = next;
      },
      control,
    })
  );
  unmounts.push(view.unmount);
  return {
    view,
    control,
    latest: () => latest,
  };
}

async function mountBoth(initial: Target) {
  let latest: DualView | null = null;
  const view = await renderWithProviders(
    createElement(DualProbe, {
      ...initial,
      onView: next => {
        latest = next;
      },
    })
  );
  unmounts.push(view.unmount);
  return {
    view,
    latest: () => {
      if (latest === null) {
        throw new Error('the dual probe did not render');
      }
      return latest;
    },
  };
}

const settle = async () => {
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
};

beforeEach(async () => {
  kv.entries.clear();
  kv.getItemsCalls.length = 0;
  registry.prepare.mockReset();
  registry.prepare.mockImplementation(() => Promise.resolve());
  registry.release.mockReset();
  registry.release.mockImplementation(() => Promise.resolve());
  reads = [];
  trackedSessions = [];
  unmounts = [];
  database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  for (const statement of CHATS.split('--> statement-breakpoint')) {
    database.exec(statement);
  }
  db = chatDatabase(database);
  kv.db = db;
  await write(Effect.void);
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) {
    unmount();
  }
  for (const sessionId of trackedSessions.splice(0)) {
    forgetState(sessionId);
  }
});

describe('the mounted chat summary', () => {
  it('reads only the open chat row and no fallback keys for a titled chat in a shared scope', async () => {
    for (let index = 1; index <= 8; index += 1) {
      const sessionId = `chat-${index}`;
      trackedSessions.push(sessionId);
      // eslint-disable-next-line no-await-in-loop -- each chat is written before the next fixture row
      await write(conversation(sessionId, 'kilo/one', `question ${index}`));
      rememberChat(db, { sessionId, scope: personal.chatScope, at: index });
    }
    reads = [];
    kv.getItemsCalls.length = 0;

    const mounted = await mountSummary({ place: personal, sessionId: 'chat-5' });
    await waitFor(() => mounted.latest().summary?.title === 'question 5');

    expect(mounted.latest().summary).toEqual({ sessionId: 'chat-5', title: 'question 5' });
    expect(reads).toHaveLength(1);
    expect(reads[0]?.rows).toBe(1);
    expect(reads[0]?.source).toContain('where chats.scope = ? and chats.session_id = ?');
    expect(kv.getItemsCalls).toEqual([]);
  });

  it('reads at most one fallback key per stage for an untitled open chat', async () => {
    trackedSessions.push('fresh');
    await write(emptySession('fresh'));
    rememberChat(db, { sessionId: 'fresh', scope: personal.chatScope, at: 1 });
    await rememberAsked('fresh', {
      text: 'pending first question',
      model: 'kilo/one',
      effort: null,
      images: [],
    });
    reads = [];
    kv.getItemsCalls.length = 0;

    const mounted = await mountSummary({ place: personal, sessionId: 'fresh' });
    await waitFor(() => mounted.latest().summary?.title === 'pending first question');

    expect(reads).toHaveLength(1);
    expect(reads[0]?.rows).toBe(1);
    expect(kv.getItemsCalls.length).toBeLessThanOrEqual(3);
    expect(kv.getItemsCalls.every(call => call.keys === 1)).toBe(true);
  });

  it('keeps missing and wrong-scope sessions absent', async () => {
    trackedSessions.push('scoped');
    await write(conversation('scoped', 'kilo/one', 'private question'));
    rememberChat(db, { sessionId: 'scoped', scope: personal.chatScope, at: 1 });

    const mounted = await mountSummary({ place: personal, sessionId: 'missing' });
    await waitFor(() => reads.length > 0);
    await settle();
    expect(mounted.latest().summary).toBeNull();

    await act(async () => {
      mounted.control.set?.({ place: organization, sessionId: 'scoped' });
      await Promise.resolve();
    });
    await waitFor(() => reads.length >= 2);
    await settle();
    expect(mounted.latest().summary).toBeNull();
  });

  it('refreshes both the detail and the list on rename, and clears the detail on delete', async () => {
    trackedSessions.push('renamed');
    await write(conversation('renamed', 'kilo/one', 'original question'));
    rememberChat(db, { sessionId: 'renamed', scope: personal.chatScope, at: 1 });

    const mounted = await mountBoth({ place: personal, sessionId: 'renamed' });
    await waitFor(() => mounted.latest().summary.summary?.title === 'original question');
    await waitFor(() => mounted.latest().list.chats.length === 1);

    await act(async () => {
      await mounted.latest().summary.rename('  Exact name  ');
    });
    await waitFor(() => mounted.latest().summary.summary?.title === '  Exact name  ');
    await waitFor(() => mounted.latest().list.chats[0]?.title === '  Exact name  ');
    expect(summaryOfChat(db, personal.chatScope, 'renamed')?.title).toBe('  Exact name  ');

    await act(async () => {
      await mounted.latest().list.remove('renamed');
    });
    await waitFor(() => mounted.latest().summary.summary === null);
    await waitFor(() => mounted.latest().list.chats.length === 0);
  });

  it('follows chained moves and resolves the moved session when renaming', async () => {
    trackedSessions.push('move-one', 'move-two', 'move-three');
    await write(conversation('move-one', 'kilo/one', 'one'));
    await write(conversation('move-two', 'kilo/two', 'two'));
    await write(conversation('move-three', 'kilo/one', 'three'));
    rememberChat(db, { sessionId: 'move-one', scope: personal.chatScope, at: 1 });

    const mounted = await mountSummary({ place: personal, sessionId: 'move-one' });
    await waitFor(() => mounted.latest().summary?.title === 'one');

    moveChat(db, { from: 'move-one', to: 'move-two', at: 2 });
    moveState('move-one', 'move-two');
    moveChat(db, { from: 'move-two', to: 'move-three', at: 3 });
    moveState('move-two', 'move-three');
    await waitFor(() => mounted.latest().summary?.sessionId === 'move-three');
    await waitFor(() => mounted.latest().summary?.title === 'three');

    await act(async () => {
      await mounted.latest().rename('After the chain');
    });
    await waitFor(() => mounted.latest().summary?.title === 'After the chain');

    expect(summaryOfChat(db, personal.chatScope, 'move-three')?.title).toBe('After the chain');
    expect(summaryOfChat(db, personal.chatScope, 'move-one')).toBeNull();
  });

  it('picks up a first-question title on a working transition, not for streamed deltas or unrelated chats', async () => {
    trackedSessions.push('sending', 'unrelated');
    await write(emptySession('sending'));
    await write(emptySession('unrelated'));
    rememberChat(db, { sessionId: 'sending', scope: personal.chatScope, at: 1 });
    rememberChat(db, { sessionId: 'unrelated', scope: personal.chatScope, at: 2 });

    const mounted = await mountSummary({ place: personal, sessionId: 'sending' });
    await waitFor(() => mounted.latest().summary !== null);
    expect(mounted.latest().summary).toEqual({ sessionId: 'sending', title: '' });

    await act(async () => {
      await rememberFirstQuestion('sending', 'first question');
      change('sending', { status: 'working' });
    });
    await waitFor(() => mounted.latest().summary?.title === 'first question');
    const prepared = registry.prepare.mock.calls.length;
    const queried = reads.length;

    await act(() => {
      change('unrelated', { status: 'working' });
      change('sending', { asked: 'streamed delta' });
    });
    await settle();
    expect(registry.prepare.mock.calls.length).toBe(prepared);
    expect(reads.length).toBe(queried);
    expect(mounted.latest().summary?.title).toBe('first question');

    await act(() => {
      notifyChatSummaryChanged('sending');
    });
    await waitFor(() => registry.prepare.mock.calls.length > prepared);
    await waitFor(() => reads.length > queried);
  });

  it('shows the cached list title while the open chat read is pending', async () => {
    trackedSessions.push('cached');
    await write(conversation('cached', 'kilo/one', 'stored title'));
    rememberChat(db, { sessionId: 'cached', scope: personal.chatScope, at: 1 });
    let release: () => void = () => undefined;
    registry.prepare.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(
      ['chats', personal.chatScope],
      [
        {
          sessionId: 'cached',
          model: 'kilo/one',
          title: 'from the list',
          preview: '',
          updatedAt: 1,
        },
      ]
    );
    let latest: ChatSummaryView = { summary: null, rename: () => Promise.resolve() };
    const mounted = await renderWithProviders(
      createElement(Probe, {
        place: personal,
        sessionId: 'cached',
        onView: next => {
          latest = next;
        },
      }),
      { queryClient }
    );
    unmounts.push(mounted.unmount);

    expect(latest.summary).toEqual({ sessionId: 'cached', title: 'from the list' });
    release();
    await waitFor(() => latest.summary?.title === 'stored title');
  });

  it('keeps the last summary when a refresh read fails', async () => {
    trackedSessions.push('retained');
    await write(conversation('retained', 'kilo/one', 'kept title'));
    rememberChat(db, { sessionId: 'retained', scope: personal.chatScope, at: 1 });

    const mounted = await mountSummary({ place: personal, sessionId: 'retained' });
    await waitFor(() => mounted.latest().summary?.title === 'kept title');

    registry.prepare.mockRejectedValueOnce(new Error('database unavailable'));
    await act(() => {
      notifyChatSummaryChanged('retained');
    });
    await settle();

    expect(mounted.latest().summary).toEqual({ sessionId: 'retained', title: 'kept title' });
  });

  it('keeps the previous title visible while a move refresh is pending', async () => {
    trackedSessions.push('move-swap-one', 'move-swap-two');
    await write(conversation('move-swap-one', 'kilo/one', 'one'));
    await write(conversation('move-swap-two', 'kilo/two', 'two'));
    rememberChat(db, { sessionId: 'move-swap-one', scope: personal.chatScope, at: 1 });

    const mounted = await mountSummary({ place: personal, sessionId: 'move-swap-one' });
    await waitFor(() => mounted.latest().summary?.title === 'one');

    let release: () => void = () => undefined;
    registry.prepare.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    await act(() => {
      moveChat(db, { from: 'move-swap-one', to: 'move-swap-two', at: 2 });
      moveState('move-swap-one', 'move-swap-two');
    });

    expect(mounted.latest().summary).toEqual({ sessionId: 'move-swap-one', title: 'one' });
    release();
    await waitFor(() => mounted.latest().summary?.sessionId === 'move-swap-two');
    await waitFor(() => mounted.latest().summary?.title === 'two');
  });

  it('discards a stale read after a scope change', async () => {
    trackedSessions.push('personal-chat', 'org-chat');
    await write(conversation('personal-chat', 'kilo/one', 'personal title'));
    await write(conversation('org-chat', 'kilo/one', 'organization title'));
    rememberChat(db, { sessionId: 'personal-chat', scope: personal.chatScope, at: 1 });
    rememberChat(db, { sessionId: 'org-chat', scope: organization.chatScope, at: 2 });

    let release: () => void = () => undefined;
    registry.prepare.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    const mounted = await mountSummary({ place: personal, sessionId: 'personal-chat' });
    await waitFor(() => registry.prepare.mock.calls.length === 1);

    await act(async () => {
      mounted.control.set?.({ place: organization, sessionId: 'org-chat' });
      await Promise.resolve();
    });
    await waitFor(() => mounted.latest().summary?.title === 'organization title');

    release();
    await settle();
    expect(mounted.latest().summary).toEqual({
      sessionId: 'org-chat',
      title: 'organization title',
    });
    expect(reads.filter(read => read.source.includes('chats.session_id = ?'))).toHaveLength(1);
  });

  it('discards a read that finishes after unmount and removes its subscription', async () => {
    trackedSessions.push('unmounted');
    await write(conversation('unmounted', 'kilo/one', 'late title'));
    rememberChat(db, { sessionId: 'unmounted', scope: personal.chatScope, at: 1 });

    let release: () => void = () => undefined;
    registry.prepare.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    const mounted = await mountSummary({ place: personal, sessionId: 'unmounted' });
    await waitFor(() => registry.prepare.mock.calls.length === 1);

    mounted.view.unmount();
    unmounts = unmounts.filter(unmount => unmount !== mounted.view.unmount);
    release();
    await settle();
    expect(reads).toHaveLength(0);

    notifyChatSummaryChanged('unmounted');
    await settle();
    expect(registry.prepare.mock.calls.length).toBe(1);
  });
});
