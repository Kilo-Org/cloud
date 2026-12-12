import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ActiveSession } from './useActiveSessions';
import type { useActiveSessions as UseActiveSessions } from './useActiveSessions';

type Listener = (event: { event: string; data?: unknown }) => void;

type Read = {
  keyHash: string;
  resolve: (sessions: ActiveSession[]) => void;
  reject: (error: Error) => void;
  aborted: boolean;
};

const emitter: { listener?: Listener; connection?: (connected: boolean) => void } = {};
let reads: Read[] = [];

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    activeSessions: {
      list: {
        queryOptions: (input?: unknown) => ({
          queryKey: ['activeSessions', 'list', input],
          queryFn: ({ signal, queryKey }: { signal?: AbortSignal; queryKey: readonly unknown[] }) =>
            new Promise<{ sessions: ActiveSession[] }>((resolve, reject) => {
              const read: Read = {
                keyHash: JSON.stringify(queryKey),
                resolve: sessions => resolve({ sessions }),
                reject,
                aborted: false,
              };
              reads.push(read);
              // Model a real tRPC read: the push's cancel aborts it, which is
              // what lets the read after the push start.
              signal?.addEventListener('abort', () => {
                read.aborted = true;
                reject(new DOMException('aborted', 'AbortError'));
              });
            }),
        }),
      },
    },
  }),
}));

jest.mock('../CloudAgentProvider', () => ({
  useUserWebConnection: () => ({
    onSystemEvent: (listener: Listener) => {
      emitter.listener = listener;
      return () => undefined;
    },
    onConnectionChange: (listener: (connected: boolean) => void) => {
      emitter.connection = listener;
      return () => undefined;
    },
  }),
}));

let useActiveSessions: typeof UseActiveSessions;

beforeAll(async () => {
  ({ useActiveSessions } = await import('./useActiveSessions'));
});

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & { Event: typeof Event };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'navigator',
    'self',
  ]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const replacements = {
    React,
    window,
    document,
    self: window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }
  Object.defineProperty(globals, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

const SESSION_ID = 'ses_12345678901234567890123456';
const FENCE = '11111111-1111-4111-8111-111111111111';
const ORG_INPUT = { organizationId: 'org-1' };
const ORG_A_INPUT = { organizationId: 'org-a' };
const ORG_B_INPUT = { organizationId: 'org-b' };
const SCOPED_PERSONAL_INPUT = { organizationId: null };

function keyHashOf(input: unknown): string {
  return JSON.stringify(['activeSessions', 'list', input]);
}

function readsFor(keyHash: string): Read[] {
  return reads.filter(read => read.keyHash === keyHash);
}

function lastReadFor(keyHash: string): Read {
  const found = readsFor(keyHash).at(-1);
  if (!found) throw new Error(`missing read for ${keyHash}`);
  return found;
}

function row(status: string, organizationId: string | null): ActiveSession {
  return {
    id: SESSION_ID,
    status,
    title: 'Roster row',
    connectionId: FENCE,
    organizationId,
    scopedRosterWorktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
    scopedRosterFence: FENCE,
    createdOnPlatform: 'web',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:05:00.000Z',
  };
}

/**
 * A remote CLI row. The roster read does not set `includeCloudAgentSessions`, so it cannot return
 * a hosted chat; a hosted chat's status is covered by the workspace sidebar read.
 */
function cliRow(status: string, organizationId: string | null): ActiveSession {
  return {
    id: SESSION_ID,
    status,
    title: 'Remote CLI session',
    connectionId: FENCE,
    organizationId,
    createdOnPlatform: 'cli',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:05:00.000Z',
  };
}

function statusPush(status: string, organizationId: string | null) {
  return {
    event: 'session.status.updated',
    data: {
      source: 'v2',
      session: {
        source: 'v2',
        sessionId: SESSION_ID,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:06:00.000Z',
        title: 'Roster row',
        createdOnPlatform: 'web',
        organizationId,
        gitUrl: null,
        gitBranch: null,
        parentSessionId: null,
        worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        status,
        statusUpdatedAt: '2026-12-01T00:06:00.000Z',
      },
      previousStatus: status === 'busy' ? 'idle' : 'busy',
      status,
      statusUpdatedAt: '2026-12-01T00:06:00.000Z',
      changedAt: '2026-12-01T00:06:00.000Z',
    },
  };
}

function rosterPush(organizationId: string | null, worktreeId: string | null = null) {
  return { event: 'cloud.roster.changed', data: { v: 1, organizationId, worktreeId } };
}

function refusal(): Error {
  return Object.assign(new Error('roster refused'), { data: { code: 'FORBIDDEN' } });
}

async function settle(times = 8) {
  for (let index = 0; index < times; index++) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

async function waitForInvalidationWindow() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 320));
  });
  await settle();
}

describe('useActiveSessions push invalidation', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;

  function Harness({
    organizationId,
    tenant,
    scoped,
  }: {
    organizationId?: string;
    tenant?: string | null;
    scoped: boolean;
  }) {
    useActiveSessions({ organizationId, tenant, scoped, paused: false });
    return null;
  }

  function render(props: { organizationId?: string; tenant?: string | null; scoped: boolean }) {
    act(() =>
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Harness, props))
      )
    );
  }

  function cached(keyHash: string): ActiveSession[] {
    return (
      (
        queryClient.getQueryData(JSON.parse(keyHash) as unknown[]) as {
          sessions?: ActiveSession[];
        }
      )?.sessions ?? []
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    emitter.listener = undefined;
    emitter.connection = undefined;
    reads = [];
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it('lets a push on an already-connected socket outlive a delayed mount read', async () => {
    const key = keyHashOf(ORG_INPUT);
    render({ organizationId: 'org-1', tenant: 'org-1', scoped: false });
    await settle();
    if (!emitter.listener) throw new Error('roster did not subscribe');
    expect(readsFor(key)).toHaveLength(1);

    // The mount read is still pending when the push arrives. The push is a read
    // trigger: it cancels the pending read and starts a fresh one.
    await act(async () => {
      emitter.listener?.(statusPush('busy', 'org-1'));
    });
    await waitForInvalidationWindow();

    // The invalidation aborts the delayed read and starts a new one, so the
    // delayed response cannot set the roster.
    expect(readsFor(key).length).toBeGreaterThanOrEqual(2);
    lastReadFor(key).resolve([row('busy', 'org-1')]);
    await settle();

    expect(cached(key).map(session => session.status)).toEqual(['busy']);
  });

  it('invalidates the tenant roster on a roster push even when no row is shown', async () => {
    const key = keyHashOf(ORG_INPUT);
    render({ organizationId: 'org-1', tenant: 'org-1', scoped: false });
    await settle();
    if (!emitter.listener) throw new Error('roster did not subscribe');
    lastReadFor(key).resolve([]);
    await settle();
    expect(readsFor(key)).toHaveLength(1);

    // A hosted chat has no legacy row, so no shown row matches; the tenant match is the trigger.
    await act(async () => {
      emitter.listener?.(rosterPush('org-1'));
    });
    await waitForInvalidationWindow();

    expect(readsFor(key).length).toBeGreaterThanOrEqual(2);
    // The roster read is the remote CLI list; a hosted status is read by the workspace sidebar.
    lastReadFor(key).resolve([cliRow('busy', 'org-1')]);
    await settle();
    expect(cached(key).map(session => session.status)).toEqual(['busy']);
  });

  it('ignores a roster push for another tenant', async () => {
    const key = keyHashOf(ORG_INPUT);
    render({ organizationId: 'org-1', tenant: 'org-1', scoped: false });
    await settle();
    if (!emitter.listener) throw new Error('roster did not subscribe');
    lastReadFor(key).resolve([]);
    await settle();
    expect(readsFor(key)).toHaveLength(1);

    await act(async () => {
      emitter.listener?.(rosterPush('org-2'));
    });
    await waitForInvalidationWindow();

    expect(readsFor(key)).toHaveLength(1);
  });

  it('invalidates the personal roster only on a personal roster push', async () => {
    const key = keyHashOf(undefined);
    render({ scoped: false });
    await settle();
    if (!emitter.listener) throw new Error('roster did not subscribe');
    lastReadFor(key).resolve([]);
    await settle();
    expect(readsFor(key)).toHaveLength(1);

    // An organization frame is not this roster's state.
    await act(async () => {
      emitter.listener?.(rosterPush('org-1'));
    });
    await waitForInvalidationWindow();
    expect(readsFor(key)).toHaveLength(1);

    // The personal frame names a null tenant, which is this roster's own scope.
    await act(async () => {
      emitter.listener?.(rosterPush(null));
    });
    await waitForInvalidationWindow();
    expect(readsFor(key).length).toBeGreaterThanOrEqual(2);
    // The roster read is the remote CLI list; a hosted status is read by the workspace sidebar.
    lastReadFor(key).resolve([cliRow('busy', null)]);
    await settle();
    expect(cached(key).map(session => session.status)).toEqual(['busy']);
  });

  it('keeps a refused organization read authoritative after a push', async () => {
    const key = keyHashOf(ORG_INPUT);
    render({ organizationId: 'org-1', tenant: 'org-1', scoped: false });
    await settle();
    if (!emitter.listener) throw new Error('roster did not subscribe');
    lastReadFor(key).reject(refusal());
    await settle();

    expect(queryClient.getQueryState(JSON.parse(key) as unknown[])?.status).toBe('error');

    await act(async () => {
      emitter.listener?.(statusPush('busy', 'org-1'));
    });
    await waitForInvalidationWindow();
    const reread = readsFor(key).at(-1);
    if (reread && readsFor(key).length > 1) reread.reject(refusal());
    await settle();

    expect(queryClient.getQueryState(JSON.parse(key) as unknown[])?.status).toBe('error');
    expect(queryClient.getQueryData(JSON.parse(key) as unknown[])).toBeUndefined();
    expect(cached(key)).toEqual([]);
  });

  it('invalidates the key captured when a push arrives, not the key after a scope change', async () => {
    const keyA = keyHashOf(ORG_A_INPUT);
    const keyB = keyHashOf(ORG_B_INPUT);
    render({ organizationId: 'org-a', tenant: 'org-a', scoped: false });
    await settle();
    if (!emitter.listener) throw new Error('roster did not subscribe');
    expect(readsFor(keyA)).toHaveLength(1);

    await act(async () => {
      emitter.listener?.(statusPush('busy', 'org-a'));
    });

    // The user switches tenant inside the coalescing window.
    render({ organizationId: 'org-b', tenant: 'org-b', scoped: false });
    await settle();
    expect(readsFor(keyB)).toHaveLength(1);

    await waitForInvalidationWindow();

    // The scheduled invalidation belongs to the old key: it must not cancel or
    // invalidate the new scope's read.
    expect(queryClient.getQueryState(JSON.parse(keyB) as unknown[])?.isInvalidated).toBeFalsy();
    const readB = lastReadFor(keyB);
    expect(readB.aborted).toBe(false);
    expect(queryClient.getQueryState(JSON.parse(keyA) as unknown[])?.isInvalidated).toBe(true);

    readB.resolve([row('busy', 'org-b')]);
    await settle();

    expect(cached(keyB).map(session => session.status)).toEqual(['busy']);
  });

  it('coalesces a burst of pushes into one read per window', async () => {
    const key = keyHashOf(ORG_INPUT);
    render({ organizationId: 'org-1', tenant: 'org-1', scoped: false });
    await settle();
    if (!emitter.listener) throw new Error('roster did not subscribe');
    lastReadFor(key).resolve([row('idle', 'org-1')]);
    await settle();
    const readsBefore = readsFor(key).length;

    await act(async () => {
      for (let index = 0; index < 6; index++) {
        emitter.listener?.(statusPush(index % 2 === 0 ? 'busy' : 'idle', 'org-1'));
      }
    });
    await waitForInvalidationWindow();
    lastReadFor(key).resolve([row('busy', 'org-1')]);
    await settle();

    expect(readsFor(key).length - readsBefore).toBe(1);
    expect(cached(key).map(session => session.status)).toEqual(['busy']);
  });

  it('re-reads the unscoped roster on a user-socket reconnect', async () => {
    const key = keyHashOf(ORG_INPUT);
    render({ organizationId: 'org-1', tenant: 'org-1', scoped: false });
    await settle();
    lastReadFor(key).resolve([row('busy', 'org-1')]);
    await settle();
    expect(cached(key).map(session => session.status)).toEqual(['busy']);
    const readsBefore = readsFor(key).length;

    await act(async () => {
      emitter.connection?.(false);
      emitter.connection?.(true);
    });
    await settle();

    expect(readsFor(key).length - readsBefore).toBe(1);
    lastReadFor(key).resolve([]);
    await settle();
    expect(cached(key)).toEqual([]);
  });
});

describe('useActiveSessions scoped base poll', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;

  function Harness({ tenant }: { tenant: string | null }) {
    useActiveSessions({
      organizationId: tenant === null ? undefined : tenant,
      tenant,
      scoped: true,
      paused: false,
    });
    return null;
  }

  async function advance(ms: number) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    emitter.listener = undefined;
    emitter.connection = undefined;
    reads = [];
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
    });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it('refetches on its 10 s interval, stops after a refusal and ignores pushes', async () => {
    const key = keyHashOf(SCOPED_PERSONAL_INPUT);
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    // The base scoped roster schedules a 10 s interval in a browser; this test
    // process looks like a server to React Query, so opt back in for this case.
    environmentManager.setIsServer(() => false);
    try {
      act(() =>
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Harness, { tenant: null })
          )
        )
      );
      await advance(0);

      // A scoped roster subscribes to no relay event and no session push.
      expect(emitter.listener).toBeUndefined();
      expect(readsFor(key)).toHaveLength(1);
      lastReadFor(key).resolve([row('idle', null)]);
      await advance(0);
      expect(readsFor(key)).toHaveLength(1);

      await advance(10_000);
      expect(readsFor(key)).toHaveLength(2);

      lastReadFor(key).reject(refusal());
      await advance(0);
      expect(queryClient.getQueryState(JSON.parse(key) as unknown[])?.status).toBe('error');

      await advance(10_000);
      expect(readsFor(key)).toHaveLength(2);
    } finally {
      environmentManager.setIsServer(() => true);
      jest.useRealTimers();
    }
  });
});
