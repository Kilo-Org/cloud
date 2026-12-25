/* eslint-disable max-lines -- DOM-free mounted hook integration; tick work-count and rollover matrix */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import {
  createQueryProbe,
  flushQueryUpdates as flush,
  makeTestQueryClient,
  QUERY_KEY,
} from '@/lib/active-sessions-live-sync.test-helpers';
import { resetNowTickersForTests } from '@/lib/hooks/now-ticker-store';
import { useAgentSessions } from '@/lib/hooks/use-agent-sessions';
import type * as IntlCache from '@/lib/intl-cache';
import type * as DeviceCalendarDay from '@/lib/device-calendar-day';

const state = vi.hoisted(() => ({
  organizationId: null as string | null,
  timeZone: 'UTC',
  calendarCalls: [] as { time: number; timeZone: string }[],
  active: vi.fn(),
  stored: vi.fn(),
  appStateAddEventListener: vi.fn(() => ({ remove: vi.fn() })),
}));
const STORED_KEY = [['cliSessionsV2', 'list'], { type: 'infinite' }] as const;

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    hasSession: true,
    token: 'account',
    isLoading: false,
    isSigningOut: false,
    authEpoch: 0,
  }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: state.organizationId, isLoaded: true }),
}));
vi.mock('@/lib/trpc', () => {
  const trpc = {
    activeSessions: {
      list: {
        queryKey: (input: unknown) => [['activeSessions', 'list'], { input, type: 'query' }],
        queryOptions: (input: unknown, options: object) => ({
          queryKey: [['activeSessions', 'list'], { input, type: 'query' }],
          queryFn: state.active,
          ...options,
        }),
      },
    },
    cliSessionsV2: {
      list: {
        infiniteQueryKey: () => STORED_KEY,
        pathFilter: () => ({ queryKey: [['cliSessionsV2', 'list']] }),
        infiniteQueryOptions: (_input: unknown, options: object) => ({
          queryKey: STORED_KEY,
          queryFn: state.stored,
          initialPageParam: null,
          ...options,
        }),
      },
    },
  };
  return { useTRPC: () => trpc };
});
vi.mock('@/lib/hooks/use-user-web-connection-state', () => ({
  useUserWebConnectionState: () => false,
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: state.appStateAddEventListener },
}));
vi.mock('@/lib/query/schedule-cache-maintenance', () => ({
  scheduleCacheMaintenance: vi.fn(),
}));
vi.mock('@/components/agents/user-web-connection-provider', () => ({
  useUserWebConnection: vi.fn(),
}));
vi.mock('@/lib/intl-cache', async importOriginal => {
  const actual = await importOriginal<typeof IntlCache>();
  return { ...actual, deviceTimeZone: () => state.timeZone };
});
vi.mock('@/lib/device-calendar-day', async importOriginal => {
  const actual = await importOriginal<typeof DeviceCalendarDay>();
  return {
    ...actual,
    calendarDayIndex: (date: Date, timeZone: string) => {
      state.calendarCalls.push({ time: date.getTime(), timeZone });
      return actual.calendarDayIndex(date, timeZone);
    },
  };
});

const BASE_TIME = new Date('2026-06-10T12:00:00.000Z').getTime();
let client = makeTestQueryClient();
let latest: ReturnType<typeof useAgentSessions> | undefined = undefined;
let timestampReads = 0;
let sessionTimes: number[] = [];

type StoredRow = {
  session_id: string;
  title: string;
  created_at: string;
  readonly updated_at: string;
};

function storedRow(sessionId: string, date: Date): StoredRow {
  const stamp = date.toISOString();
  sessionTimes.push(date.getTime());
  return {
    session_id: sessionId,
    title: sessionId,
    created_at: stamp,
    get updated_at() {
      timestampReads += 1;
      return stamp;
    },
  };
}
function Probe() {
  latest = useAgentSessions({ organizationId: state.organizationId });
  return null;
}
function seed(rows: StoredRow[]) {
  client.setQueryData(STORED_KEY, {
    pages: [{ cliSessions: rows, nextCursor: null }],
    pageParams: [null],
  });
}
function hook() {
  if (!latest) {
    throw new Error('Missing useAgentSessions result');
  }
  return latest;
}
async function tick(ms = 60_000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  });
}

let unmount: () => void = () => undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(BASE_TIME);
  resetNowTickersForTests();
  timestampReads = 0;
  sessionTimes = [];
  state.calendarCalls.length = 0;
  state.timeZone = 'UTC';
  state.organizationId = null;
  state.active.mockReset().mockResolvedValue({ sessions: [] });
  state.stored.mockReset().mockResolvedValue({ cliSessions: [], nextCursor: null });
  client = makeTestQueryClient();
  client.setQueryData(QUERY_KEY, { sessions: [] });
  latest = undefined;
});

afterEach(async () => {
  await act(async () => {
    unmount();
    client.clear();
    await flush();
  });
  resetNowTickersForTests();
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('useAgentSessions periodic clock ticks', () => {
  it('reuses grouping without re-reading timestamps, re-formatting rows, or replacing dateGroups', async () => {
    const now = new Date(BASE_TIME);
    seed([
      storedRow('today', new Date('2026-06-10T08:00:00.000Z')),
      storedRow('yesterday', new Date('2026-06-09T08:00:00.000Z')),
      storedRow('this-week', new Date('2026-06-06T08:00:00.000Z')),
      storedRow('older', new Date('2026-05-01T08:00:00.000Z')),
      storedRow('month', new Date('2026-04-01T08:00:00.000Z')),
    ]);
    const probe = createQueryProbe(Probe, () => client);
    unmount = probe.unmount;
    await probe.render();

    const before = hook().dateGroups;
    const readsAfterMount = timestampReads;
    const sessionStamps = new Set(sessionTimes);
    state.calendarCalls.length = 0;

    await tick();

    expect(timestampReads).toBe(readsAfterMount);
    expect(hook().dateGroups).toBe(before);
    expect(
      state.calendarCalls.filter(call => sessionStamps.has(call.time)).map(call => call.time)
    ).toEqual([]);
    expect(state.calendarCalls.length).toBeGreaterThan(0);
    expect(state.calendarCalls.every(call => call.time === now.getTime() + 60_000)).toBe(true);
  });

  it('moves Today to Yesterday across midnight without touching retained rows', async () => {
    const late = new Date('2026-06-10T23:30:00.000Z');
    vi.setSystemTime(new Date('2026-06-10T23:59:30.000Z'));
    seed([storedRow('late', late)]);
    const probe = createQueryProbe(Probe, () => client);
    unmount = probe.unmount;
    await probe.render();

    const before = hook().dateGroups;
    const readsAfterMount = timestampReads;
    const sessionStamps = new Set(sessionTimes);
    state.calendarCalls.length = 0;
    expect(before.map(group => group.label)).toEqual(['Today']);

    await tick();

    const after = hook().dateGroups;
    expect(after).not.toBe(before);
    expect(after.map(group => group.label)).toEqual(['Yesterday']);
    expect(timestampReads).toBe(readsAfterMount);
    expect(
      state.calendarCalls.filter(call => sessionStamps.has(call.time)).map(call => call.time)
    ).toEqual([]);
  });

  it('moves a weekday row to Older when the seven-day window expires', async () => {
    const sessionDate = new Date(BASE_TIME - 7 * 24 * 60 * 60 * 1000 + 30_000);
    seed([storedRow('weekAgo', sessionDate)]);
    const probe = createQueryProbe(Probe, () => client);
    unmount = probe.unmount;
    await probe.render();

    const before = hook().dateGroups;
    const readsAfterMount = timestampReads;
    const sessionStamps = new Set(sessionTimes);
    state.calendarCalls.length = 0;
    expect(before.map(group => group.label)).not.toContain('Older');
    expect(before).toHaveLength(1);

    await tick();

    const after = hook().dateGroups;
    expect(after).not.toBe(before);
    expect(after.map(group => group.label)).toEqual(['Older']);
    expect(timestampReads).toBe(readsAfterMount);
    expect(
      state.calendarCalls.filter(call => sessionStamps.has(call.time)).map(call => call.time)
    ).toEqual([]);
  });

  it('regroups when the device time zone moves without re-reading timestamps', async () => {
    vi.setSystemTime(new Date('2024-06-10T01:00:00.000Z'));
    seed([storedRow('late', new Date('2024-06-09T23:00:00.000Z'))]);
    const probe = createQueryProbe(Probe, () => client);
    unmount = probe.unmount;
    await probe.render();

    const before = hook().dateGroups;
    const readsAfterMount = timestampReads;
    expect(before.map(group => group.label)).toEqual(['Yesterday']);

    state.timeZone = 'Pacific/Kiritimati';
    await tick();

    const after = hook().dateGroups;
    expect(after).not.toBe(before);
    expect(after.map(group => group.label)).toEqual(['Today']);
    expect(timestampReads).toBe(readsAfterMount);
  });
});
