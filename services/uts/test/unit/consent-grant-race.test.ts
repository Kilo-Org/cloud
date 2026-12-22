import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { grantConsent } from '../../src/third-party/consent-store';

/**
 * Deterministic, isolated concurrency stub for the consent-grant TOCTOU races.
 *
 * It models PostgreSQL READ COMMITTED row locking locally (no network or database): an
 * uncommitted UPDATE holds an exclusive row lock and stays invisible to grantConsent until the
 * barrier releases it. On sign-out/client block, a statement that takes FOR SHARE waits for the
 * writer and then re-evaluates the live predicate (EvalPlanQual); a statement without the lock
 * reads the stale row and proceeds. On account block, lockAccount waits on the row and the
 * re-check decides whether grantConsent may continue.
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

type LockMode = 'share' | 'exclusive';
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
      if (mode === 'exclusive' || holderMode === 'exclusive') return false;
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
    await this.acquire(target, 'exclusive', token);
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
    const recent = sessionActive ? true : null;
    const passkey = recent === true ? false : null;

    // A statement without FOR SHARE computes from the stale state, then the concurrent writer
    // commits before the following insert statement runs.
    const release = this.releaseConcurrent;
    this.releaseConcurrent = undefined;
    release?.();

    return {
      session_active: sessionActive,
      client_active: clientActive,
      existing_consent_id: existingConsentId,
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
            if (lockMode !== undefined) {
              await this.acquire('account', 'exclusive', token, true);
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
        // FK inserts acquire only FOR KEY SHARE, which does not conflict with the status UPDATE.
        pendingConsents.push({ status: 'active' });
        return { rows: [{ id: 'gate-pass-1' }], rowCount: 1 };
      }
      if (text.includes('WITH audit_event AS')) return { rows: [], rowCount: 0 };
      throw new Error(`unexpected statement in consent race stub: ${text}`);
    };

    return {
      tx: { select, execute } as unknown as UtsDb,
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
    if (options.target === 'account') state.accountStatus = 'blocked';
    if (options.existingConsent) {
      state.consents.set('existing-consent', { status: 'revoked' });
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
      expect(stub.activeConsents()).toHaveLength(0);
    });
  }
});
