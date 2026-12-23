import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { grantConsent } from '../../src/third-party/consent-store';

/**
 * Deterministic, isolated concurrency stub for the consent-grant TOCTOU races.
 *
 * It models PostgreSQL READ COMMITTED row locking locally (no network or database): an
 * uncommitted UPDATE holds FOR NO KEY UPDATE and stays invisible to grantConsent until the
 * barrier releases it. On sign-out/client block, a statement that takes FOR SHARE waits for the
 * writer and then re-evaluates the live predicate (EvalPlanQual); a statement without a
 * conflicting lock reads the stale row and proceeds. On account block, lockAccount waits on the
 * row in the mode it requests and the re-check decides whether grantConsent may continue.
 */

const dialect = new PgDialect();
const SEED = 20_261_222;
const ACCOUNT_ID = 'account-race';
const SESSION_ID = '00000000-0000-0000-0000-000000000000';
const CLIENT_ID = 'client-race';

const input = {
  environment: 'development' as const,
  sessionTokenHash: new Uint8Array(32).fill(1),
  clientId: CLIENT_ID,
  orgId: null,
  scopes: ['kilo-mcp:catalog.read'],
};

type LockMode = 'key share' | 'share' | 'no key update' | 'update';
const LOCK_MODES: readonly LockMode[] = ['key share', 'share', 'no key update', 'update'];
/** PostgreSQL row-lock conflict matrix for the four row-level lock strengths. */
const ROW_LOCK_CONFLICTS: Record<LockMode, readonly LockMode[]> = {
  'key share': ['update'],
  share: ['no key update', 'update'],
  'no key update': ['share', 'no key update', 'update'],
  update: ['key share', 'share', 'no key update', 'update'],
};

function asLockMode(mode: string): LockMode {
  if (!LOCK_MODES.includes(mode as LockMode)) {
    throw new Error(`unexpected row lock mode in consent race stub: ${mode}`);
  }
  return mode as LockMode;
}

type Waiter = { token: number; mode: LockMode; resolve: () => void };
type LockEntry = { holders: Map<number, LockMode>; waiters: Waiter[] };
type Target = 'session' | 'client' | 'account';
type RowState = {
  accountStatus: 'active' | 'blocked';
  sessionStatus: 'active' | 'revoked';
  clientStatus: 'active' | 'blocked';
  consents: Map<string, { status: 'active' | 'revoked' }>;
};

class FaultStub {
  readonly state: RowState = {
    accountStatus: 'active',
    sessionStatus: 'active',
    clientStatus: 'active',
    consents: new Map(),
  };
  private readonly locks = new Map<string, LockEntry>();
  private tokenSequence = 0;
  lastCombinedSql = '';
  lastWriteSql = '';
  existingRequiresReview = false;
  recentSignIn = true;
  /** The one concurrent writer commit released when the grant reaches its blocking point. */
  releaseConcurrent: (() => void) | undefined;

  constructor(private readonly seed: number) {}

  private token() {
    this.tokenSequence += 1;
    return this.seed + this.tokenSequence;
  }

  private canAcquire(entry: LockEntry, token: number, mode: LockMode) {
    for (const [holder, holderMode] of entry.holders) {
      if (holder === token) continue;
      if (ROW_LOCK_CONFLICTS[mode].includes(holderMode)) return false;
    }
    return true;
  }

  private drain(entry: LockEntry) {
    while (entry.waiters.length > 0) {
      const waiter = entry.waiters[0];
      if (waiter === undefined || !this.canAcquire(entry, waiter.token, waiter.mode)) return;
      entry.waiters.shift();
      entry.holders.set(waiter.token, waiter.mode);
      waiter.resolve();
    }
  }

  private acquire(
    key: string,
    mode: LockMode,
    token: number,
    releaseConcurrent = false
  ): Promise<void> {
    const existing = this.locks.get(key);
    const entry: LockEntry = existing ?? { holders: new Map(), waiters: [] };
    if (existing === undefined) this.locks.set(key, entry);
    if (this.canAcquire(entry, token, mode)) {
      entry.holders.set(token, mode);
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      entry.waiters.push({ token, mode, resolve });
      if (releaseConcurrent) {
        const release = this.releaseConcurrent;
        this.releaseConcurrent = undefined;
        release?.();
      }
    });
  }

  private releaseLocks(token: number) {
    for (const entry of this.locks.values()) {
      if (entry.holders.delete(token)) this.drain(entry);
    }
  }

  async startWriter(target: Target, apply: (state: RowState) => void) {
    const token = this.token();
    // A non-key UPDATE (e.g. accounts.status / browser_sessions.status) takes FOR NO KEY UPDATE.
    await this.acquire(target, 'no key update', token);
    let committed = false;
    return {
      commit: () => {
        if (committed) return;
        committed = true;
        apply(this.state);
        this.releaseLocks(token);
      },
    };
  }

  private cteBlock(text: string, name: string) {
    const start = text.indexOf(`${name} AS MATERIALIZED`);
    if (start === -1) return undefined;
    const ends = ['live_client AS MATERIALIZED', 'existing_consent AS MATERIALIZED', 'gate AS (']
      .map(marker => text.indexOf(marker, start + 1))
      .filter(index => index !== -1);
    return text.slice(start, ends.length > 0 ? Math.min(...ends) : text.length);
  }

  private async runCombined(text: string, token: number) {
    this.lastCombinedSql = text;
    const sessionCte = this.cteBlock(text, 'live_session');
    const clientCte = this.cteBlock(text, 'live_client');
    let sessionActive = this.state.sessionStatus === 'active';
    let clientActive = this.state.clientStatus === 'active';

    // FOR SHARE waits for an uncommitted status UPDATE and re-reads the committed row.
    if (sessionCte?.includes('FOR SHARE')) {
      await this.acquire('session', 'share', token, true);
      sessionActive = this.state.sessionStatus === 'active';
    }
    if (clientCte?.includes('FOR SHARE')) {
      await this.acquire('client', 'share', token, true);
      clientActive = this.state.clientStatus === 'active';
    }

    let existingConsentId: string | null = null;
    for (const [id, consent] of this.state.consents) {
      if (consent.status === 'active') {
        existingConsentId = id;
        break;
      }
    }
    // The gate CTE only reads the browser session, not the account row.
    const recent = sessionActive ? this.recentSignIn : null;
    const passkey = sessionActive ? false : null;

    // A statement without FOR SHARE computes from the stale state, then the concurrent writer
    // commits before the following insert statement runs.
    const release = this.releaseConcurrent;
    this.releaseConcurrent = undefined;
    release?.();

    const usableConsentId =
      existingConsentId !== null &&
      this.existingRequiresReview &&
      text.includes('AND NOT requires_review')
        ? null
        : existingConsentId;
    return {
      session_active: sessionActive,
      client_active: clientActive,
      existing_consent_id: usableConsentId,
      recent,
      passkey,
    };
  }

  createGrantTx() {
    const token = this.token();
    const pendingConsents: Array<{ status: 'active' | 'revoked' }> = [];

    const select = (fields?: Record<string, unknown>) => {
      const keys = Object.keys(fields ?? {});
      let lockMode: string | undefined;
      const builder = {
        from() {
          return builder;
        },
        innerJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        for(mode: string) {
          lockMode = mode;
          return builder;
        },
        then: (
          onFulfilled?: (rows: unknown[]) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          const run = async () => {
            if (keys.includes('clientActive')) {
              if (this.state.sessionStatus !== 'active' || this.state.accountStatus !== 'active') {
                return [];
              }
              return [
                {
                  id: SESSION_ID,
                  accountId: ACCOUNT_ID,
                  primaryEmail: 'user@example.test',
                  authTime: new Date('2026-01-01T00:00:00Z'),
                  ssoConnectionId: null,
                  ssoOrganizationId: null,
                  clientActive: this.state.clientStatus === 'active',
                },
              ];
            }
            if (keys.includes('status')) {
              // Without a requested row lock the row still reads as active, exposing the race.
              if (lockMode !== undefined) {
                await this.acquire('account', asLockMode(lockMode), token, true);
              }
              return [{ id: ACCOUNT_ID, status: this.state.accountStatus }];
            }
            return [];
          };
          return run().then(onFulfilled, onRejected);
        },
      };
      return builder;
    };

    const execute = async (query: SQL) => {
      const { sql: text } = dialect.sqlToQuery(query);
      if (text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      if (text.includes('AS fenced')) return { rows: [{ fenced: false }], rowCount: 1 };
      if (text.includes('existing_consent AS MATERIALIZED')) {
        return { rows: [await this.runCombined(text, token)], rowCount: 1 };
      }
      if (text.includes('WITH pass AS')) {
        this.lastWriteSql = text;
        // FK inserts acquire only FOR KEY SHARE, which does not conflict with the status UPDATE.
        if (text.includes('INSERT INTO "uts"."third_party_consents"')) {
          pendingConsents.push({ status: 'active' });
        }
        return { rows: [{ id: 'gate-pass-1' }], rowCount: 1 };
      }
      if (text.includes('WITH audit_event AS')) return { rows: [], rowCount: 0 };
      throw new Error(`unexpected statement in consent race stub: ${text}`);
    };

    const update = () => ({
      set: () => ({
        where: () => ({
          returning: async () => [],
        }),
      }),
    });

    return {
      tx: { select, execute, update } as unknown as UtsDb,
      commit: () => {
        for (const consent of pendingConsents) {
          this.state.consents.set(`granted-${this.token()}`, consent);
        }
        this.releaseLocks(token);
      },
    };
  }

  activeConsents() {
    return [...this.state.consents.entries()].filter(([, consent]) => consent.status === 'active');
  }
}

async function runRace(options: { target: Target; existingConsent: boolean }) {
  const stub = new FaultStub(SEED);
  if (options.existingConsent) {
    stub.state.consents.set('existing-consent', { status: 'active' });
  }
  const writer = await stub.startWriter(options.target, state => {
    if (options.target === 'session') state.sessionStatus = 'revoked';
    if (options.target === 'client') state.clientStatus = 'blocked';
    if (options.target === 'account') {
      state.accountStatus = 'blocked';
      // Account block runs revokeEverything, which revokes consent rows atomically.
      if (options.existingConsent) {
        state.consents.set('existing-consent', { status: 'revoked' });
      }
    }
  });
  const grant = stub.createGrantTx();
  stub.releaseConcurrent = writer.commit;
  const result = await grantConsent(grant.tx, input, null);
  grant.commit();
  return { result, stub };
}

describe('consent grant concurrent revocation races', () => {
  const scenarios: Array<{
    name: string;
    target: Target;
    existingConsent: boolean;
    outcome: 'no_session' | 'unknown_client';
  }> = [
    {
      name: 'rejects a new consent when the browser session signs out concurrently',
      target: 'session',
      existingConsent: false,
      outcome: 'no_session',
    },
    {
      name: 'does not reuse an existing consent when the browser session signs out concurrently',
      target: 'session',
      existingConsent: true,
      outcome: 'no_session',
    },
    {
      name: 'rejects a new consent when the third-party client is blocked concurrently',
      target: 'client',
      existingConsent: false,
      outcome: 'unknown_client',
    },
    {
      name: 'does not reuse an existing consent when the third-party client is blocked concurrently',
      target: 'client',
      existingConsent: true,
      outcome: 'unknown_client',
    },
    {
      name: 'rejects a new consent when the account is blocked concurrently',
      target: 'account',
      existingConsent: false,
      outcome: 'no_session',
    },
    {
      name: 'does not reuse an existing consent when the account is blocked concurrently',
      target: 'account',
      existingConsent: true,
      outcome: 'no_session',
    },
  ];

  for (const scenario of scenarios) {
    it(scenario.name, async () => {
      const { result, stub } = await runRace({
        target: scenario.target,
        existingConsent: scenario.existingConsent,
      });
      expect(result).toEqual({ outcome: scenario.outcome });
      // Session sign-out and client blocking leave unrelated consent rows active; the grant must
      // still refuse them and never reuse the active existing consent.
      const untouchedExistingConsent = scenario.existingConsent && scenario.target !== 'account';
      expect(stub.activeConsents()).toHaveLength(untouchedExistingConsent ? 1 : 0);
      if (untouchedExistingConsent) {
        expect(stub.activeConsents()[0]?.[0]).toBe('existing-consent');
      }
    });
  }

  it('excludes requires_review rows from existing_consent, enforces Tier B, and inserts append-only rows', async () => {
    // 1. Existing requires_review consent cannot bypass Tier B on a later request without recent sign-in.
    const gated = new FaultStub(900);
    gated.state.consents.set('existing-consent', { status: 'active' });
    gated.existingRequiresReview = true;
    gated.recentSignIn = false;
    const gatedTx = gated.createGrantTx();
    const refused = await grantConsent(
      gatedTx.tx,
      {
        sessionTokenHash: new Uint8Array(32).fill(1),
        clientId: CLIENT_ID,
        orgId: null,
        scopes: ['kilo-gateway:inference'],
        environment: 'development',
        requiresReview: false,
      },
      null
    );
    gatedTx.commit();
    expect(refused).toEqual({ outcome: 'gate_required' });
    expect(gated.lastCombinedSql).toContain('AND NOT requires_review');

    // 2. Approving a requiresReview request with an existing reusable consent enforces Tier B and
    // inserts a fresh append-only consent row without mutating the existing row.
    const stub = new FaultStub(910);
    stub.state.consents.set('existing-consent', { status: 'active' });
    const grant = stub.createGrantTx();
    const result = await grantConsent(
      grant.tx,
      {
        sessionTokenHash: new Uint8Array(32).fill(1),
        clientId: CLIENT_ID,
        orgId: null,
        scopes: ['kilo-gateway:inference'],
        environment: 'development',
        requiresReview: true,
      },
      null
    );
    grant.commit();

    expect(stub.lastCombinedSql).toContain('AND NOT requires_review');
    expect(stub.lastWriteSql).toContain('INSERT INTO "uts"."third_party_consents"');
    expect(result.outcome).toBe('granted');
    if (result.outcome === 'granted') {
      expect(result.consentId).not.toBe('existing-consent');
    }
    expect(stub.activeConsents()).toHaveLength(2);
  });
});
