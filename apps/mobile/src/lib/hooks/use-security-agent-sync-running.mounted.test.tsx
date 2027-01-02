// Mounted wiring tests for `useSecurityAgentSyncRunning`: both scope shapes stay
// mounted with `enabled` gating (no conditional hook call), the poll interval
// follows the run rather than the screen, and only an active sync command counts
// as a sync — a dismissal in flight is a different action.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSecurityAgentSyncRunning } from './use-security-agent-sync-running';

type QueryOptions = {
  queryKey?: unknown;
  enabled?: boolean;
  refetchInterval?: (query: { state: { data?: unknown } }) => unknown;
};

const useQueryMock = vi.hoisted(() => vi.fn());
const queryClientMock = vi.hoisted(() => ({
  getQueryData: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: useQueryMock,
  useQueries: vi.fn(),
  useQueryClient: () => queryClientMock,
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/query/schedule-cache-maintenance', () => ({ scheduleCacheMaintenance: vi.fn() }));

const trpcStub = {
  securityAgent: {
    listActiveCommands: {
      queryOptions: () => ({ queryKey: ['securityAgent', 'listActiveCommands'] }),
    },
  },
  organizations: {
    securityAgent: {
      listActiveCommands: {
        queryOptions: (input: { organizationId: string }) => ({
          queryKey: ['organizations', 'securityAgent', 'listActiveCommands', input],
        }),
      },
    },
  },
};

vi.mock('@/lib/trpc', () => ({ useTRPC: () => trpcStub }));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeCommand(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cmd-1',
    commandType: 'sync',
    status: 'running',
    ...overrides,
  };
}

type SyncActivity = { syncRunning: boolean; updatedAt: number; readFailedAt: number };

const useQueryOptions: QueryOptions[] = [];
const returned: { syncRunning?: boolean; updatedAt?: number; readFailedAt?: number } = {};
const activityByScope = new Map<string, SyncActivity>();

function syncActivityScope(key: unknown): string | null {
  if (
    Array.isArray(key) &&
    key[0] === 'security-agent-sync-activity' &&
    typeof key[1] === 'string'
  ) {
    return key[1];
  }
  return null;
}

function isActiveCommandsKey(key: unknown, scope: 'personal' | 'org'): boolean {
  if (!Array.isArray(key)) {
    return false;
  }
  if (scope === 'personal') {
    return key[0] === 'securityAgent' && key[1] === 'listActiveCommands';
  }
  return (
    key[0] === 'organizations' && key[1] === 'securityAgent' && key[2] === 'listActiveCommands'
  );
}

function activeQueryOptions(scope: 'personal' | 'org'): QueryOptions | undefined {
  return useQueryOptions.findLast(options => isActiveCommandsKey(options.queryKey, scope));
}

let commandFixture: unknown[] | undefined = [];
let updatedAtFixture = 0;
let readFailedAtFixture = 0;

function Probe({ scope, watching }: Readonly<{ scope: string; watching: boolean }>) {
  const state = useSecurityAgentSyncRunning(scope, watching);
  returned.syncRunning = state.syncRunning;
  returned.updatedAt = state.updatedAt;
  returned.readFailedAt = state.readFailedAt;
  return null;
}

function mount(scope: string, watching: boolean): void {
  act(() => {
    TestRenderer.create(createElement(Probe, { scope, watching }));
  });
}

beforeEach(() => {
  useQueryOptions.length = 0;
  returned.syncRunning = undefined;
  returned.updatedAt = undefined;
  commandFixture = [];
  updatedAtFixture = 0;
  readFailedAtFixture = 0;
  activityByScope.clear();

  queryClientMock.getQueryData.mockImplementation((key: unknown) => {
    const scope = syncActivityScope(key);
    return scope === null ? undefined : activityByScope.get(scope);
  });

  useQueryMock.mockImplementation((options: QueryOptions) => {
    useQueryOptions.push(options);
    const scope = syncActivityScope(options.queryKey);
    if (scope !== null) {
      return {
        data: activityByScope.get(scope) ?? { syncRunning: false, updatedAt: 0, readFailedAt: 0 },
        dataUpdatedAt: 0,
        errorUpdatedAt: 0,
      };
    }
    return {
      data: commandFixture,
      dataUpdatedAt: updatedAtFixture,
      errorUpdatedAt: readFailedAtFixture,
    };
  });
});

describe('useSecurityAgentSyncRunning (server view of a running sync)', () => {
  it('mounts both scope shapes and enables only the active one', () => {
    mount('personal', false);

    expect(activeQueryOptions('personal')?.enabled).toBe(true);
    expect(activeQueryOptions('org')?.enabled).toBe(false);

    useQueryOptions.length = 0;
    mount(ORG_ID, false);

    expect(activeQueryOptions('personal')?.enabled).toBe(false);
    expect(activeQueryOptions('org')?.enabled).toBe(true);
  });

  it('reports running only for an active sync command', () => {
    commandFixture = [makeCommand()];
    mount('personal', false);
    expect(returned.syncRunning).toBe(true);

    commandFixture = [makeCommand({ status: 'succeeded' })];
    mount('personal', false);
    expect(returned.syncRunning).toBe(false);

    // A dismissal in flight is queued work, not a sync: the control must not
    // claim a running sync because of it.
    commandFixture = [makeCommand({ commandType: 'dismiss_finding', status: 'accepted' })];
    mount('personal', false);
    expect(returned.syncRunning).toBe(false);
  });

  it('polls while watching for an unobserved run, and stops once idle', () => {
    mount('personal', true);
    const watching = activeQueryOptions('personal');
    expect(watching?.refetchInterval?.({ state: { data: [] } })).toBe(3000);
    expect(watching?.refetchInterval?.({ state: { data: undefined } })).toBe(3000);

    useQueryOptions.length = 0;
    mount('personal', false);
    const idle = activeQueryOptions('personal');
    expect(idle?.refetchInterval?.({ state: { data: [] } })).toBe(false);
    // Idle list polling belongs to the command observer; even a cached active
    // entry does not start a second 3-second request loop here.
    expect(idle?.refetchInterval?.({ state: { data: [makeCommand()] } })).toBe(false);
    expect(idle?.refetchInterval?.({ state: { data: [makeCommand({ status: 'failed' })] } })).toBe(
      false
    );
  });

  it('stops listActiveCommands polling once the command observer reports a running sync', () => {
    activityByScope.set('personal', { syncRunning: true, updatedAt: 1000, readFailedAt: 0 });
    mount('personal', true);
    const observing = activeQueryOptions('personal');
    expect(observing?.refetchInterval?.({ state: { data: [makeCommand()] } })).toBe(false);
    expect(observing?.refetchInterval?.({ state: { data: [] } })).toBe(false);

    // Without an observed active sync, watching keeps the discovery fallback
    // at 3 seconds.
    activityByScope.set('personal', { syncRunning: false, updatedAt: 1000, readFailedAt: 0 });
    useQueryOptions.length = 0;
    mount('personal', true);
    const discovering = activeQueryOptions('personal');
    expect(discovering?.refetchInterval?.({ state: { data: [] } })).toBe(3000);
  });

  it('closes a fresh read gap while the observer has not published a snapshot yet', () => {
    commandFixture = [makeCommand()];
    updatedAtFixture = 4321;
    readFailedAtFixture = 99;
    mount('personal', true);
    expect(returned.syncRunning).toBe(true);
    expect(returned.updatedAt).toBe(4321);
    expect(returned.readFailedAt).toBe(99);
  });

  it('trusts the observer snapshot over stale active-list entries and keeps timestamps monotonic', () => {
    activityByScope.set('personal', { syncRunning: false, updatedAt: 111, readFailedAt: 222 });
    commandFixture = [makeCommand()];
    updatedAtFixture = 50;
    readFailedAtFixture = 333;
    mount('personal', false);
    expect(returned.syncRunning).toBe(false);
    expect(returned.updatedAt).toBe(111);
    expect(returned.readFailedAt).toBe(333);

    activityByScope.set('personal', { syncRunning: true, updatedAt: 400, readFailedAt: 0 });
    commandFixture = [];
    updatedAtFixture = 10;
    readFailedAtFixture = 0;
    useQueryOptions.length = 0;
    mount('personal', false);
    expect(returned.syncRunning).toBe(true);
    expect(returned.updatedAt).toBe(400);
    expect(returned.readFailedAt).toBe(0);
  });

  it('does not let an older active-list response resurrect a sync after an idle observer snapshot', () => {
    activityByScope.set('personal', { syncRunning: false, updatedAt: 100, readFailedAt: 0 });
    commandFixture = [makeCommand()];
    updatedAtFixture = 50;
    mount('personal', true);
    expect(returned.syncRunning).toBe(false);
    expect(returned.updatedAt).toBe(100);
  });

  it('lets a newer active-list read report a sync the observer snapshot has not caught up with', () => {
    activityByScope.set('personal', { syncRunning: false, updatedAt: 100, readFailedAt: 0 });
    commandFixture = [makeCommand()];
    updatedAtFixture = 250;
    mount('personal', true);
    expect(returned.syncRunning).toBe(true);
    expect(returned.updatedAt).toBe(250);

    activityByScope.set('personal', { syncRunning: true, updatedAt: 100, readFailedAt: 0 });
    commandFixture = [];
    updatedAtFixture = 250;
    useQueryOptions.length = 0;
    mount('personal', true);
    expect(returned.syncRunning).toBe(false);
    expect(returned.updatedAt).toBe(250);
  });

  it('keeps sync activity isolated per scope', () => {
    activityByScope.set('personal', { syncRunning: true, updatedAt: 10, readFailedAt: 0 });
    activityByScope.set(ORG_ID, { syncRunning: false, updatedAt: 20, readFailedAt: 0 });
    mount('personal', true);
    expect(returned.syncRunning).toBe(true);
    expect(returned.updatedAt).toBe(10);

    useQueryOptions.length = 0;
    mount(ORG_ID, true);
    expect(returned.syncRunning).toBe(false);
    expect(returned.updatedAt).toBe(20);
  });

  it('reports only active sync commands as a running sync', () => {
    commandFixture = [makeCommand({ status: 'succeeded' })];
    mount('personal', false);
    expect(returned.syncRunning).toBe(false);

    commandFixture = [makeCommand({ commandType: 'dismiss_finding', status: 'running' })];
    useQueryOptions.length = 0;
    mount('personal', false);
    expect(returned.syncRunning).toBe(false);
  });

  it('exposes the read timestamps so a caller can tell fresh, cached and unreadable apart', () => {
    updatedAtFixture = 1234;
    readFailedAtFixture = 5678;
    commandFixture = [makeCommand({ status: 'failed' })];
    mount('personal', false);
    expect(returned.updatedAt).toBe(1234);
    expect(returned.readFailedAt).toBe(5678);
  });
});
