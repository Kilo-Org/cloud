import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import type { MaintenanceWindowAudience } from '@kilocode/db/schema-types';
import type { createCallerFactory as CreateCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type {
  invalidateActiveMaintenanceWindowsCache as InvalidateActiveMaintenanceWindowsCache,
  maintenanceRouter as MaintenanceRouter,
} from './maintenance-router';

type WindowRow = {
  id: string;
  title: string;
  body: string;
  affected_services: string[];
  audience: MaintenanceWindowAudience;
  starts_at: string;
  ends_at: string;
  notice_lead_hours: number;
};

const CACHE_TTL_MS = 60_000;
const BASE_NOW = Date.parse('2026-12-02T12:00:00.000Z');

const mockPrimary = { select: jest.fn() };
const mockReplica = { select: jest.fn() };

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/drizzle') as Record<string, unknown>;
  return { ...actual, db: mockPrimary, readDb: mockReplica };
});

let createCallerFactory: typeof CreateCallerFactory;
let maintenanceRouter: typeof MaintenanceRouter;
let invalidateCache: typeof InvalidateActiveMaintenanceWindowsCache;
let nowMs = BASE_NOW;
let caller: { active: () => Promise<Array<{ id: string; title: string }>> };

const user = { id: 'user-1' } as User;

function createQueryBuilder(rows: () => Promise<WindowRow[]> | WindowRow[]) {
  const builder = {
    from: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: () => Promise.resolve(rows()),
  };
  return builder;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function row(overrides: Partial<WindowRow>): WindowRow {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Window',
    body: '',
    affected_services: ['Web app'],
    audience: 'all',
    starts_at: '2026-12-02T11:00:00.000Z',
    ends_at: '2026-12-02T13:00:00.000Z',
    notice_lead_hours: 0,
    ...overrides,
  };
}

beforeAll(async () => {
  ({ createCallerFactory } = await import('@kilocode/web-shared/lib/trpc/init'));
  ({ maintenanceRouter, invalidateActiveMaintenanceWindowsCache: invalidateCache } =
    await import('./maintenance-router'));
});

beforeEach(async () => {
  nowMs = BASE_NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
  mockPrimary.select.mockReset().mockImplementation(() => createQueryBuilder(() => []));
  mockReplica.select.mockReset().mockImplementation(() => createQueryBuilder(() => []));

  caller = createCallerFactory(maintenanceRouter)({ user });
  invalidateCache();
  await caller.active();
  mockPrimary.select.mockClear();
  mockReplica.select.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
  invalidateCache();
});

describe('maintenance.active cache refresh source', () => {
  it('refreshes from the primary after invalidation, then resumes replica reads', async () => {
    nowMs = BASE_NOW + CACHE_TTL_MS;
    await caller.active();

    expect(mockReplica.select).toHaveBeenCalledTimes(1);
    expect(mockPrimary.select).not.toHaveBeenCalled();

    mockReplica.select.mockClear();
    invalidateCache();
    await caller.active();

    expect(mockPrimary.select).toHaveBeenCalledTimes(1);
    expect(mockReplica.select).not.toHaveBeenCalled();

    nowMs += CACHE_TTL_MS;
    await caller.active();

    expect(mockReplica.select).toHaveBeenCalledTimes(1);
    expect(mockPrimary.select).toHaveBeenCalledTimes(1);
  });

  it('does not cache a replica refresh that was in flight before invalidation', async () => {
    const staleRows = deferred<WindowRow[]>();
    mockPrimary.select.mockImplementation(() =>
      createQueryBuilder(() => [row({ id: 'fresh-window', title: 'Fresh' })])
    );
    mockReplica.select.mockImplementation(() => createQueryBuilder(() => staleRows.promise));

    nowMs = BASE_NOW + CACHE_TTL_MS;
    const staleCall = caller.active();
    for (let i = 0; i < 100 && mockReplica.select.mock.calls.length === 0; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(mockReplica.select).toHaveBeenCalledTimes(1);

    invalidateCache();
    const freshCall = caller.active();
    expect((await freshCall).map(window => window.id)).toEqual(['fresh-window']);
    expect(mockPrimary.select).toHaveBeenCalledTimes(1);

    staleRows.resolve([row({ id: 'stale-window', title: 'Stale' })]);
    expect((await staleCall).map(window => window.id)).toEqual(['stale-window']);

    expect((await caller.active()).map(window => window.id)).toEqual(['fresh-window']);
    expect(mockPrimary.select).toHaveBeenCalledTimes(1);
    expect(mockReplica.select).toHaveBeenCalledTimes(1);
  });
});
