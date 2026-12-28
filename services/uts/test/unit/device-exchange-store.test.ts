import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type { DeviceExchangeInput } from '../../src/signin/store';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { exchangeDeviceCode } from '../../src/signin/device/exchange-store';
import { effectiveSessionSso } from '../../src/subjects/selected-sso';
import { fakeDatabase, type Query, type QueryResponder } from '../fake-database-support';

const CODE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CLIENT_ID = 'kilo-cli';
const HASH = new Uint8Array(32).fill(1);
const REFRESH_HASH = new Uint8Array(32).fill(2);
const JKT = new Uint8Array(32).fill(3);
const OTHER_JKT = new Uint8Array(32).fill(4);

const database = (respond: QueryResponder = () => undefined) =>
  fakeDatabase(respond, { emptyRows: true });

/**
 * Emulates two overlapping early polls against one device row and its single-use proof ledger.
 * Both statements capture their snapshot before either commits; the second waits for the first
 * transaction's row lock, rechecks the committed row, updates it, then loses the proof insert
 * and must roll back its extra interval growth.
 */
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
  const snapshotProofs: boolean[] = [];
  const intervalsApplied: number[] = [];
  let polls = 0;
  let committed = false;
  let resolveFirstPollCaptured!: () => void;
  const firstPollCaptured = new Promise<void>(resolve => {
    resolveFirstPollCaptured = resolve;
  });
  let resolveBothSnapshots!: () => void;
  const bothSnapshots = new Promise<void>(resolve => {
    resolveBothSnapshots = resolve;
  });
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
  const client = (isFirst: boolean) => {
    let dirty: typeof shared.device | null = null;
    let pendingProofs: string[] = [];
    return {
      async query(
        config: { text: string; values?: readonly unknown[] } | string,
        params?: readonly unknown[]
      ) {
        const text = typeof config === 'string' ? config : config.text;
        const query = {
          text,
          params: params ?? (typeof config === 'string' ? [] : (config.values ?? [])),
        };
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
        if (isDevicePoll(query)) {
          ++polls;
          const snapshot = { ...(dirty ?? shared.device) };
          const proofSpent = shared.proofs.has('proof-1') || pendingProofs.includes('proof-1');
          snapshotProofs.push(proofSpent);
          if (isFirst) resolveFirstPollCaptured();
          if (polls === 2) resolveBothSnapshots();
          await bothSnapshots;
          if (!isFirst) await firstCommit;
          // PostgreSQL rechecks the UPDATE's window predicate against the row it locks.
          const base = dirty ?? shared.device;
          const inWindow = snapshot.early ? base.early : !base.early;
          const updated = !proofSpent && base.status === 'pending' && base.live && inWindow;
          if (updated) {
            dirty = {
              ...base,
              early: true,
              pollIntervalSeconds: snapshot.early
                ? Math.min(60, base.pollIntervalSeconds + 5)
                : base.pollIntervalSeconds,
            };
            intervalsApplied.push(dirty.pollIntervalSeconds);
          }
          return result('SELECT', [
            {
              id: snapshot.id,
              clientId: snapshot.clientId,
              status: snapshot.status,
              accountId: snapshot.accountId,
              jkt: snapshot.jkt,
              live: snapshot.live,
              early: snapshot.early,
              proofSpent,
              updated,
            },
          ]);
        }
        if (isDeviceSelect(query)) {
          const row = dirty ?? shared.device;
          return result('SELECT', [
            [
              row.id,
              row.clientId,
              row.status,
              row.accountId,
              row.jkt,
              row.live,
              row.early,
              shared.proofs.has('proof-1'),
            ],
          ]);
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
  return {
    shared,
    queries,
    snapshotProofs,
    intervalsApplied,
    firstPollCaptured,
    first: client(true),
    second: client(false),
    retry: client(false),
  };
}

const isDevicePoll = (query: Query) => query.text.includes('WITH current_row AS');
const isDeviceSelect = (query: Query) =>
  query.text.includes('from "uts"."device_codes"') &&
  !query.text.toLowerCase().includes('for update') &&
  !isDevicePoll(query);
const isDeviceLockedSelect = (query: Query) =>
  query.text.includes('from "uts"."device_codes"') && query.text.includes('for update');
const isDeviceUpdate = (query: Query) =>
  query.text.toLowerCase().startsWith('update "uts"."device_codes"');
const isProofInsert = (query: Query) =>
  query.text.toLowerCase().includes('insert into "uts"."dpop_proofs"');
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
  query.text.toLowerCase().includes('update "uts"."refresh_grants"');
const isIssuanceLimit = (query: Query) =>
  query.text.includes('AS allowed') && query.text.includes('count(*)');
const isThirdPartyFamilySelect = (query: Query) =>
  query.text.includes('from "uts"."third_party_grant_families"');
const isThirdPartyFamilyLock = (query: Query) =>
  isThirdPartyFamilySelect(query) && query.text.toLowerCase().includes('for update');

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
  proofSpent: boolean;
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
    proofSpent: false,
    ...row,
  };
  return [
    [
      state.id,
      state.clientId,
      state.status,
      state.accountId,
      state.jkt,
      state.live,
      state.early,
      state.proofSpent,
    ],
  ];
}

/** Result row of the merged unlocked device-code poll CTE, as `pg` decodes its named columns. */
function pollRows(row: Partial<InitialState> & { updated?: boolean } = {}) {
  const state: InitialState = {
    id: CODE_ID,
    clientId: CLIENT_ID,
    status: 'pending',
    accountId: null,
    jkt: null,
    live: true,
    early: false,
    proofSpent: false,
    ...row,
  };
  return [
    {
      id: state.id,
      clientId: state.clientId,
      status: state.status,
      accountId: state.accountId,
      jkt: state.jkt,
      live: state.live,
      early: state.early,
      proofSpent: state.proofSpent,
      updated: row.updated ?? false,
    },
  ];
}

type LockedState = Partial<InitialState> & {
  gatePassId?: string | null;
  scopes?: string[] | null;
  orgId?: string | null;
  resources?: string[] | null;
  selectedSsoConnection?: string | null;
  selectedSsoOrganization?: string | null;
  selectedSsoActivation?: string | null;
  authTime?: string | null;
  provenAuthTime?: string | null;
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
    proofSpent: false,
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
      row.resources ?? null,
      row.selectedSsoConnection ?? null,
      row.selectedSsoOrganization ?? null,
      row.selectedSsoActivation ?? null,
      row.authTime ?? '2026-01-01T00:00:00.000Z',
      row.provenAuthTime ?? null,
      row.amr ?? ['oauth'],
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
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a mismatched client id with a single unlocked read', async () => {
    const { db, queries } = database(query =>
      isDevicePoll(query) ? pollRows({ clientId: 'another-client' }) : undefined
    );
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(queries[0].text).toContain('d.client_id =');
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers an expired code without locking', async () => {
    const { db, queries } = database(query =>
      isDevicePoll(query) ? pollRows({ live: false }) : undefined
    );
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'expired_token',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(queries[0].text).toContain('d.expires_at > now()');
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a denied code without locking', async () => {
    const { db, queries } = database(query =>
      isDevicePoll(query) ? pollRows({ status: 'denied', accountId: 'acct-1' }) : undefined
    );
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'access_denied',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a consumed code replayed under another DPoP key without locking', async () => {
    const { db, queries } = database(query =>
      isDevicePoll(query)
        ? pollRows({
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
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers an early third-party poll with a single conditional-update statement and no row lock', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: true, updated: true });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'slow_down',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    const poll = queries[0];
    expect(isDevicePoll(poll)).toBe(true);
    expect(poll.text).toMatch(/d\.status = 'pending'::uts\.device_code_status/);
    expect(poll.text).toContain(
      'coalesce(d.last_polled_at > now() - make_interval(secs => d.poll_interval_seconds), false)'
    );
    expect(poll.text).toContain('when c.early then least(60, d.poll_interval_seconds + 5)');
    expect(poll.text).toContain('else d.poll_interval_seconds');
    expect(poll.text).toContain(
      'when c.early then d.last_polled_at > now() - make_interval(secs => d.poll_interval_seconds)'
    );
    expect(poll.text).toContain(
      'else d.last_polled_at is null or d.last_polled_at <= now() - make_interval(secs => d.poll_interval_seconds)'
    );
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers an early poll with a spent DPoP proof read-only without locking or updating', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: true, proofSpent: true });
      if (isDeviceSelect(query)) return initialRows({ early: true, proofSpent: true });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'slow_down',
      feedEntries: [],
    });
    expect(queries).toHaveLength(2);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(isDeviceSelect(queries[1])).toBe(true);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a due third-party poll with a single conditional-update statement and no row lock', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false, updated: true });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'authorization_pending',
      feedEntries: [],
    });
    expect(queries).toHaveLength(1);
    const poll = queries[0];
    expect(isDevicePoll(poll)).toBe(true);
    expect(poll.text).toMatch(/d\.status = 'pending'::uts\.device_code_status/);
    expect(poll.text).toMatch(
      /coalesce\(d\.last_polled_at > now\(\) - make_interval\(secs => d\.poll_interval_seconds\), false\)/
    );
    expect(poll.text).toContain('least(60');
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('re-evaluates a duplicate due poll as slow_down without mutating the row', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false, proofSpent: true });
      if (isDeviceSelect(query)) return initialRows({ early: true, proofSpent: true });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'slow_down',
      feedEntries: [],
    });
    expect(queries).toHaveLength(2);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(isDeviceSelect(queries[1])).toBe(true);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('answers a replayed proof as dpop_replay after re-reading a still-due pending row', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false, proofSpent: true });
      if (isDeviceSelect(query)) return initialRows({ early: false, proofSpent: true });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    expect(queries).toHaveLength(2);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(isDeviceSelect(queries[1])).toBe(true);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('falls back to the locked path after a raced conditional update without consuming the proof twice', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false });
      if (isDeviceSelect(query)) return initialRows({ early: false });
      if (isDeviceLockedSelect(query)) return lockedRows({ early: false });
      if (isProofInsert(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'authorization_pending',
      feedEntries: [],
    });
    expect(queries.filter(isDevicePoll)).toHaveLength(1);
    expect(queries.filter(isDeviceSelect)).toHaveLength(1);
    expect(queries.filter(isProofInsert)).toHaveLength(1);
    expect(queries.filter(isDeviceLockedSelect)).toHaveLength(1);
    const updates = queries.filter(isDeviceUpdate);
    expect(updates).toHaveLength(1);
    const pollAt = queries.findIndex(isDevicePoll);
    const resolveAt = queries.findIndex(isDeviceSelect);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    const proofAt = queries.findIndex(isProofInsert);
    expect(pollAt).toBeLessThan(resolveAt);
    expect(resolveAt).toBeLessThan(lockedAt);
    expect(lockedAt).toBeLessThan(proofAt);
    expect(updates[0].params).toEqual([CODE_ID]);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('falls back when a competing poll makes a due poll early and grows the interval once', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false });
      if (isDeviceSelect(query)) return initialRows({ early: false });
      if (isDeviceLockedSelect(query)) return lockedRows({ early: true });
      if (isProofInsert(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'slow_down',
      feedEntries: [],
    });
    const updates = queries.filter(isDeviceUpdate);
    expect(updates).toHaveLength(1);
    const poll = queries.find(isDevicePoll);
    expect(poll?.text).toContain(
      'when c.early then d.last_polled_at > now() - make_interval(secs => d.poll_interval_seconds)'
    );
    expect(poll?.text).toContain(
      'else d.last_polled_at is null or d.last_polled_at <= now() - make_interval(secs => d.poll_interval_seconds)'
    );
    expect(updates[0].text).toContain('least(60');
    expect(updates[0].params).toEqual([CODE_ID]);
    expect(queries.filter(isProofInsert)).toHaveLength(1);
    expect(queries.filter(isDeviceLockedSelect)).toHaveLength(1);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    const proofAt = queries.findIndex(isProofInsert);
    expect(lockedAt).toBeLessThan(proofAt);
    expect(queries.some(isAdvisoryShared)).toBe(false);
  });

  it('rejects an approved exchange whose stored amr contains an unknown authentication method', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query))
        return pollRows({ status: 'approved', accountId: 'acct-1', jkt: Buffer.from(JKT) });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          amr: ['password'],
        });
      if (isProofInsert(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).rejects.toThrow();
    expect(queries.some(isSubjectUnrevokedSelect)).toBe(false);
    expect(queries.some(isDeviceUpdate)).toBe(false);
  });

  it('completes a first-party approval race after the fallback with one proof consumption', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false, accountId: null });
      if (isDeviceSelect(query)) return initialRows({ early: false, accountId: null });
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
      if (isDevicePoll(query)) return pollRows({ early: false, accountId: null });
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
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries).toHaveLength(3);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(isAdvisoryShared(queries[1])).toBe(true);
    expect(isDeviceLockedSelect(queries[2])).toBe(true);
  });

  it('locks the subject before the device row and checks the approving session before consuming the proof', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query))
        return pollRows({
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
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(isAdvisoryShared(queries[1])).toBe(true);
    expect(isDeviceLockedSelect(queries[2])).toBe(true);
    expect(isGatePassSelect(queries[3])).toBe(true);
    expect(isBrowserSessionShareSelect(queries[4])).toBe(true);
    expect(queries[4].text).toContain('uts.revocations');
    expect(queries[4].text).toContain('subject_cutoff');
    expect(queries[4].text).toMatch(/for share/i);
    expect(isProofInsert(queries[5])).toBe(true);
  });

  it('rejects an approved exchange whose approving session ended without consuming its proof', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query))
        return pollRows({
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

  it('rejects an approved third-party exchange whose approving session ended before touching grant families', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1', gatePassId: 'pass-1' });
      if (isGatePassSelect(query)) return [['session-1']];
      if (isBrowserSessionShareSelect(query)) return [];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries).toHaveLength(5);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(isAdvisoryShared(queries[1])).toBe(true);
    expect(isDeviceLockedSelect(queries[2])).toBe(true);
    expect(isGatePassSelect(queries[3])).toBe(true);
    expect(isBrowserSessionShareSelect(queries[4])).toBe(true);
    expect(queries.some(query => query.text.includes('third_party_grant_families'))).toBe(false);
    expect(queries.some(query => query.text.includes('pg_advisory_xact_lock('))).toBe(false);
  });

  it('rejects an org-bound exchange whose stored WorkOS connection is disabled before consuming the code', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: { kind: 'not_checked' },
    };
    const { db, queries } = database(query => {
      if (isDevicePoll(query))
        return pollRows({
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
          scopes: ['kilo-api:permission-policy.read'],
          orgId,
          selectedSsoConnection: 'conn_disabled',
          selectedSsoOrganization: 'workos_org_1',
        });
      if (isProofInsert(query)) return [['proof-1']];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      if (isAccountStatusSelect(query)) return [['active']];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, { ...input, firstParty }, authority, undefined, { kind: 'absent' })
    ).resolves.toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isGrantUpdate)).toBe(false);
    expect(
      queries.some(query => query.text.toLowerCase().includes('insert into "uts"."refresh_grants"'))
    ).toBe(false);
  });

  it('retries an org-bound exchange when the stored WorkOS connection authority is unavailable', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: { kind: 'not_checked' },
    };
    const { db, queries } = database(query => {
      if (isDevicePoll(query))
        return pollRows({ status: 'approved', accountId: 'acct-1', jkt: Buffer.from(JKT) });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          scopes: ['kilo-api:permission-policy.read'],
          orgId,
          selectedSsoConnection: 'conn_live',
          selectedSsoOrganization: 'workos_org_1',
        });
      if (isProofInsert(query)) return [['proof-1']];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      if (isAccountStatusSelect(query)) return [['active']];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, { ...input, firstParty }, authority, undefined, {
        kind: 'unavailable',
      })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isGrantUpdate)).toBe(false);
  });

  it('uses the organization’s live authority when the session connection authority is absent', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const sso = {
      kind: 'ok' as const,
      appOrganizationId: orgId,
      orgName: 'Org',
      workosOrganizationId: 'workos_org_1',
      workosConnectionIds: ['conn_live'],
      workosConnectionId: 'conn_live',
      verifiedDomains: [],
      enforcement: 'optional' as const,
    };
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso,
    };
    const { db } = database(query => {
      if (isDevicePoll(query))
        return pollRows({ status: 'approved', accountId: 'acct-1', jkt: Buffer.from(JKT) });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          scopes: ['kilo-api:permission-policy.read'],
          orgId,
          selectedSsoConnection: 'conn_live',
          selectedSsoOrganization: 'workos_org_1',
        });
      if (isProofInsert(query)) return [['proof-1']];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      if (isAccountStatusSelect(query)) return [['active']];
      if (isIssuanceLimit(query)) return [{ allowed: false }];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, { ...input, firstParty }, authority, undefined, { kind: 'absent' })
    ).resolves.toEqual({ outcome: 'grant_limit', feedEntries: [] });
  });

  it('keeps an unavailable device session SSO ahead of a live organization SSO authority', () => {
    const orgId = '00000000-0000-0000-0000-000000000000';
    const liveSso = {
      kind: 'ok' as const,
      appOrganizationId: orgId,
      orgName: 'Org',
      workosOrganizationId: 'workos_org_1',
      workosConnectionIds: ['conn_live'],
      workosConnectionId: 'conn_live',
      verifiedDomains: [],
      enforcement: 'optional' as const,
    };
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: liveSso,
    };
    expect(effectiveSessionSso({ kind: 'unavailable' }, authority)).toEqual({
      kind: 'unavailable',
    });
    expect(effectiveSessionSso({ kind: 'absent' }, authority)).toEqual(liveSso);
    expect(effectiveSessionSso(null, authority)).toEqual(liveSso);
    expect(effectiveSessionSso(undefined, authority)).toEqual(liveSso);
    expect(effectiveSessionSso(null, null)).toBeNull();
    expect(effectiveSessionSso(undefined, null)).toBeUndefined();
  });

  it('retries first-party exchange with unavailable session SSO and live org SSO', async () => {
    const orgId = '00000000-0000-0000-0000-000000000000';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: {
        kind: 'ok',
        appOrganizationId: orgId,
        orgName: 'Org',
        workosOrganizationId: 'workos_org_1',
        workosConnectionIds: ['conn_live'],
        workosConnectionId: 'conn_live',
        verifiedDomains: [],
        enforcement: 'optional',
      },
    };
    const { db, queries } = database(query => {
      if (isDevicePoll(query))
        return pollRows({ status: 'approved', accountId: 'acct-1', jkt: Buffer.from(JKT) });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          scopes: ['kilo-api:permission-policy.read'],
          orgId,
          selectedSsoConnection: 'conn_live',
          selectedSsoOrganization: 'workos_org_1',
        });
      if (isProofInsert(query)) return [['proof-1']];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      if (isAccountStatusSelect(query)) return [['active']];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, { ...input, firstParty }, authority, undefined, {
        kind: 'unavailable',
      })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isGrantUpdate)).toBe(false);
    expect(
      queries.some(query => query.text.toLowerCase().includes('insert into "uts"."refresh_grants"'))
    ).toBe(false);
  });

  it('retries third-party exchange with unavailable session SSO and live org SSO', async () => {
    const orgId = '00000000-0000-0000-0000-000000000000';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: {
        kind: 'ok',
        appOrganizationId: orgId,
        orgName: 'Org',
        workosOrganizationId: 'workos_org_1',
        workosConnectionIds: ['conn_live'],
        workosConnectionId: 'conn_live',
        verifiedDomains: [],
        enforcement: 'optional',
      },
    };
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1' });
      if (isIssuanceLimit(query)) return [{ allowed: true }];
      if (isThirdPartyFamilyLock(query))
        return [
          [
            'acct-1',
            orgId,
            ['kilo-mcp:catalog.read'],
            '2026-01-01T00:00:00.000Z',
            ['device_grant'],
            null,
            'conn_live',
            'workos_org_1',
            'org_sso_1',
            null,
            null,
            'activation_1',
          ],
        ];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      if (isAccountStatusSelect(query)) return [['active']];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, input, authority, undefined, { kind: 'unavailable' })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(
      queries.some(query =>
        query.text.toLowerCase().includes('insert into "uts"."third_party_refresh_tokens"')
      )
    ).toBe(false);
  });

  it('uses live org SSO for third-party exchange when session SSO is absent', async () => {
    const orgId = '00000000-0000-0000-0000-000000000000';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: {
        kind: 'ok',
        appOrganizationId: orgId,
        orgName: 'Org',
        workosOrganizationId: 'workos_org_1',
        workosConnectionIds: ['conn_live'],
        workosConnectionId: 'conn_live',
        verifiedDomains: [],
        enforcement: 'optional',
      },
    };
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1' });
      if (isIssuanceLimit(query)) return [{ allowed: false }];
      if (isThirdPartyFamilyLock(query))
        return [
          [
            'acct-1',
            orgId,
            ['kilo-mcp:catalog.read'],
            '2026-01-01T00:00:00.000Z',
            ['device_grant'],
            null,
            'conn_live',
            'workos_org_1',
            'org_sso_1',
            null,
            null,
            'activation_1',
          ],
        ];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      if (isAccountStatusSelect(query)) return [['active']];
      if (isDeviceSelect(query)) return [[CODE_ID]];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, input, authority, undefined, { kind: 'absent' })
    ).resolves.toEqual({ outcome: 'grant_limit', feedEntries: [] });
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(
      queries.some(query =>
        query.text.toLowerCase().includes('insert into "uts"."third_party_refresh_tokens"')
      )
    ).toBe(false);
  });

  it('retries an org-bound third-party exchange when organization authority is unavailable and session SSO is absent', async () => {
    const orgId = '00000000-0000-0000-0000-000000000000';
    const authority: OrgAuthorityAnswer = { kind: 'unavailable' };
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1' });
      if (isIssuanceLimit(query)) return [{ allowed: true }];
      if (isThirdPartyFamilyLock(query))
        return [
          [
            'acct-1',
            orgId,
            ['kilo-mcp:catalog.read'],
            '2026-01-01T00:00:00.000Z',
            ['device_grant'],
            null,
            'conn_live',
            'workos_org_1',
            'org_sso_1',
            null,
            null,
            'activation_1',
          ],
        ];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, input, authority, undefined, { kind: 'absent' })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(
      queries.some(query =>
        query.text.toLowerCase().includes('insert into "uts"."third_party_refresh_tokens"')
      )
    ).toBe(false);
  });

  it('rejects cross-organization optional SSO provenance when the originating connection is disabled', async () => {
    const orgId = '00000000-0000-0000-0000-000000000000';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: {
        kind: 'ok',
        appOrganizationId: orgId,
        orgName: 'Org',
        workosOrganizationId: 'workos_org_1',
        workosConnectionIds: ['conn_live'],
        workosConnectionId: 'conn_live',
        verifiedDomains: [],
        enforcement: 'optional',
      },
    };
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1' });
      if (isIssuanceLimit(query)) return [{ allowed: true }];
      if (isThirdPartyFamilyLock(query))
        return [
          [
            'acct-1',
            orgId,
            ['kilo-mcp:catalog.read'],
            '2026-01-01T00:00:00.000Z',
            ['device_grant'],
            null,
            'conn_other_disabled',
            'workos_org_other',
            'org_sso_1',
            null,
            null,
            'activation_1',
          ],
        ];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, input, authority, undefined, { kind: 'absent' })
    ).resolves.toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(
      queries.some(query =>
        query.text.toLowerCase().includes('insert into "uts"."third_party_refresh_tokens"')
      )
    ).toBe(false);
  });

  it('rejects an org-bound third-party exchange whose stored WorkOS connection is disabled before consuming the code', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: { id: orgId, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: { kind: 'not_checked' },
    };
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1' });
      if (isIssuanceLimit(query)) return [{ allowed: true }];
      if (isThirdPartyFamilyLock(query))
        return [
          [
            'acct-1',
            orgId,
            ['kilo-mcp:catalog.read'],
            '2026-01-01T00:00:00.000Z',
            ['device_grant'],
            null,
            'conn_disabled',
            'workos_org_1',
            'org_sso_1',
            null,
            null,
            'activation_1',
          ],
        ];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, input, authority, undefined, { kind: 'absent' })
    ).resolves.toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(
      queries.some(query =>
        query.text.toLowerCase().includes('insert into "uts"."third_party_refresh_tokens"')
      )
    ).toBe(false);
  });

  it('raises the org-bound third-party retry with the pending family WorkOS connection', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const { db } = database(query => {
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1' });
      if (isIssuanceLimit(query)) return [{ allowed: true }];
      if (isThirdPartyFamilySelect(query) && !isThirdPartyFamilyLock(query))
        return [[orgId, ['kilo-mcp:catalog.read'], 'conn_pending']];
      return undefined;
    });
    await expect(
      exchangeDeviceCode(db, input, null, {
        mode: 'observe',
        sessionSso: undefined,
        domainSso: undefined,
        bindingMissing: true,
      })
    ).rejects.toMatchObject({
      accountId: 'acct-1',
      orgId,
      ssoConnectionId: 'conn_pending',
    });
  });

  it('raises the org-bound third-party retry with the locked family WorkOS connection', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const { db } = database(query => {
      if (isDevicePoll(query)) return pollRows({ status: 'approved', accountId: 'acct-1' });
      if (isAdvisoryShared(query)) return [];
      if (isDeviceLockedSelect(query))
        return lockedRows({ status: 'approved', accountId: 'acct-1' });
      if (isIssuanceLimit(query)) return [{ allowed: true }];
      if (isThirdPartyFamilyLock(query))
        return [
          [
            'acct-1',
            orgId,
            ['kilo-mcp:catalog.read'],
            '2026-01-01T00:00:00.000Z',
            ['device_grant'],
            null,
            'conn_family',
            'workos_org_1',
            'org_sso_1',
            null,
            null,
            'activation_1',
          ],
        ];
      if (isSubjectUnrevokedSelect(query)) return [['acct-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, input, null)).rejects.toMatchObject({
      accountId: 'acct-1',
      orgId,
      ssoConnectionId: 'conn_family',
    });
  });

  it('revokes an approved grant when the code is consumed under the same key before the locked read with a fresh DPoP proof', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query))
        return pollRows({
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
      if (isProofInsert(query)) return [['proof-1']];
      if (isRefreshGrantSelect(query)) return [[null]];
      if (isGrantUpdate(query)) return [];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(queries.some(isProofInsert)).toBe(true);
    expect(queries.some(isGrantUpdate)).toBe(true);
  });

  it('returns dpop_replay without revoking when an early poll proof conflicts with a consumed code', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: true, proofSpent: true });
      if (isDeviceSelect(query))
        return initialRows({
          status: 'consumed',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          proofSpent: true,
        });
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
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    expect(queries.filter(isDevicePoll)).toHaveLength(1);
    expect(queries.filter(isDeviceSelect)).toHaveLength(1);
    const advisoryAt = queries.findIndex(isAdvisoryShared);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    expect(advisoryAt).toBeGreaterThanOrEqual(0);
    expect(advisoryAt).toBeLessThan(lockedAt);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isProofInsert)).toBe(false);
  });

  it('takes the subject lock before the row on a proof-conflict fallback and does not retry the spent proof', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false, proofSpent: true });
      if (isDeviceSelect(query))
        return initialRows({
          status: 'approved',
          accountId: 'acct-1',
          jkt: Buffer.from(JKT),
          proofSpent: true,
        });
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
    expect(queries.filter(isDevicePoll)).toHaveLength(1);
    expect(queries.filter(isDeviceSelect)).toHaveLength(1);
    expect(queries.some(isProofInsert)).toBe(false);
    expect(queries.some(isTryAdvisoryShared)).toBe(false);
    const advisoryAt = queries.findIndex(isAdvisoryShared);
    const lockedAt = queries.findIndex(isDeviceLockedSelect);
    expect(advisoryAt).toBeGreaterThanOrEqual(0);
    expect(advisoryAt).toBeLessThan(lockedAt);
  });

  it('updates a fresh first-party pending poll in one read-and-update statement without a subject lock, proof lookup, or savepoint', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false, updated: true });
      if (isProofInsert(query)) return [['proof-1']];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'authorization_pending',
      feedEntries: [],
    });
    expect(queries).toHaveLength(2);
    expect(isDevicePoll(queries[0])).toBe(true);
    expect(isProofInsert(queries[1])).toBe(true);
    expect(queries[0].text).toMatch(
      /exists \(select 1 from "uts"\."dpop_proofs" where "uts"\."dpop_proofs"\."jkt" = \$\d+ and "uts"\."dpop_proofs"\."jti" = \$\d+\)/
    );
    expect(queries[0].params).toContainEqual(Buffer.from(JKT));
    expect(queries[0].params).toContain('proof-1');
    expect(queries[0].text).toContain("d.status = 'pending'::uts.device_code_status");
    expect(queries[0].text).toContain('NOT c.proof_spent');
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isAdvisoryShared)).toBe(false);
    expect(queries.some(query => query.text.includes('SAVEPOINT'))).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
  });

  it('answers a matched pending poll whose proof is spent before its conditional update as dpop_replay without mutating the row', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false, proofSpent: false });
      if (isDeviceSelect(query)) return initialRows({ early: false, proofSpent: true });
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).resolves.toEqual({
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    expect(queries).toHaveLength(2);
    expect(queries.filter(isDevicePoll)).toHaveLength(1);
    expect(queries.filter(isDeviceSelect)).toHaveLength(1);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(isProofInsert)).toBe(false);
    expect(queries.some(isDeviceLockedSelect)).toBe(false);
  });

  it('aborts the transaction when a concurrent request spends the proof after the conditional update', async () => {
    const { db, queries } = database(query => {
      if (isDevicePoll(query)) return pollRows({ early: false, updated: true });
      if (isProofInsert(query)) return [];
      return undefined;
    });
    await expect(exchangeDeviceCode(db, { ...input, firstParty }, null)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.filter(isDevicePoll)).toHaveLength(1);
    expect(queries.filter(isProofInsert)).toHaveLength(1);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(query => query.text.includes('SAVEPOINT'))).toBe(false);
    const pollAt = queries.findIndex(isDevicePoll);
    const proofAt = queries.findIndex(isProofInsert);
    expect(pollAt).toBeLessThan(proofAt);
  });

  it('rolls back the overlapping poll that loses the proof insert and retries as slow_down with one interval increase', async () => {
    const {
      shared,
      queries,
      snapshotProofs,
      intervalsApplied,
      firstPollCaptured,
      first,
      second,
      retry,
    } = racedEarlyPollClients();
    const firstOutcome = new IdentityStore(first as unknown as pg.Client).transaction(tx =>
      exchangeDeviceCode(tx, { ...input, firstParty }, null)
    );
    await firstPollCaptured;
    const secondOutcome = new IdentityStore(second as unknown as pg.Client).transaction(tx =>
      exchangeDeviceCode(tx, { ...input, firstParty }, null)
    );
    await expect(firstOutcome).resolves.toEqual({ outcome: 'slow_down', feedEntries: [] });
    await expect(secondOutcome).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    const retried = await new IdentityStore(retry as unknown as pg.Client).transaction(tx =>
      exchangeDeviceCode(tx, { ...input, firstParty }, null)
    );
    expect(retried).toEqual({ outcome: 'slow_down', feedEntries: [] });
    expect(snapshotProofs).toEqual([false, false, true]);
    expect(intervalsApplied).toEqual([10, 15]);
    expect(shared.device.pollIntervalSeconds).toBe(10);
    expect(shared.proofs.size).toBe(1);
    expect(queries.filter(isDevicePoll)).toHaveLength(3);
    expect(queries.filter(isDeviceSelect)).toHaveLength(1);
    expect(queries.filter(isProofInsert)).toHaveLength(2);
    expect(queries.filter(query => query.text === 'ROLLBACK')).toHaveLength(1);
    expect(queries.some(isDeviceUpdate)).toBe(false);
    expect(queries.some(query => query.text.includes('SAVEPOINT'))).toBe(false);
  });
});
