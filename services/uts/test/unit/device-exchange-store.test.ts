import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { IdentityStore, type UtsDb } from '../../src/db/client';
import type { DeviceExchangeInput } from '../../src/signin/store';
import { exchangeDeviceCode } from '../../src/signin/device/exchange-store';

const CODE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CLIENT_ID = 'kilo-cli';
const HASH = new Uint8Array(32).fill(1);
const REFRESH_HASH = new Uint8Array(32).fill(2);
const JKT = new Uint8Array(32).fill(3);
const OTHER_JKT = new Uint8Array(32).fill(4);

type Query = { text: string; params: readonly unknown[] };

/** Runs the production Drizzle builder over a fake pg client and records every statement. */
function database(respond: (query: Query) => unknown[] | undefined = () => undefined) {
  const queries: Query[] = [];
  const client = {
    async query(config: { text: string } | string, params?: readonly unknown[]) {
      const text = typeof config === 'string' ? config : config.text;
      const query = { text, params: params ?? [] };
      queries.push(query);
      const rows = respond(query) ?? [];
      return { rows, fields: [], command: 'SELECT', rowCount: rows.length, oid: 0 };
    },
  };
  const db = drizzle({ client: client as unknown as pg.Client }) as unknown as UtsDb;
  return { db, queries };
}

/** Emulates two overlapping early polls against one device row and its single-use proof ledger. */
function racedEarlyPollClients() {
  const shared = {
    device: {
      id: CODE_ID,
      clientId: CLIENT_ID,
      status: 'pending' as const,
      accountId: null as string | null,
      jkt: null as Buffer | null,
      live: true,
      early: true,
      pollIntervalSeconds: 5,
    },
    proofs: new Set<string>(),
  };
  const queries: Query[] = [];
  let lookups = 0;
  let releaseLookups!: () => void;
  const lookupsReady = new Promise<void>(resolve => {
    releaseLookups = resolve;
  });
  let updates = 0;
  let committed = false;
  let resolveFirstCommit!: () => void;
  const firstCommit = new Promise<void>(resolve => {
    resolveFirstCommit = resolve;
  });
  const result = (command: string, rows: unknown[] = []) => ({
    rows,
    fields: [],
    command,
    rowCount: rows.length,
    oid: 0,
  });
  const client = () => {
    let dirty: typeof shared.device | null = null;
    let pendingProofs: string[] = [];
    return {
      async query(config: { text: string } | string, params?: readonly unknown[]) {
        const text = typeof config === 'string' ? config : config.text;
        const query = { text, params: params ?? [] };
        queries.push(query);
        if (text.startsWith('BEGIN')) {
          dirty = null;
          pendingProofs = [];
          return result('BEGIN');
        }
        if (text === 'COMMIT') {
          if (dirty !== null) shared.device = { ...dirty };
          for (const proof of pendingProofs) shared.proofs.add(proof);
          if (!committed) {
            committed = true;
            resolveFirstCommit();
          }
          return result('COMMIT');
        }
        if (text === 'ROLLBACK') {
          dirty = null;
          pendingProofs = [];
          return result('ROLLBACK');
        }
        if (text === 'SAVEPOINT pending_poll') return result('SELECT');
        if (text === 'ROLLBACK TO SAVEPOINT pending_poll') {
          dirty = null;
          pendingProofs = [];
          return result('SELECT');
        }
        if (text === 'RELEASE SAVEPOINT pending_poll') return result('SELECT');
        if (isDeviceSelect(query)) {
          const row = dirty ?? shared.device;
          return result('SELECT', [
            [row.id, row.clientId, row.status, row.accountId, row.jkt, row.live, row.early],
          ]);
        }
        if (isProofLookup(query)) {
          const spent = shared.proofs.has('proof-1');
          lookups++;
          if (lookups === 2) releaseLookups();
          await lookupsReady;
          return result('SELECT', spent ? [['proof-1']] : []);
        }
        if (isDeviceUpdate(query)) {
          const call = ++updates;
          if (call > 1) await firstCommit;
          const base = dirty ?? shared.device;
          if (base.status !== 'pending') return result('SELECT');
          dirty = query.text.includes('least(60')
            ? { ...base, pollIntervalSeconds: Math.min(60, base.pollIntervalSeconds + 5) }
            : { ...base, early: true };
          return result('SELECT', [[base.id]]);
        }
        if (isProofInsert(query)) {
          if (shared.proofs.has('proof-1') || pendingProofs.includes('proof-1'))
            return result('SELECT');
          pendingProofs.push('proof-1');
          return result('SELECT', [['proof-1']]);
        }
        throw new Error(`unexpected query: ${text}`);
      },
    };
  };
  return { shared, queries, first: client(), second: client() };
}

const isDeviceSelect = (query: Query) =>
  query.text.includes('from "uts"."device_codes"') &&
  !query.text.toLowerCase().includes('for update');
const isDeviceLockedSelect = (query: Query) =>
  query.text.includes('from "uts"."device_codes"') && query.text.includes('for update');
const isDeviceUpdate = (query: Query) =>
  query.text.toLowerCase().startsWith('update "uts"."device_codes"');
const isProofInsert = (query: Query) =>
  query.text.toLowerCase().includes('insert into "uts"."dpop_proofs"');
const isProofLookup = (query: Query) =>
  query.text.toLowerCase().includes('from "uts"."dpop_proofs"') && !isProofInsert(query);
const isAdvisoryShared = (query: Query) => query.text.includes('pg_advisory_xact_lock_shared');
const isTryAdvisoryShared = (query: Query) =>
  query.text.includes('pg_try_advisory_xact_lock_shared');
const isAccountSelect = (query: Query) => query.text.includes('from "uts"."accounts"');
const isSubjectUnrevokedSelect = (query: Query) =>
  isAccountSelect(query) && query.text.includes('revocations');
const isAccountStatusSelect = (query: Query) =>
  isAccountSelect(query) && query.text.includes('"status"');
const isGatePassSelect = (query: Query) => query.text.includes('from "uts"."gate_passes"');
const isBrowserSessionShareSelect = (query: Query) =>
  query.text.includes('from "uts"."browser_sessions"') &&
  query.text.toLowerCase().includes('for share');
const isRefreshGrantSelect = (query: Query) => query.text.includes('from "uts"."refresh_grants"');
const isGrantUpdate = (query: Query) =>
  query.text.toLowerCase().startsWith('update "uts"."refresh_grants"');

const input: DeviceExchangeInput = {
  environment: 'development',
  deviceCodeHash: HASH,
  clientId: CLIENT_ID,
  refreshTokenHash: REFRESH_HASH,
  scopes: null,
  resources: null,
};

const firstParty = {
  clientClass: 'desktop' as const,
  grantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  proof: { jkt: JKT, jti: 'proof-1', iat: 1_700_000_000 },
  device: {
    label: 'laptop',
    platform: 'linux',
    clientIp: null,
    asn: null,
    country: null,
    city: null,
  },
};

type InitialState = {
  id: string;
  clientId: string;
  status: 'pending' | 'approved' | 'denied' | 'consumed';
  accountId: string | null;
  jkt: Buffer | null;
  live: boolean;
  early: boolean;
};

function initialRows(row: Partial<InitialState> = {}) {
  const state: InitialState = {
    id: CODE_ID,
    clientId: CLIENT_ID,
    status: 'pending',
    accountId: null,
    jkt: null,
    live: true,
    early: false,
    ...row,
  };
  return [
    [state.id, state.clientId, state.status, state.accountId, state.jkt, state.live, state.early],
  ];
}

type LockedState = Partial<InitialState> & {
  gatePassId?: string | null;
  scopes?: string[] | null;
  orgId?: string | null;
  selectedSsoConnection?: string | null;
  selectedSsoOrganization?: string | null;
  selectedSsoActivation?: string | null;
  authTime?: string | null;
  amr?: string[] | null;
  grantId?: string | null;
};

function lockedRows(row: LockedState = {}) {
  const state: InitialState = {
    id: CODE_ID,
    clientId: CLIENT_ID,
    status: 'pending',
    accountId: null,
    jkt: null,
    live: true,
    early: false,
    ...row,
  };
  return [
    [
      state.id,
      state.clientId,
      state.status,
      state.accountId,
      row.gatePassId ?? null,
      row.scopes ?? [],
      row.orgId ?? null,
      row.selectedSsoConnection ?? null,
      row.selectedSsoOrganization ?? null,
      row.selectedSsoActivation ?? null,
      row.authTime ?? '2026-01-01T00:00:00.000Z',
      row.amr ?? ['pwd'],
      row.grantId ?? null,
      state.jkt,
      state.live,
      state.early,
    ],
  ];
}

describe('device code exchange store', () => {
  it('answers an unknown device code with a single unlocked read', async () => {
    const { db, queries } = database();
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    expect(isDeviceSelect(queries[0])).toBe(true);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a mismatched client id with a single unlocked read', async () => {
    const { db, queries } = database(query =>
      isDeviceSelect(query) ? initialRows({ clientId: 'another-client' }) : undefined
    );
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers an expired code without locking', async () => {
    const { db, queries } = database(query =>
      isDeviceSelect(query) ? initialRows({ live: false }) : undefined
    );
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'expired_token',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a denied code without locking', async () => {
    const { db, queries } = database(query =>
      isDeviceSelect(query) ? initialRows({ status: 'denied', accountId: 'acct-1' }) : undefined
    );
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'access_denied',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a consumed code replayed under another DPoP key without locking', async () => {
    const { db, queries } = database(query =>
      isDeviceSelect(query)
        ? initialRows({
            status: 'consumed',
            accountId: 'acct-1',
            jkt: Buffer.from(OTHER_JKT),
          })
        : undefined
    );
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers an early third-party poll with one conditional update and no row lock', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query)) return initialRows({ early: true });
      if (isDeviceUpdate(query)) return [[CODE_ID]];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'slow_down',
      feedEntries: [],
    });
    expect(queries).toHaveLength(2);
    expect(isDeviceSelect(queries[0])).toBe(true);
    expect(isDeviceUpdate(queries[1])).toBe(true);
    expect(queries[1].params).toEqual([CODE_ID, 'pending']);
    expect(queries[1].text).toMatch(/"status"\s*=\s*\$2/);
    expect(queries[1].text).toMatch(
      /"last_polled_at"\s*>\s*now\(\)\s*-\s*make_interval\(secs => .*"poll_interval_seconds"/
    );
    expect(queries[1].text).toContain('least(60');
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers an early poll with a spent DPoP proof read-only without locking or updating', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query)) return initialRows({ early: true, accountId: 'acct-1' });
      if (isProofLookup(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'slow_down',
      feedEntries: [],
    });
    expect(queries).toHaveLength(3);
    expect(isDeviceSelect(queries[0])).toBe(true);
    expect(isProofLookup(queries[1])).toBe(true);
    expect(isDeviceSelect(queries[2])).toBe(true);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a due poll with one conditional update and no row lock', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query)) return initialRows({ early: false });
      if (isDeviceUpdate(query)) return [[CODE_ID]];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'authorization_pending',
      feedEntries: [],
    });
    expect(queries).toHaveLength(2);
    expect(isDeviceSelect(queries[0])).toBe(true);
    expect(isDeviceUpdate(queries[1])).toBe(true);
    expect(queries[1].params).toEqual([CODE_ID, 'pending']);
    expect(queries[1].text).toMatch(/"status"\s*=\s*\$2/);
    expect(queries[1].text).toMatch(
      /"last_polled_at"\s+is\s+null\s+or\s+.*"last_polled_at"\s*<=\s*now\(\)\s*-\s*make_interval\(secs => .*"poll_interval_seconds"/i
    );
    expect(queries[1].text).not.toContain('least(60');
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('re-evaluates a duplicate due poll as slow_down without mutating the row', async () => {
    let reads = 0;
    const { db, queries } = database(query => {
      if (isDeviceSelect(query)) {
        reads++;
        return initialRows({ early: reads > 1 });
      }
      if (isProofLookup(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'slow_down',
      feedEntries: [],
    });
    expect(queries).toHaveLength(3);
    expect(isDeviceSelect(queries[0])).toBe(true);
    expect(isProofLookup(queries[1])).toBe(true);
    expect(isDeviceSelect(queries[2])).toBe(true);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a replayed proof as dpop_replay after re-reading a still-due pending row', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query)) return initialRows({ early: false });
      if (isProofLookup(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    expect(queries).toHaveLength(3);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('falls back to the locked path after a raced conditional update without consuming the proof twice', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({ early: false });
      if (isProofLookup(query)) return [];
      if (isDeviceUpdate(query)) return [];
      if (isDeviceLockedSelect(query)) return lockedRows({ early: false });
      if (isProofInsert(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'authorization_pending',
      feedEntries: [],
    });
    expect(queries.filter(isProofLookup)).toHaveLength(1);
    expect(queries.filter(isProofInsert)).toHaveLength(1);
    expect(queries.filter(isDeviceLockedSelect)).toHaveLength(1);
    const updates = queries.filter(isDeviceUpdate);
    expect(updates).toHaveLength(2);
    expect(updates[0].params).toEqual([CODE_ID, 'pending']);
    const lookupAt = queries.findIndex(isProofLookup);
    const firstUpdateAt = queries.findIndex(isDeviceUpdate);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    const proofAt = queries.findIndex(isProofInsert);
    expect(lookupAt).toBeLessThan(firstUpdateAt);
    expect(lockedAt).toBeLessThan(proofAt);
    expect(updates[1].params).toEqual([CODE_ID]);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('falls back when a competing poll makes a due poll early and grows the interval once', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({ early: false });
      if (isProofLookup(query)) return [];
      if (isDeviceUpdate(query)) return [];
      if (isDeviceLockedSelect(query)) return lockedRows({ early: true });
      if (isProofInsert(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'slow_down',
      feedEntries: [],
    });
    const updates = queries.filter(isDeviceUpdate);
    expect(updates).toHaveLength(2);
    expect(updates[0].text).toMatch(/"last_polled_at"\s+is\s+null\s+or/i);
    expect(updates[0].text).not.toContain('least(60');
    expect(updates[1].text).toContain('least(60');
    expect(updates[1].params).toEqual([CODE_ID]);
    expect(queries.filter(isProofInsert)).toHaveLength(1);
    expect(queries.filter(isDeviceLockedSelect)).toHaveLength(1);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    const proofAt = queries.findIndex(isProofInsert);
    expect(lockedAt).toBeLessThan(proofAt);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('completes a first-party approval race after the fallback with one proof consumption', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({ early: false, accountId: null });
      if (isProofLookup(query)) return [];
      if (isDeviceUpdate(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          scopes: [],
        });
      if (isProofInsert(query)) return [['proof-1']];
      if (isTryAdvisoryShared(query)) return [{ locked: true }];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      if (isAccountStatusSelect(query)) return [['active']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'invalid_scope',
      feedEntries: [],
    });
    expect(queries.filter(isProofInsert)).toHaveLength(1);
    expect(queries.filter(isDeviceLockedSelect)).toHaveLength(1);
    expect(queries.some(isTryAdvisoryShared)).toBe(true);
    expect(queries.some(isAdvisoryShared)).toBe(false);
    const proofAt = queries.findIndex(isProofInsert);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    expect(lockedAt).toBeLessThan(proofAt);
  });

  it('preserves the non-blocking subject fence when a raced poll gains an account', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({ early: false, accountId: null });
      if (isDeviceUpdate(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1' });
      if (isTryAdvisoryShared(query)) return [{ locked: false }];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.some(isTryAdvisoryShared)).toBe(true);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('locks the subject before the device row for an approved code', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({ status: 'approved', accountId: 'acct-1' });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries).toHaveLength(3);
    expect(isDeviceSelect(queries[0])).toBe(true);
    expect(isAdvisoryShared(queries[1])).toBe(true);
    expect(isDeviceLockedSelect(queries[2])).toBe(true);
  });

  it('locks the subject before the device row and checks the approving session before consuming the proof', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
        });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          gatePassId: 'pass-1',
        });
      if (isGatePassSelect(query)) return [['session-1']];
      if (isBrowserSessionShareSelect(query)) return [['session-1']];
      if (isProofInsert(query)) return [];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    expect(queries).toHaveLength(6);
    expect(isDeviceSelect(queries[0])).toBe(true);
    expect(isAdvisoryShared(queries[1])).toBe(true);
    expect(isDeviceLockedSelect(queries[2])).toBe(true);
    expect(isGatePassSelect(queries[3])).toBe(true);
    expect(isBrowserSessionShareSelect(queries[4])).toBe(true);
    expect(isProofInsert(queries[5])).toBe(true);
  });

  it('rejects an approved exchange whose approving session ended without consuming its proof', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
        });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          gatePassId: 'pass-1',
        });
      if (isGatePassSelect(query)) return [['session-1']];
      if (isBrowserSessionShareSelect(query)) return [];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries.some(isProofInsert)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(true);
  });

  it('revokes an approved grant when the code is consumed under the same key before the locked read', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
        });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'consumed',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          grantId: 'grant-1',
        });
      if (isRefreshGrantSelect(query)) return [[null]];
      if (isGrantUpdate(query)) return [];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries.some(isProofInsert)).toBe(false);
    expect(queries.some(isGrantUpdate)).toBe(true);
  });

  it('falls back to the locked path when an early poll proof conflicts with a consumed code', async () => {
    let reads = 0;
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query)) {
        reads++;
        return reads === 1
          ? initialRows({ early: true })
          : initialRows({
              status: 'consumed',
              accountId: 'acct-1',
              jkt: Buffer.from(JKT),
            });
      }
      if (isProofLookup(query)) return [['proof-1']];
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'consumed',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          grantId: null,
        });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries.filter(isProofLookup)).toHaveLength(1);
    const advisoryAt = queries.findIndex(isAdvisoryShared);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    expect(advisoryAt).toBeGreaterThanOrEqual(0);
    expect(advisoryAt).toBeLessThan(lockedAt);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isProofInsert)).toBe(false);
  });

  it('takes the subject lock before the row on a proof-conflict fallback and does not retry the spent proof', async () => {
    let reads = 0;
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query)) {
        reads++;
        return reads === 1
          ? initialRows({ early: false, accountId: null })
          : initialRows({
              status: 'approved',
              accountId: 'acct-1',
              jkt: Buffer.from(JKT),
            });
      }
      if (isProofLookup(query)) return [['proof-1']];
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
        });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    expect(queries.filter(isProofLookup)).toHaveLength(1);
    expect(queries.some(isProofInsert)).toBe(false);
    expect(queries.some(isTryAdvisoryShared)).toBe(false);
    const advisoryAt = queries.findIndex(isAdvisoryShared);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    expect(advisoryAt).toBeGreaterThanOrEqual(0);
    expect(advisoryAt).toBeLessThan(lockedAt);
  });

  it('updates a fresh first-party pending poll under the subject lock before spending its proof', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query)) return initialRows({ early: false, accountId: 'acct-1' });
      if (isProofLookup(query)) return [];
      if (isAdvisoryShared(query)) return [];
      if (isDeviceUpdate(query)) return [[CODE_ID]];
      if (isProofInsert(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'authorization_pending',
      feedEntries: [],
    });
    expect(queries).toHaveLength(7);
    const advisoryAt = queries.findIndex(isAdvisoryShared);
    const savepointAt = queries.findIndex(query => query.text === 'SAVEPOINT pending_poll');
    const updateAt = queries.findIndex(isDeviceUpdate);
    const proofAt = queries.findIndex(isProofInsert);
    const releaseAt = queries.findIndex(query => query.text === 'RELEASE SAVEPOINT pending_poll');
    expect(advisoryAt).toBeGreaterThanOrEqual(0);
    expect(advisoryAt).toBeLessThan(savepointAt);
    expect(savepointAt).toBeLessThan(updateAt);
    expect(updateAt).toBeLessThan(proofAt);
    expect(proofAt).toBeLessThan(releaseAt);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
  });

  it('answers a matched pending poll whose proof is concurrently spent as dpop_replay without mutating the row', async () => {
    const { db, queries } = database(query => {
      if (isDeviceSelect(query) && !isDeviceLockedSelect(query))
        return initialRows({ early: false });
      if (isProofLookup(query)) return [];
      if (isDeviceUpdate(query)) return [[CODE_ID]];
      if (isProofInsert(query)) return [];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    expect(queries.filter(isDeviceUpdate)).toHaveLength(1);
    expect(queries.filter(isProofInsert)).toHaveLength(1);
    expect(
      queries.filter(query => query.text === 'ROLLBACK TO SAVEPOINT pending_poll')
    ).toHaveLength(1);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
  });

  it('answers both concurrent early polls with slow_down and grows the interval once when a proof races', async () => {
    const { shared, queries, first, second } = racedEarlyPollClients();
    const outcomes = await Promise.all([
      new IdentityStore(first as unknown as pg.Client).transaction(tx =>
        exchangeDeviceCode(tx, { ...input, firstParty }, null)
      ),
      new IdentityStore(second as unknown as pg.Client).transaction(tx =>
        exchangeDeviceCode(tx, { ...input, firstParty }, null)
      ),
    ]);
    expect(outcomes).toEqual([
      { outcome: 'slow_down', feedEntries: [] },
      { outcome: 'slow_down', feedEntries: [] },
    ]);
    expect(shared.device.pollIntervalSeconds).toBe(10);
    expect(shared.proofs.size).toBe(1);
    expect(queries.filter(isDeviceUpdate)).toHaveLength(2);
    expect(
      queries.filter(query => query.text === 'ROLLBACK TO SAVEPOINT pending_poll')
    ).toHaveLength(1);
    expect(queries.filter(query => query.text === 'ROLLBACK')).toHaveLength(0);
  });
});
