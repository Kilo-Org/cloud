import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import {
  buildHomeWidgetData,
  buildHomeWidgetPresentation,
  homeWidgetRefreshAt,
} from '@kilocode/app-shared/home-widget';
import { authenticateHomeWidget } from '@/lib/auth/home-widget-credential';
import { consumeFixedWindowRateLimit } from '@/lib/fixed-window-rate-limit';
import { buildHomeWidgetResponseForUser } from '@/lib/glanceable-agents-snapshot-server';
import { GET } from '@/app/api/mobile/widgets/route';
import { POST } from '@/app/api/mobile/widgets/push-token/route';
import { widgetRetirementSession } from '@/lib/activity-token-store';
import { db } from '@kilocode/web-shared/lib/drizzle';

jest.mock('@/lib/auth/home-widget-credential', () => ({ authenticateHomeWidget: jest.fn() }));
jest.mock('@/lib/fixed-window-rate-limit', () => ({
  consumeFixedWindowRateLimit: jest.fn(),
}));
jest.mock('@/lib/glanceable-agents-snapshot-server', () => ({
  buildHomeWidgetResponseForUser: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { insert: jest.fn(), delete: jest.fn(), transaction: jest.fn() },
}));

type MockDb = { insert: jest.Mock; delete: jest.Mock; transaction: jest.Mock };
const mockDb = db as unknown as MockDb;

const token = 'ab'.repeat(32);
const principal = {
  userId: 'oauth/widget-user',
  organizationId: '11111111-1111-4111-8111-111111111111',
  grantId: null,
  grantRevision: null,
  grantExpiresAt: null,
};
const auth = jest.mocked(authenticateHomeWidget);
const rateLimit = jest.mocked(consumeFixedWindowRateLimit);
const source = jest.mocked(buildHomeWidgetResponseForUser);
type LockedRow = {
  id: string;
  userId: string;
  token: string;
  kind: 'ios_widget' | 'ios_activity';
  sessionId: string | null;
  grantId: string | null;
  grantRevision: number | null;
  retiredAt: string | null;
  operationSequence: number;
  updatedAt: string | null;
};

const values = jest.fn();
const conflict = jest.fn();
const returning = jest.fn();
const where = jest.fn();
const execute = jest.fn();
const txUpdateWhereReturning = jest.fn();
const txUpdateWhere = jest.fn();
const txUpdateSet = jest.fn();
const txUpdate = jest.fn();
const txDeleteWhere = jest.fn();
const txDelete = jest.fn();
const txSelectCalls: Array<{ columns: Record<string, unknown>; limit: number }> = [];
let lockedRows: LockedRow[] = [];
let foreignRows: Array<{ id: string }> = [];
let scopedRows: Array<{ id: string; allowed: boolean }> = [];
let occupiedRows: Array<{ userId: string }> = [];
let canonicalizeFallbackRows: LockedRow[] = [];
const evictionPredicates: Array<{ predicate: unknown; offset: number }> = [];

function sqlValues(query: unknown, seen = new WeakSet<object>()): unknown[] {
  if (Array.isArray(query)) return query.flatMap(item => sqlValues(item, seen));
  if (query === null || typeof query !== 'object') return [query];
  if (seen.has(query)) return [];
  seen.add(query);
  if ('queryChunks' in query && Array.isArray(query.queryChunks)) {
    return query.queryChunks.flatMap(item => sqlValues(item, seen));
  }
  if ('encoder' in query && 'value' in query) return [query.value];
  return Object.values(query).flatMap(value => sqlValues(value, seen));
}

function lockedRow(values: Partial<LockedRow> & { id: string }): LockedRow {
  return {
    userId: principal.userId,
    token,
    kind: 'ios_widget',
    sessionId: null,
    grantId: null,
    grantRevision: null,
    retiredAt: null,
    operationSequence: 1,
    updatedAt: '2026-11-28T00:00:00.000Z',
    ...values,
  };
}

function resetLockedRows(rows: LockedRow[] = []) {
  txSelectCalls.length = 0;
  evictionPredicates.length = 0;
  lockedRows = rows;
  foreignRows = [];
  scopedRows = [];
  occupiedRows = [];
  canonicalizeFallbackRows = [];
}

function fakeSelect(columns: Record<string, unknown>) {
  return {
    from: () => ({
      where: (predicate: unknown) => ({
        limit: async (limit: number) => {
          txSelectCalls.push({ columns, limit });
          if ('operationSequence' in columns) {
            return limit === 10_001
              ? lockedRows.slice(0, limit)
              : canonicalizeFallbackRows.slice(0, limit);
          }
          if ('allowed' in columns) return scopedRows.slice(0, limit);
          if ('userId' in columns) return occupiedRows.slice(0, limit);
          return foreignRows.slice(0, limit);
        },
        orderBy: () => ({
          offset: (offset: number) => {
            evictionPredicates.push({ predicate, offset });
            return { for: () => ({ __evictionOffset: offset, __predicate: predicate }) };
          },
        }),
      }),
    }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  resetLockedRows();
  auth.mockResolvedValue(principal);
  rateLimit.mockResolvedValue('allowed');
  const data = buildHomeWidgetData({ ...principal, now: Date.now(), sessions: [] });
  source.mockResolvedValue({
    ...data,
    home: buildHomeWidgetPresentation(data, Date.now()),
    refreshAt: homeWidgetRefreshAt(data, Date.now()),
  });
  returning.mockResolvedValue([{ id: 'widget-row' }]);
  conflict.mockReturnValue({ returning });
  values.mockReturnValue({ onConflictDoUpdate: conflict });
  mockDb.insert.mockReturnValue({ values });
  where.mockResolvedValue(undefined);
  mockDb.delete.mockReturnValue({ where });
  txUpdateWhereReturning.mockResolvedValue([]);
  txUpdateWhere.mockReturnValue({ returning: txUpdateWhereReturning });
  txUpdateSet.mockReturnValue({ where: txUpdateWhere });
  txUpdate.mockReturnValue({ set: txUpdateSet });
  txDeleteWhere.mockResolvedValue(undefined);
  txDelete.mockReturnValue({ where: txDeleteWhere });
  mockDb.transaction.mockImplementation(async (run: (tx: unknown) => Promise<unknown>) =>
    run({
      execute,
      select: fakeSelect,
      insert: mockDb.insert,
      delete: txDelete,
      update: txUpdate,
    })
  );
});

function post(body: unknown): NextRequest {
  return new NextRequest('https://example.test/api/mobile/widgets/push-token', {
    method: 'POST',
    headers: { Authorization: 'Bearer dedicated-widget-token' },
    body: JSON.stringify(body),
  });
}

describe('dedicated native widget routes', () => {
  it('reads only the credential scope and returns uncached HomeWidgetResponse JSON', async () => {
    const request = new NextRequest(
      'https://example.test/api/mobile/widgets?organizationId=foreign',
      {
        headers: { Authorization: 'Bearer dedicated-widget-token' },
      }
    );
    const response = await GET(request);
    expect(auth).toHaveBeenCalledWith(request.headers);
    expect(source).toHaveBeenCalledWith(principal, expect.any(AbortSignal));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toMatchObject({
      snapshot: { status: 'empty' },
      home: { status: 'empty' },
    });
  });

  it('forwards the device timezone to the shared redraw timeline', async () => {
    const request = new NextRequest('https://example.test/api/mobile/widgets', {
      headers: { 'X-Timezone': 'America/Los_Angeles' },
    });
    expect((await GET(request)).status).toBe(200);
    expect(source).toHaveBeenCalledWith(principal, expect.any(AbortSignal), 'America/Los_Angeles');
  });

  it('fails closed before a source read or registration when authentication is revoked', async () => {
    auth.mockRejectedValue(new TRPCError({ code: 'UNAUTHORIZED' }));
    expect((await GET(new NextRequest('https://example.test/api/mobile/widgets'))).status).toBe(
      401
    );
    expect((await POST(post({ token, enabled: true }))).status).toBe(401);
    expect(source).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rejects registrations over the per-user rate limit before reading the body or writing', async () => {
    rateLimit.mockResolvedValue('limited');
    const malformed = new NextRequest('https://example.test/api/mobile/widgets/push-token', {
      method: 'POST',
      headers: { Authorization: 'Bearer dedicated-widget-token' },
      body: 'not json',
    });
    const response = await POST(malformed);
    expect(response.status).toBe(429);
    expect(rateLimit).toHaveBeenCalledWith({
      name: 'mobile-widget-push-token',
      subject: principal.userId,
      limit: 30,
      windowSeconds: 60,
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('fails open for registrations when the rate limiter is unavailable', async () => {
    rateLimit.mockResolvedValue('unavailable');
    const response = await POST(post({ token, enabled: true }));
    expect(response.status).toBe(200);
    expect(db.insert).toHaveBeenCalled();
  });

  it('answers a retryable 503 when widget verification is temporarily unavailable', async () => {
    auth.mockRejectedValue(new TRPCError({ code: 'SERVICE_UNAVAILABLE' }));
    expect((await GET(new NextRequest('https://example.test/api/mobile/widgets'))).status).toBe(
      503
    );
    expect((await POST(post({ token, enabled: true }))).status).toBe(503);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('binds the installation token to the current credential without changing Live Activity rows', async () => {
    const response = await POST(post({ token, enabled: true }));
    expect(response.status).toBe(200);
    expect(values).toHaveBeenCalledWith({
      token,
      user_id: principal.userId,
      organization_id: principal.organizationId,
      kind: 'ios_widget',
      platform: 'ios',
      uts_sid: null,
    });
    // A widget row is never stamped with a delivery grant, on insert or on rebind.
    expect(conflict.mock.calls[0]?.[0]).toMatchObject({
      set: { user_id: principal.userId, uts_sid: null },
    });
    expect((await response.json()).success).toBe(true);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    returning.mockResolvedValue([]);
    expect((await POST(post({ token, enabled: true }))).status).toBe(409);
  });

  it('canonicalizes uppercase hex APNs tokens to lowercase before locking and storage', async () => {
    const response = await POST(post({ token: token.toUpperCase(), enabled: true }));
    expect(response.status).toBe(200);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ token }));
  });

  it('unregisters idempotently without touching Live Activity registration', async () => {
    expect((await POST(post({ token, enabled: false }))).status).toBe(200);
    expect(mockDb.delete).toHaveBeenCalledTimes(1);
    expect(where).toHaveBeenCalledTimes(1);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('refuses a UTS registration that omits the sequence instead of writing an unbound legacy row', async () => {
    auth.mockResolvedValue({
      ...principal,
      grantId: '33333333-3333-4333-8333-333333333333',
      grantRevision: 3,
      grantExpiresAt: 1_800_000_000,
    });
    expect((await POST(post({ token, enabled: true }))).status).toBe(400);
    expect((await POST(post({ token, enabled: false }))).status).toBe(400);
    expect(db.insert).not.toHaveBeenCalled();
    expect(mockDb.delete).not.toHaveBeenCalled();
  });

  it('persists verified grant provenance for a sequenced UTS registration', async () => {
    const grantId = '33333333-3333-4333-8333-333333333333';
    const grantExpiresAt = 1_800_000_000;
    auth.mockResolvedValue({
      ...principal,
      grantId,
      grantRevision: 3,
      grantExpiresAt,
    });
    expect((await POST(post({ token, enabled: true, sequence: 4 }))).status).toBe(200);
    expect(values).toHaveBeenCalledWith({
      token,
      user_id: principal.userId,
      organization_id: principal.organizationId,
      kind: 'ios_widget',
      platform: 'ios',
      uts_sid: null,
      grant_id: grantId,
      grant_revision: 3,
      grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
      operation_sequence: 4,
      retired_at: null,
    });
  });

  it('refuses client-controlled org/kind changes and malformed token payloads', async () => {
    for (const body of [
      { token, enabled: true, organizationId: 'foreign' },
      { token, enabled: true, kind: 'ios_activity' },
      { token: 'not-an-apns-token', enabled: true },
      { token: `../device/${token}`, enabled: true },
      { token: `${token}?x=1`, enabled: true },
    ]) {
      expect((await POST(post(body))).status).toBe(400);
    }
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('reads the token rows once inside the locked legacy enable transaction', async () => {
    resetLockedRows([
      lockedRow({ id: 'legacy-row', token: token.toUpperCase(), userId: 'other-account' }),
    ]);

    const response = await POST(post({ token, enabled: true }));

    expect(response.status).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
    expect(txSelectCalls[0]?.limit).toBe(10_001);
  });

  it('reads the token rows once inside the locked sequenced enable transaction', async () => {
    auth.mockResolvedValue({
      ...principal,
      grantId: '33333333-3333-4333-8333-333333333333',
      grantRevision: 3,
      grantExpiresAt: 1_800_000_000,
    });
    resetLockedRows([
      lockedRow({
        id: 'lower-row',
        token,
        operationSequence: 2,
        updatedAt: '2026-11-28T00:00:01.000Z',
      }),
      lockedRow({
        id: 'upper-row',
        token: token.toUpperCase(),
        operationSequence: 2,
        grantId: null,
        updatedAt: '2026-11-28T00:00:02.000Z',
      }),
    ]);

    const response = await POST(post({ token, enabled: true, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ grant_id: '33333333-3333-4333-8333-333333333333' })
    );
  });

  it('rejects a foreign Live Activity row from the complete loaded scan with one select', async () => {
    resetLockedRows([
      lockedRow({ id: 'foreign-row', userId: 'other-account', kind: 'ios_activity', token }),
    ]);

    const response = await POST(post({ token, enabled: true, sequence: 4 }));

    expect(response.status).toBe(409);
    expect(txSelectCalls).toHaveLength(1);
  });

  it('rejects a conflicting scoped tombstone during sequenced enable with one select', async () => {
    auth.mockResolvedValue({
      ...principal,
      grantId: '33333333-3333-4333-8333-333333333333',
      grantRevision: 3,
      grantExpiresAt: 1_800_000_000,
    });
    resetLockedRows([
      lockedRow({
        id: 'scoped-row',
        sessionId: widgetRetirementSession(principal.userId),
        grantId: '33333333-3333-4333-8333-333333333333',
        grantRevision: 3,
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 4,
      }),
      lockedRow({
        id: 'occupied-row',
        userId: 'other-account',
        sessionId: null,
        grantId: '44444444-4444-4444-8444-444444444444',
        grantRevision: 4,
      }),
    ]);

    const response = await POST(post({ token, enabled: true, sequence: 4 }));

    expect(response.status).toBe(409);
    expect(txSelectCalls).toHaveLength(1);
    expect(values).not.toHaveBeenCalled();
  });

  it('allows and removes an eligible scoped tombstone during sequenced enable with one select', async () => {
    auth.mockResolvedValue({
      ...principal,
      grantId: '33333333-3333-4333-8333-333333333333',
      grantRevision: 3,
      grantExpiresAt: 1_800_000_000,
    });
    resetLockedRows([
      lockedRow({
        id: 'scoped-row',
        sessionId: widgetRetirementSession(principal.userId),
        grantId: '33333333-3333-4333-8333-333333333333',
        grantRevision: 3,
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 3,
      }),
      lockedRow({ id: 'occupied-row', userId: 'other-account', sessionId: null }),
    ]);

    const response = await POST(post({ token, enabled: true, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
    expect(txDelete).toHaveBeenCalledTimes(4);
    expect(sqlValues(txDeleteWhere.mock.calls[0]?.[0])).toContain('scoped-row');
    expect(sqlValues(txDeleteWhere.mock.calls[1]?.[0])).not.toContain('scoped-row');
  });

  it('evicts active widget rows and retired tombstones independently after a successful write', async () => {
    const response = await POST(post({ token, enabled: true }));
    expect(response.status).toBe(200);
    expect(txDelete).toHaveBeenCalledTimes(2);
    expect(txDeleteWhere).toHaveBeenCalledTimes(2);
    // Both eviction deletes scope by user and widget kind, one per retirement bucket.
    expect(evictionPredicates).toHaveLength(2);
    for (const { predicate } of evictionPredicates) {
      const chunks = sqlValues(predicate);
      expect(chunks).toContain(principal.userId);
      expect(chunks).toContain('ios_widget');
    }
    const active = evictionPredicates.find(({ predicate }) =>
      sqlValues(predicate).some(
        chunk =>
          typeof chunk === 'string' && chunk.includes('is null') && !chunk.includes('is not null')
      )
    );
    const retired = evictionPredicates.find(({ predicate }) =>
      sqlValues(predicate).some(chunk => typeof chunk === 'string' && chunk.includes('is not null'))
    );
    expect(active?.offset).toBe(50);
    expect(retired?.offset).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
  });

  it('does not run eviction for a legacy delete-only disable', async () => {
    const response = await POST(post({ token, enabled: false }));
    expect(response.status).toBe(200);
    expect(mockDb.delete).toHaveBeenCalledTimes(1);
    expect(txDelete).not.toHaveBeenCalled();
  });

  it('does not run eviction when a sequenced disable writes nothing', async () => {
    resetLockedRows([
      lockedRow({
        id: 'scoped-row',
        sessionId: widgetRetirementSession(principal.userId),
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 5,
      }),
      lockedRow({
        id: 'occupied-row',
        userId: 'other-account',
        sessionId: null,
        grantId: '44444444-4444-4444-8444-444444444444',
        grantRevision: 4,
      }),
    ]);
    const response = await POST(post({ token, enabled: false, sequence: 4 }));
    expect(response.status).toBe(200);
    expect(txDelete).not.toHaveBeenCalled();
  });

  it('updates an eligible scoped tombstone during sequenced disable with one select', async () => {
    resetLockedRows([
      lockedRow({
        id: 'scoped-row',
        sessionId: widgetRetirementSession(principal.userId),
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 3,
      }),
      lockedRow({
        id: 'occupied-row',
        userId: 'other-account',
        sessionId: null,
        grantId: '44444444-4444-4444-8444-444444444444',
        grantRevision: 4,
      }),
    ]);
    returning.mockResolvedValue([]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
    expect(txUpdate).toHaveBeenCalled();
  });

  it('does not run eviction when an eligible tombstones update affects no rows', async () => {
    resetLockedRows([
      lockedRow({
        id: 'scoped-row',
        sessionId: widgetRetirementSession(principal.userId),
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 3,
      }),
      lockedRow({
        id: 'occupied-row',
        userId: 'other-account',
        sessionId: null,
        grantId: '44444444-4444-4444-8444-444444444444',
        grantRevision: 4,
      }),
    ]);
    returning.mockResolvedValue([]);
    txUpdateWhereReturning.mockResolvedValue([]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txUpdate).toHaveBeenCalled();
    expect(txDelete).not.toHaveBeenCalled();
  });

  it('evicts excess rows after an eligible tombstone update succeeds', async () => {
    resetLockedRows([
      lockedRow({
        id: 'scoped-row',
        sessionId: widgetRetirementSession(principal.userId),
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 3,
      }),
      lockedRow({
        id: 'occupied-row',
        userId: 'other-account',
        sessionId: null,
        grantId: '44444444-4444-4444-8444-444444444444',
        grantRevision: 4,
      }),
    ]);
    returning.mockResolvedValue([]);
    txUpdateWhereReturning.mockResolvedValue([{ id: 'scoped-row' }]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txUpdate).toHaveBeenCalled();
    expect(evictionPredicates).toHaveLength(2);
  });

  it('returns without writing for a stale scoped tombstone during sequenced disable with one select', async () => {
    resetLockedRows([
      lockedRow({
        id: 'scoped-row',
        sessionId: widgetRetirementSession(principal.userId),
        retiredAt: '2026-11-28T00:00:01.000Z',
        operationSequence: 5,
      }),
      lockedRow({
        id: 'occupied-row',
        userId: 'other-account',
        sessionId: null,
        grantId: '44444444-4444-4444-8444-444444444444',
        grantRevision: 4,
      }),
    ]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
    expect(values).not.toHaveBeenCalled();
  });

  it('folds the principal widget row beside a foreign row during sequenced disable with one select', async () => {
    resetLockedRows([
      lockedRow({ id: 'foreign-row', userId: 'other-account', kind: 'ios_activity' }),
      lockedRow({ id: 'own-widget-row', token: token.toUpperCase() }),
    ]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
    expect(txUpdate).toHaveBeenCalled();
  });

  it('does not run eviction when the foreign-row fold update affects no rows', async () => {
    resetLockedRows([
      lockedRow({ id: 'foreign-row', userId: 'other-account', kind: 'ios_activity' }),
      lockedRow({ id: 'own-widget-row', token: token.toUpperCase() }),
    ]);
    txUpdateWhereReturning.mockResolvedValue([]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txUpdate).toHaveBeenCalled();
    expect(txDelete).not.toHaveBeenCalled();
  });

  it('records a scoped tombstone when only a foreign row exists during sequenced disable', async () => {
    resetLockedRows([
      lockedRow({ id: 'foreign-row', userId: 'other-account', kind: 'ios_activity' }),
    ]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ session_id: widgetRetirementSession(principal.userId) })
    );
  });

  it('records a scoped tombstone when another account holds the session-null row with one select', async () => {
    resetLockedRows([
      lockedRow({
        id: 'foreign-null-row',
        userId: 'other-account',
        sessionId: null,
        grantId: '44444444-4444-4444-8444-444444444444',
        grantRevision: 4,
        operationSequence: 1,
      }),
    ]);
    returning.mockResolvedValue([]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls).toHaveLength(1);
    expect(values).toHaveBeenLastCalledWith(
      expect.objectContaining({ session_id: widgetRetirementSession(principal.userId) })
    );
  });

  it('falls back to targeted reads when the initial scan is truncated', async () => {
    resetLockedRows(
      Array.from({ length: 10_001 }, (_, index) => lockedRow({ id: `row-${index}` }))
    );
    foreignRows = [{ id: 'foreign-late' }];
    canonicalizeFallbackRows = [];

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls.map(call => call.limit)).toEqual([10_001, 1, 10_000]);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ session_id: widgetRetirementSession(principal.userId) })
    );
  });

  it('uses the truncated scoped-tombstone fallback for stale ownership', async () => {
    resetLockedRows(
      Array.from({ length: 10_001 }, (_, index) => lockedRow({ id: `row-${index}` }))
    );
    scopedRows = [{ id: 'late-scoped-row', allowed: false }];

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls.map(call => call.limit)).toEqual([10_001, 1, 10_000, 1]);
    expect(values).not.toHaveBeenCalled();
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it('uses the truncated occupied-row fallback when another account owns the null session', async () => {
    resetLockedRows(
      Array.from({ length: 10_001 }, (_, index) => lockedRow({ id: `row-${index}` }))
    );
    occupiedRows = [{ userId: 'other-account' }];
    returning.mockResolvedValue([]);

    const response = await POST(post({ token, enabled: false, sequence: 4 }));

    expect(response.status).toBe(200);
    expect(txSelectCalls.map(call => call.limit)).toEqual([10_001, 1, 10_000, 1, 1]);
    expect(values).toHaveBeenLastCalledWith(
      expect.objectContaining({ session_id: widgetRetirementSession(principal.userId) })
    );
  });
});
