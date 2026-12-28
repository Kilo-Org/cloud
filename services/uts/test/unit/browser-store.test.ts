import { describe, expect, it, vi } from 'vitest';
import type { MintInput } from '../../src/bff/store';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { mintBrowserToken, prepareBrowserToken } from '../../src/token/browser-store';
import { fakeDatabase as database, type Query } from '../fake-database-support';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const HANDLE_HASH = new Uint8Array(32).fill(1);
const AUTH_TIME = '2026-01-01T00:00:00.000Z';
const MINT_TIME = '2026-01-01T00:05:00.000Z';
const IDLE_DEADLINE = '2026-01-15T00:05:00.000Z';
const ABSOLUTE_DEADLINE = '2026-01-31T00:05:00.000Z';
const REFRESHED_DEADLINE = '2026-01-16T00:05:00.000Z';

const input: MintInput = {
  environment: 'development',
  handleHash: HANDLE_HASH,
  assertion: {
    jkt: new Uint8Array(32).fill(2),
    jti: 'jti-browser-store-test',
    expiresAt: new Date('2026-01-01T00:10:00.000Z'),
  },
  scope: 'uts:browser-session.read',
  stepUp: false,
  orgId: null,
};

function snapshot(needsTouch: boolean, subjectLocked = true) {
  return {
    id: SESSION_ID,
    account_id: ACCOUNT_ID,
    idle_expires_at: IDLE_DEADLINE,
    expires_at: ABSOLUTE_DEADLINE,
    revoked_at: null,
    revoke_reason: null,
    handle_issued_at: AUTH_TIME,
    handle_auth_time: AUTH_TIME,
    handle_amr: ['oauth'],
    sso_connection_id: null,
    sso_organization_id: null,
    handle_step_up_purpose: null,
    session_live: true,
    account_active: true,
    account_held: false,
    at: MINT_TIME,
    needs_touch: needsTouch,
    fresh_passkey: false,
    proof_accepted: true,
    subject_locked: subjectLocked,
  };
}

const isSnapshot = (query: Query) => query.text.includes('WITH state');
const isAdvisoryLock = (query: Query) => query.text.includes('pg_try_advisory_xact_lock_shared');
const isFence = (query: Query) =>
  query.text.includes('authority_holds') && query.text.includes('AS fenced');
const isBrowserSessionSelect = (query: Query) =>
  query.text.includes('from "uts"."browser_sessions"');
const isTouchClaim = (query: Query) =>
  isBrowserSessionSelect(query) &&
  query.text.toLowerCase().includes('for no key update skip locked');
const isBlockingNoKeyUpdate = (query: Query) =>
  isBrowserSessionSelect(query) &&
  query.text.toLowerCase().includes('for no key update') &&
  !query.text.toLowerCase().includes('skip locked');
const isUpdateLock = (query: Query) =>
  isBrowserSessionSelect(query) && query.text.toLowerCase().includes('for update');
const isShareLock = (query: Query) =>
  isBrowserSessionSelect(query) && query.text.toLowerCase().includes('for share');
const isTouchUpdate = (query: Query) =>
  query.text.toLowerCase().startsWith('update "uts"."browser_sessions"');
const isAudit = (query: Query) =>
  query.text.toLowerCase().includes('insert into "uts"."audit_events"');

function controlRows(query: Query): unknown[] | undefined {
  if (isAdvisoryLock(query)) return [{ locked: true }];
  if (isFence(query)) return [{ fenced: false }];
  return undefined;
}

function boundParam(query: Query, column: string): unknown {
  const match = query.text.match(new RegExp(`"${column}"\\s*=\\s*\\$(\\d+)`));
  if (!match) throw new Error(`Missing ${column} predicate in: ${query.text}`);
  return query.params[Number(match[1]) - 1];
}

function expectActiveHandlePredicates(query: Query) {
  expect(boundParam(query, 'id')).toBe(SESSION_ID);
  expect(boundParam(query, 'handle_hash')).toEqual(Buffer.from(HANDLE_HASH));
  expect(boundParam(query, 'status')).toBe('active');
}

function expectStalePredicate(query: Query) {
  const match = query.text.match(
    /"last_seen_at"\s*<\s*now\(\)\s*-\s*make_interval\(secs\s*=>\s*\$(\d+)\)/
  );
  if (!match) throw new Error(`Missing stale predicate in: ${query.text}`);
  expect(query.params[Number(match[1]) - 1]).toBe(300);
}

type LockMode = 'key share' | 'share' | 'no key update' | 'update';

/**
 * Models PostgreSQL row-level lock compatibility on `uts.browser_sessions`:
 * - KEY SHARE conflicts only with UPDATE (compatible with KEY SHARE, SHARE, NO KEY UPDATE).
 * - SHARE conflicts with NO KEY UPDATE and UPDATE (compatible with KEY SHARE and SHARE).
 * - NO KEY UPDATE conflicts with SHARE, NO KEY UPDATE, and UPDATE (compatible with KEY SHARE).
 * - UPDATE conflicts with all modes (including KEY SHARE).
 */
function sessionRow(initial: { stale?: boolean; deadline?: string } = {}) {
  const state = {
    active: true,
    stale: initial.stale ?? true,
    deadline: initial.deadline ?? IDLE_DEADLINE,
  };
  const keyShares = new Set<symbol>();
  const shares = new Set<symbol>();
  const waiters = new Set<() => void>();
  let writer: { token: symbol; mode: 'no key update' | 'update' } | null = null;
  let maxConcurrentShares = 0;

  const wake = () => {
    const pending = [...waiters];
    waiters.clear();
    for (const resolve of pending) resolve();
  };

  const conflicts = (mode: LockMode) => {
    if (mode === 'key share') return writer?.mode === 'update';
    if (mode === 'share') return writer !== null;
    if (mode === 'no key update') return writer !== null || shares.size > 0;
    return writer !== null || shares.size > 0 || keyShares.size > 0;
  };

  async function acquire(
    token: symbol,
    mode: LockMode,
    predicate: () => boolean,
    skipLocked = false
  ): Promise<boolean> {
    for (;;) {
      if (conflicts(mode)) {
        if (skipLocked) return false;
        await new Promise<void>(resolve => waiters.add(resolve));
        continue;
      }
      if (!predicate()) return false;
      if (mode === 'key share') {
        keyShares.add(token);
      } else if (mode === 'share') {
        shares.add(token);
        maxConcurrentShares = Math.max(maxConcurrentShares, shares.size);
      } else {
        writer = { token, mode };
      }
      return true;
    }
  }

  function release(token: symbol) {
    const hadKeyShare = keyShares.delete(token);
    const hadShare = shares.delete(token);
    const hadWriter = writer?.token === token;
    if (hadWriter) writer = null;
    if (hadKeyShare || hadShare || hadWriter) wake();
  }

  return {
    state,
    acquire,
    release,
    conflicts,
    get maxConcurrentShares() {
      return maxConcurrentShares;
    },
  };
}

describe('mintBrowserToken browser session touch concurrency', () => {
  it('claims a stale touch with FOR NO KEY UPDATE SKIP LOCKED', async () => {
    let claims = 0;
    let updates = 0;
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(true)];
      const control = controlRows(query);
      if (control !== undefined) return control;
      if (isTouchClaim(query)) {
        claims++;
        expectActiveHandlePredicates(query);
        expectStalePredicate(query);
        return [[SESSION_ID, false]];
      }
      if (isBlockingNoKeyUpdate(query)) throw new Error('unexpected blocking NO KEY UPDATE');
      if (isShareLock(query)) throw new Error('unexpected share lock');
      if (isUpdateLock(query)) throw new Error('unexpected FOR UPDATE lock');
      if (isTouchUpdate(query)) {
        updates++;
        expectActiveHandlePredicates(query);
        return [[REFRESHED_DEADLINE]];
      }
      if (isAudit(query)) return [];
      return undefined;
    });

    const result = await mintBrowserToken(db, input, null);

    expect(result).toMatchObject({ outcome: 'issued' });
    if (result.outcome !== 'issued') return;
    expect(result.sessionDeadline).toEqual(new Date(REFRESHED_DEADLINE));

    expect(claims).toBe(1);
    expect(updates).toBe(1);
    const [claim] = queries.filter(isTouchClaim);
    expect(claim!.text.toLowerCase()).toContain('for no key update skip locked');
    expect(queries.some(isBlockingNoKeyUpdate)).toBe(false);
    expect(queries.some(isUpdateLock)).toBe(false);
    expect(queries.some(isShareLock)).toBe(false);
  });

  it('skips UPDATE and reads refreshed deadline under FOR SHARE when another transaction won the touch', async () => {
    let claims = 0;
    let shares = 0;
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(true)];
      const control = controlRows(query);
      if (control !== undefined) return control;
      if (isTouchClaim(query)) {
        claims++;
        expectActiveHandlePredicates(query);
        expectStalePredicate(query);
        return [];
      }
      if (isBlockingNoKeyUpdate(query)) throw new Error('unexpected blocking NO KEY UPDATE');
      if (isShareLock(query)) {
        shares++;
        expectActiveHandlePredicates(query);
        return [[SESSION_ID, REFRESHED_DEADLINE, false]];
      }
      if (isUpdateLock(query)) throw new Error('unexpected FOR UPDATE lock');
      if (isTouchUpdate(query)) throw new Error('unexpected touch update');
      if (isAudit(query)) return [];
      return undefined;
    });

    const result = await mintBrowserToken(db, input, null);

    expect(result).toMatchObject({
      outcome: 'issued',
      sessionDeadline: new Date(REFRESHED_DEADLINE),
    });
    expect(claims).toBe(1);
    expect(shares).toBe(1);
    expect(queries.some(isBlockingNoKeyUpdate)).toBe(false);
    expect(queries.some(isUpdateLock)).toBe(false);
    expect(queries.some(isTouchUpdate)).toBe(false);
  });

  it('never blocks concurrent foreign-key FOR KEY SHARE locks while holding the touch lock', async () => {
    const row = sessionRow({ stale: true });
    const mintToken = Symbol('mint-winner');
    const fkToken = Symbol('fk-check');
    let fkBlockedDuringTouch: boolean | undefined;

    const { db, queries } = database(async query => {
      if (isSnapshot(query)) return [snapshot(true)];
      const control = controlRows(query);
      if (control !== undefined) return control;
      if (isTouchClaim(query)) {
        const claimed = await row.acquire(mintToken, 'no key update', () => row.state.stale, true);
        return claimed ? [[SESSION_ID, false]] : [];
      }
      if (isUpdateLock(query)) {
        const locked = await row.acquire(mintToken, 'update', () => true);
        return locked ? [[row.state.stale, row.state.deadline]] : [];
      }
      if (isTouchUpdate(query)) {
        fkBlockedDuringTouch = row.conflicts('key share');
        const fkAcquired = await row.acquire(fkToken, 'key share', () => true, true);
        expect(fkAcquired).toBe(true);
        row.release(fkToken);
        row.state.stale = false;
        row.state.deadline = REFRESHED_DEADLINE;
        return [[REFRESHED_DEADLINE]];
      }
      if (isAudit(query)) return [];
      return undefined;
    });

    const result = await mintBrowserToken(db, input, null).finally(() => row.release(mintToken));

    expect(result).toMatchObject({
      outcome: 'issued',
      sessionDeadline: new Date(REFRESHED_DEADLINE),
    });
    expect(fkBlockedDuringTouch).toBe(false);
    expect(queries.some(isUpdateLock)).toBe(false);
  });

  it.each(['revoked', 'rotated'] as const)(
    'refuses a %s session under FOR SHARE without updating or auditing',
    async reason => {
      const state =
        reason === 'revoked'
          ? { status: 'revoked', handleHash: HANDLE_HASH }
          : { status: 'active', handleHash: new Uint8Array(32).fill(9) };
      let claims = 0;
      let shares = 0;
      const { db, queries } = database(query => {
        if (isSnapshot(query)) return [snapshot(true)];
        const control = controlRows(query);
        if (control !== undefined) return control;
        if (isTouchClaim(query)) {
          claims++;
          expectActiveHandlePredicates(query);
          expectStalePredicate(query);
          const boundHandle = boundParam(query, 'handle_hash') as Buffer;
          const matches =
            state.status === 'active' && boundHandle.equals(Buffer.from(state.handleHash));
          return matches ? [[SESSION_ID, false]] : [];
        }
        if (isBlockingNoKeyUpdate(query)) throw new Error('unexpected blocking NO KEY UPDATE');
        if (isShareLock(query)) {
          shares++;
          expectActiveHandlePredicates(query);
          return [];
        }
        if (isUpdateLock(query)) throw new Error('unexpected FOR UPDATE lock');
        if (isTouchUpdate(query)) throw new Error('unexpected touch update');
        if (isAudit(query)) throw new Error('unexpected audit');
        return undefined;
      });

      await expect(mintBrowserToken(db, input, null)).resolves.toEqual({
        outcome: 'invalid_session',
      });
      expect(claims).toBe(1);
      expect(shares).toBe(1);
      expect(queries.some(isUpdateLock)).toBe(false);
    }
  );

  it('takes only FOR SHARE and performs no touch query when the session is fresh', async () => {
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(false)];
      const control = controlRows(query);
      if (control !== undefined) return control;
      if (isTouchClaim(query) || isBlockingNoKeyUpdate(query)) {
        throw new Error('unexpected touch claim');
      }
      if (isShareLock(query)) {
        expectActiveHandlePredicates(query);
        return [[SESSION_ID, REFRESHED_DEADLINE, false]];
      }
      if (isUpdateLock(query)) throw new Error('unexpected FOR UPDATE lock');
      if (isTouchUpdate(query)) throw new Error('unexpected touch update');
      if (isAudit(query)) return [];
      return undefined;
    });

    const result = await mintBrowserToken(db, input, null);

    expect(result).toMatchObject({ outcome: 'issued' });
    if (result.outcome !== 'issued') return;
    expect(result.sessionDeadline).toEqual(new Date(REFRESHED_DEADLINE));
    expect(queries.some(isTouchClaim)).toBe(false);
    expect(queries.some(isBlockingNoKeyUpdate)).toBe(false);
    expect(queries.some(isUpdateLock)).toBe(false);
    expect(queries.some(isTouchUpdate)).toBe(false);
    expect(queries.filter(isShareLock)).toHaveLength(1);
  });

  it('lets all N-1 concurrent followers complete in parallel under FOR SHARE', async () => {
    const callers = 6;
    const expectedFollowers = callers - 1;
    const row = sessionRow({ stale: true });
    let touchUpdates = 0;
    let claimWinners = 0;
    let blockingNoKeyUpdates = 0;
    let updateLocks = 0;
    let releaseShareBarrier!: () => void;
    const shareBarrier = new Promise<void>(resolve => {
      releaseShareBarrier = resolve;
    });

    const runs = Array.from({ length: callers }, () => {
      const token = Symbol('caller');
      const { db } = database(async query => {
        if (isSnapshot(query)) return [snapshot(true)];
        const control = controlRows(query);
        if (control !== undefined) return control;
        if (isTouchClaim(query)) {
          expectActiveHandlePredicates(query);
          expectStalePredicate(query);
          const claimed = await row.acquire(token, 'no key update', () => row.state.stale, true);
          if (claimed) claimWinners++;
          return claimed ? [[SESSION_ID, false]] : [];
        }
        if (isBlockingNoKeyUpdate(query)) {
          blockingNoKeyUpdates++;
          throw new Error('unexpected blocking NO KEY UPDATE');
        }
        if (isUpdateLock(query)) {
          updateLocks++;
          expectActiveHandlePredicates(query);
          const locked = await row.acquire(token, 'update', () => true);
          return locked ? [[row.state.stale, row.state.deadline]] : [];
        }
        if (isShareLock(query)) {
          expectActiveHandlePredicates(query);
          const shared = await row.acquire(token, 'share', () => true);
          expect(shared).toBe(true);
          if (row.maxConcurrentShares === expectedFollowers) releaseShareBarrier();
          await shareBarrier;
          return [[SESSION_ID, row.state.deadline, false]];
        }
        if (isTouchUpdate(query)) {
          touchUpdates++;
          expectActiveHandlePredicates(query);
          row.state.stale = false;
          row.state.deadline = REFRESHED_DEADLINE;
          return [[REFRESHED_DEADLINE]];
        }
        if (isAudit(query)) return [];
        return undefined;
      });
      return mintBrowserToken(db, input, null).finally(() => row.release(token));
    });

    const results = await Promise.all(runs);

    expect(results.every(result => result.outcome === 'issued')).toBe(true);
    for (const result of results) {
      if (result.outcome !== 'issued') continue;
      expect(result.sessionDeadline).toEqual(new Date(REFRESHED_DEADLINE));
    }
    expect(claimWinners).toBe(1);
    expect(blockingNoKeyUpdates).toBe(0);
    expect(touchUpdates).toBe(1);
    expect(updateLocks).toBe(0);
    expect(row.maxConcurrentShares).toBe(expectedFollowers);
  });

  it('combines the subject lock and projected fence into existing mint statements', async () => {
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(false)];
      if (isAdvisoryLock(query)) throw new Error('unexpected standalone advisory lock');
      if (isFence(query)) throw new Error('unexpected standalone fence');
      if (isShareLock(query)) {
        expectActiveHandlePredicates(query);
        return [[SESSION_ID, REFRESHED_DEADLINE, false]];
      }
      if (isAudit(query)) return [];
      return undefined;
    });

    const result = await mintBrowserToken(db, input, null);

    expect(result).toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(3);
    const snapshotQuery = queries.find(isSnapshot)!;
    const shareQuery = queries.find(isShareLock)!;
    expect(snapshotQuery.text).toContain('pg_try_advisory_xact_lock_shared');
    expect(snapshotQuery.text).toContain('subject_lock');
    expect(shareQuery.text).toContain('authority_holds');
    expect(queries.indexOf(snapshotQuery)).toBeLessThan(queries.indexOf(shareQuery));
    expect(queries.some(query => isAdvisoryLock(query) && !isSnapshot(query))).toBe(false);
    expect(queries.some(isFence)).toBe(false);
  });

  it('projects the authority fence into the stale touch claim statement', async () => {
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(true)];
      if (isAdvisoryLock(query)) throw new Error('unexpected standalone advisory lock');
      if (isFence(query)) throw new Error('unexpected standalone fence');
      if (isTouchClaim(query)) {
        expectActiveHandlePredicates(query);
        expectStalePredicate(query);
        return [[SESSION_ID, false]];
      }
      if (isTouchUpdate(query)) return [[REFRESHED_DEADLINE]];
      if (isAudit(query)) return [];
      return undefined;
    });

    const result = await mintBrowserToken(db, input, null);

    expect(result).toMatchObject({ outcome: 'issued' });
    expect(queries).toHaveLength(4);
    expect(queries.find(isTouchClaim)!.text).toContain('authority_holds');
    expect(queries.some(isFence)).toBe(false);
  });

  it('refuses a fenced touch claim before updating the session or writing audit', async () => {
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(true)];
      if (isTouchClaim(query)) return [[SESSION_ID, true]];
      if (isTouchUpdate(query)) throw new Error('unexpected touch update after fence');
      if (isAudit(query)) throw new Error('unexpected audit after fence');
      return undefined;
    });

    await expect(mintBrowserToken(db, input, null)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.some(isTouchUpdate)).toBe(false);
    expect(queries.some(isAudit)).toBe(false);
  });

  it('refuses an org-bound fenced share lock with the projected authority version', async () => {
    const orgId = '33333333-3333-4333-8333-333333333333';
    const authority: OrgAuthorityAnswer = {
      kind: 'member',
      organization: {
        id: orgId,
        name: 'Example',
        role: 'member',
        ssoEnforcement: 'off',
      },
      sso: { kind: 'not_checked' },
      authorityVersion: 7,
    };
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(false)];
      if (isShareLock(query)) {
        expect(query.text).toContain('subject_operations');
        return [[SESSION_ID, REFRESHED_DEADLINE, true]];
      }
      if (isTouchUpdate(query)) throw new Error('unexpected touch update after fence');
      if (isAudit(query)) throw new Error('unexpected audit after fence');
      return undefined;
    });

    await expect(mintBrowserToken(db, { ...input, orgId }, authority)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries.some(isShareLock)).toBe(true);
    expect(queries.some(isTouchUpdate)).toBe(false);
    expect(queries.some(isAudit)).toBe(false);
  });

  it('refuses before locking the session when the shared subject lock is contended', async () => {
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(false, false)];
      throw new Error(`unexpected query after contended subject lock: ${query.text}`);
    });

    await expect(mintBrowserToken(db, input, null)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(queries).toHaveLength(1);
  });
});

describe('browser session ended between the snapshot and the subject lock', () => {
  it.each([
    ['a stale session it would touch', true],
    ['a fresh session', false],
  ] as const)('refuses to mint from %s', async (_label, needsTouch) => {
    const { db, queries } = database(query => {
      if (isSnapshot(query)) return [snapshot(needsTouch)];
      if (isTouchClaim(query)) return [[SESSION_ID, false, true]];
      if (isShareLock(query)) return [[SESSION_ID, IDLE_DEADLINE, false, true]];
      return undefined;
    });

    await expect(mintBrowserToken(db, input, null)).resolves.toEqual({
      outcome: 'invalid_session',
    });
    const lock = queries.find(needsTouch ? isTouchClaim : isShareLock);
    expect(lock?.text).toContain('uts.revocations');
    expect(lock?.text).toContain('subject_cutoff.revoked_before');
    expect(queries.some(isTouchUpdate)).toBe(false);
    expect(queries.some(isAudit)).toBe(false);
  });

  it('refuses the preflight before any signer call, and keeps a hold retryable', async () => {
    const preflight = (row: { fenced: boolean; ended: boolean }) =>
      prepareBrowserToken(
        database(query => {
          if (isSnapshot(query)) return [snapshot(false)];
          if (isFence(query)) return [row];
          return undefined;
        }).db,
        input,
        null
      );
    await expect(preflight({ fenced: false, ended: true })).resolves.toEqual({
      outcome: 'invalid_session',
    });
    await expect(preflight({ fenced: true, ended: true })).rejects.toMatchObject({
      failure: 'retryable',
    });
  });
});

describe('mintBrowserToken staff step-up purpose binding', () => {
  async function mintWithPurpose(scope: string, purpose: string | null) {
    const { db } = database(query => {
      if (isSnapshot(query)) {
        return [
          {
            ...snapshot(false),
            fresh_passkey: true,
            handle_amr: ['oauth', 'passkey'],
            handle_step_up_purpose: purpose,
          },
        ];
      }
      const control = controlRows(query);
      if (control !== undefined) return control;
      if (isShareLock(query)) return [[SESSION_ID, REFRESHED_DEADLINE, false]];
      if (isAudit(query)) return [];
      return undefined;
    });
    const revokeKid =
      scope === 'uts:keys.revoke-kid' ? `uts-token-07-${'A'.repeat(43)}` : undefined;
    return mintBrowserToken(
      db,
      { ...input, scope, stepUp: true, ...(revokeKid === undefined ? {} : { revokeKid }) },
      null
    );
  }

  it('mints a step-up-gated staff scope only for its exact scope-bound purpose', async () => {
    await expect(
      mintWithPurpose('sts:secret-crud', 'staff:sts:secret-crud.manage')
    ).resolves.toMatchObject({ outcome: 'issued' });
    await expect(
      mintWithPurpose('uts:keys.revoke-kid', 'staff:uts:keys.revoke-kid')
    ).resolves.toMatchObject({ outcome: 'issued' });
    await expect(
      mintWithPurpose('internal-read-proxy:staff.manage', 'staff:internal-read-proxy:staff.manage')
    ).resolves.toMatchObject({ outcome: 'issued' });
  });

  it("refuses a legacy unbound staff proof, a generic proof, and another scope's proof", async () => {
    for (const purpose of ['staff', null, 'staff:internal-read-proxy:staff.manage'] as const) {
      await expect(mintWithPurpose('sts:secret-crud', purpose)).resolves.toEqual({
        outcome: 'step_up_required',
      });
    }
    // A proof for the secret-CRUD scope cannot mint the emergency key-revocation scope.
    await expect(
      mintWithPurpose('uts:keys.revoke-kid', 'staff:sts:secret-crud.manage')
    ).resolves.toEqual({ outcome: 'step_up_required' });
    for (const purpose of [
      'staff',
      null,
      'staff:sts:secret-crud.manage',
      'staff:uts:keys.revoke-kid',
    ] as const) {
      await expect(mintWithPurpose('internal-read-proxy:staff.manage', purpose)).resolves.toEqual({
        outcome: 'step_up_required',
      });
    }
  });

  it('fails closed for an unmapped step-up scope with a fresh passkey and null handle purpose', async () => {
    const { db, queries } = database(query => {
      if (isSnapshot(query)) {
        return [
          {
            ...snapshot(true),
            fresh_passkey: true,
            handle_amr: ['oauth', 'passkey'],
            handle_step_up_purpose: null,
          },
        ];
      }
      const control = controlRows(query);
      if (control !== undefined) return control;
      if (isTouchClaim(query)) return [[SESSION_ID, false]];
      if (isShareLock(query)) return [[SESSION_ID, REFRESHED_DEADLINE, false]];
      if (isAudit(query)) return [];
      return undefined;
    });

    await expect(
      mintBrowserToken(db, { ...input, scope: 'uts:browser-session.read', stepUp: true }, null)
    ).resolves.toEqual({ outcome: 'step_up_required' });
    expect(queries.some(isTouchClaim)).toBe(true);
    expect(queries.some(isAudit)).toBe(false);
    expect(queries.some(isTouchUpdate)).toBe(false);
  });

  it('honors personal-domain SSO mode on personal browser token mint and preflight (observe allows with telemetry, enforce blocks)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const domainSso = {
      kind: 'ok' as const,
      appOrganizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      orgName: 'Acme',
      workosOrganizationId: 'org_workos_1',
      workosConnectionIds: ['conn_workos_1'],
      workosConnectionId: 'conn_workos_1',
      verifiedDomains: ['acme.example'],
      enforcement: 'required' as const,
    };
    const makeDb = () =>
      database(query => {
        if (isSnapshot(query)) return [snapshot(false)];
        const control = controlRows(query);
        if (control !== undefined) return control;
        if (isShareLock(query)) return [[SESSION_ID, IDLE_DEADLINE, false]];
        if (isAudit(query)) return [];
        return undefined;
      });
    try {
      const observedMint = await mintBrowserToken(makeDb().db, input, null, null, {
        mode: 'observe',
        sessionSso: null,
        domainSso,
      });
      expect(observedMint.outcome).toBe('issued');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'browser_token',
        mode: 'observe',
        hasProof: false,
      });

      warn.mockClear();
      const enforcedDb = makeDb();
      const enforcedMint = await mintBrowserToken(enforcedDb.db, input, null, null, {
        mode: 'enforce',
        sessionSso: null,
        domainSso,
      });
      expect(enforcedMint).toEqual({ outcome: 'invalid_session' });
      expect(enforcedDb.queries.some(isAudit)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'browser_token',
        mode: 'enforce',
        hasProof: false,
      });

      warn.mockClear();
      const enforcedPreflight = await prepareBrowserToken(makeDb().db, input, null, null, {
        mode: 'enforce',
        sessionSso: null,
        domainSso,
      });
      expect(enforcedPreflight).toEqual({ outcome: 'invalid_session' });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
