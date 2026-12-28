import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  web_browser_authorities,
  web_browser_continuations,
} from '@kilocode/db/schema';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  browserReservationIsLive,
  consumeBrowserContinuation,
  createBrowserBindingWithContinuation,
  pendingBrowserEnd,
  readBrowserAuthority,
  readBrowserContinuation,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from './web-browser-authority';

const createdBindings: string[] = [];
const createdUsers: string[] = [];

afterEach(async () => {
  if (createdBindings.length > 0) {
    const hashes = createdBindings.splice(0, createdBindings.length);
    await db
      .delete(web_browser_continuations)
      .where(inArray(web_browser_continuations.binding_hash, hashes));
    await db
      .delete(web_browser_authorities)
      .where(inArray(web_browser_authorities.binding_hash, hashes));
  }
  if (createdUsers.length > 0) {
    const userIds = createdUsers.splice(0, createdUsers.length);
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  }
});

async function seedUser(
  overrides: Partial<typeof kilocode_users.$inferInsert> = {}
): Promise<typeof kilocode_users.$inferSelect> {
  const user = await insertTestUser({ id: `oauth-${randomUUID()}`, ...overrides });
  createdUsers.push(user.id);
  return user;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function bindingHashFromCookie(cookie: string): string {
  const match = /^kilo-web-binding-([0-9a-f]{64})=/.exec(cookie);
  if (!match) throw new Error(`Unexpected binding cookie: ${cookie}`);
  return match[1];
}

async function seedLiveAuthority(
  overrides: Partial<typeof web_browser_authorities.$inferInsert> = {}
): Promise<BrowserAuthority> {
  const bindingHash = hash(`cte-binding-${randomUUID()}`);
  createdBindings.push(bindingHash);
  const future = new Date(Date.now() + 300_000).toISOString();
  const [inserted] = await db
    .insert(web_browser_authorities)
    .values({
      binding_hash: bindingHash,
      generation: randomUUID(),
      state: 'live',
      family: 'uts',
      credential_hash: hash(`cred-${randomUUID()}`),
      user_id: `cte-user-${randomUUID()}`,
      expires_at: future,
      binding_expires_at: future,
      ...overrides,
    })
    .returning();
  return inserted;
}

describe('single-statement browser authority CTEs against PostgreSQL', () => {
  test('createBrowserBindingWithContinuation atomically creates the binding and uts_start continuation', async () => {
    const state = `state-${randomUUID()}`;
    const { cookie } = await createBrowserBindingWithContinuation(false, state, 600);
    const bindingHash = bindingHashFromCookie(cookie);
    createdBindings.push(bindingHash);

    const authRead = await readBrowserAuthority(cookie.split(';')[0], false);
    expect(authRead.kind).toBe('initial');
    if (authRead.kind !== 'initial') return;

    const stored = await readBrowserContinuation(state, 'uts_start');
    expect(stored).toMatchObject({
      proof_hash: hash(state),
      binding_hash: bindingHash,
      generation: authRead.authority.generation,
      kind: 'uts_start',
      user_id: null,
    });
  });

  test('storeBrowserContinuation uts_start CTE locks live authority and refuses stale generation', async () => {
    const authority = await seedLiveAuthority({
      state: 'initial',
      family: null,
      credential_hash: null,
      user_id: null,
    });
    const state = `store-${randomUUID()}`;

    await expect(
      storeBrowserContinuation(state, authority, { kind: 'uts_start' }, 600)
    ).resolves.toBe(true);
    expect(await readBrowserContinuation(state, 'uts_start')).toMatchObject({
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      kind: 'uts_start',
    });

    await expect(
      storeBrowserContinuation(
        `stale-${randomUUID()}`,
        { binding_hash: authority.binding_hash, generation: randomUUID() },
        { kind: 'uts_start' },
        600
      )
    ).rejects.toThrow('Browser continuation authority is no longer current');

    // Expired uts_start rows do not count toward the per-generation live cap (8).
    await db.insert(web_browser_continuations).values({
      proof_hash: hash(`expired-${randomUUID()}`),
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      kind: 'uts_start',
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    for (let i = 0; i < 7; i++) {
      await expect(
        storeBrowserContinuation(`cap-${i}-${randomUUID()}`, authority, { kind: 'uts_start' }, 600)
      ).resolves.toBe(true);
    }
    const excess = `excess-${randomUUID()}`;
    await expect(
      storeBrowserContinuation(excess, authority, { kind: 'uts_start' }, 600)
    ).resolves.toBe(false);
    expect(await readBrowserContinuation(excess, 'uts_start')).toBeUndefined();
  });

  test('consumeBrowserContinuation sign_out_facts claims idle reservation, rejects live reservation without deleting, protects rotated end_all, and serializes concurrent double consume', async () => {
    // 1. Claimable idle reservation (`end_all`) + concurrent double consume wins exactly once.
    const idleAuth = await seedLiveAuthority();
    const receiptA = `receipt-${randomUUID()}`;
    await db.insert(web_browser_continuations).values({
      proof_hash: hash(receiptA),
      binding_hash: idleAuth.binding_hash,
      generation: idleAuth.generation,
      kind: 'sign_out',
      user_id: idleAuth.user_id,
      facts: 'end_all',
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });

    const [first, second] = await Promise.all([
      consumeBrowserContinuation(
        receiptA,
        idleAuth,
        'sign_out',
        'sign_out_facts',
        receiptA,
        undefined,
        true
      ),
      consumeBrowserContinuation(
        receiptA,
        idleAuth,
        'sign_out',
        'sign_out_facts',
        receiptA,
        undefined,
        true
      ),
    ]);
    const winners = [first, second].filter(row => row !== undefined);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.facts).toBe('end_all');
    expect(await readBrowserContinuation(receiptA, 'sign_out')).toBeUndefined();

    const [reserved] = await db
      .select()
      .from(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, idleAuth.binding_hash));
    expect(reserved?.reservation_hash).toBe(hash(receiptA));
    expect(reserved?.reservation_action).toBe('end_all');

    // 2. Non-claimable live reservation: fails claim and leaves the continuation row intact.
    const busyAuth = await seedLiveAuthority({
      reservation_hash: hash('other-op'),
      reservation_action: 'issue',
      reservation_expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    const receiptB = `receipt-${randomUUID()}`;
    await db.insert(web_browser_continuations).values({
      proof_hash: hash(receiptB),
      binding_hash: busyAuth.binding_hash,
      generation: busyAuth.generation,
      kind: 'sign_out',
      user_id: busyAuth.user_id,
      facts: 'end',
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
    expect(
      await consumeBrowserContinuation(
        receiptB,
        busyAuth,
        'sign_out',
        'sign_out_facts',
        receiptB,
        undefined,
        true
      )
    ).toBeUndefined();
    expect(await readBrowserContinuation(receiptB, 'sign_out')).toBeDefined();

    // 3. Abandoned rotated `end_all` refuses plain `end` when `protectRotatedEndAll` is true,
    //    leaving the continuation untouched, while allowing another `end_all` to take over.
    const rotatedAuth = await seedLiveAuthority({
      reservation_hash: hash('prior-end-all'),
      reservation_action: 'end_all',
      reservation_rotated: true,
      reservation_expires_at: new Date(Date.now() - 10_000).toISOString(),
    });
    const plainEnd = `receipt-${randomUUID()}`;
    const takeoverEndAll = `receipt-${randomUUID()}`;
    await db.insert(web_browser_continuations).values([
      {
        proof_hash: hash(plainEnd),
        binding_hash: rotatedAuth.binding_hash,
        generation: rotatedAuth.generation,
        kind: 'sign_out',
        user_id: rotatedAuth.user_id,
        facts: 'end',
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      },
      {
        proof_hash: hash(takeoverEndAll),
        binding_hash: rotatedAuth.binding_hash,
        generation: rotatedAuth.generation,
        kind: 'sign_out',
        user_id: rotatedAuth.user_id,
        facts: 'end_all',
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      },
    ]);
    expect(
      await consumeBrowserContinuation(
        plainEnd,
        rotatedAuth,
        'sign_out',
        'sign_out_facts',
        plainEnd,
        undefined,
        true
      )
    ).toBeUndefined();
    expect(await readBrowserContinuation(plainEnd, 'sign_out')).toBeDefined();

    const claimedTakeover = await consumeBrowserContinuation(
      takeoverEndAll,
      rotatedAuth,
      'sign_out',
      'sign_out_facts',
      takeoverEndAll,
      undefined,
      true
    );
    expect(claimedTakeover?.facts).toBe('end_all');
    const [afterTakeover] = await db
      .select()
      .from(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, rotatedAuth.binding_hash));
    expect(afterTakeover?.reservation_hash).toBe(hash(takeoverEndAll));
    expect(afterTakeover?.reservation_rotated).toBe(true);
  });

  test('storeBrowserContinuation sign_out locks then writes in two parameterized statements, enforces the live cap, and ignores expired or other kinds', async () => {
    const user = await seedUser();
    const authority = await seedLiveAuthority({ user_id: user.id });
    const receipt = `sign-out-${randomUUID()}`;
    const query = jest.spyOn(Client.prototype, 'query');
    const before = query.mock.calls.length;
    let statements: string[];
    try {
      await expect(
        storeBrowserContinuation(receipt, authority, {
          kind: 'sign_out',
          user_id: user.id,
          facts: 'end',
        })
      ).resolves.toBe(true);
      statements = query.mock.calls
        .slice(before)
        .map(call => {
          const config: unknown = call[0];
          if (typeof config === 'string') return config;
          if (config && typeof config === 'object' && 'text' in config) {
            const text = (config as { text?: unknown }).text;
            return typeof text === 'string' ? text : '';
          }
          return '';
        })
        .filter(text => !/^\s*(?:begin|commit|rollback)\b/i.test(text));
    } finally {
      query.mockRestore();
    }
    expect(statements).toHaveLength(2);
    const stored = await readBrowserContinuation(receipt, 'sign_out');
    expect(stored).toMatchObject({
      proof_hash: hash(receipt),
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      kind: 'sign_out',
      user_id: user.id,
      captcha_guid: null,
      facts: 'end',
    });

    const capUser = await seedUser();
    const capAuthority = await seedLiveAuthority({ user_id: capUser.id });
    const future = new Date(Date.now() + 120_000).toISOString();
    const past = new Date(Date.now() - 10_000).toISOString();
    await db.insert(web_browser_continuations).values([
      ...Array.from({ length: 3 }, (_, index) => ({
        proof_hash: hash(`live-${index}-${randomUUID()}`),
        binding_hash: capAuthority.binding_hash,
        generation: capAuthority.generation,
        kind: 'sign_out' as const,
        user_id: capUser.id,
        facts: 'end',
        expires_at: future,
      })),
      {
        proof_hash: hash(`expired-${randomUUID()}`),
        binding_hash: capAuthority.binding_hash,
        generation: capAuthority.generation,
        kind: 'sign_out' as const,
        user_id: capUser.id,
        facts: 'end',
        expires_at: past,
      },
      {
        proof_hash: hash(`other-kind-${randomUUID()}`),
        binding_hash: capAuthority.binding_hash,
        generation: capAuthority.generation,
        kind: 'oauth_start' as const,
        user_id: capUser.id,
        expires_at: future,
      },
    ]);

    const underCap = `under-cap-${randomUUID()}`;
    await expect(
      storeBrowserContinuation(underCap, capAuthority, {
        kind: 'sign_out',
        user_id: capUser.id,
        facts: 'end',
      })
    ).resolves.toBe(true);
    const capped = `capped-${randomUUID()}`;
    await expect(
      storeBrowserContinuation(capped, capAuthority, {
        kind: 'sign_out',
        user_id: capUser.id,
        facts: 'end',
      })
    ).resolves.toBe(false);
    expect(await readBrowserContinuation(capped, 'sign_out')).toBeUndefined();
  });

  test('storeBrowserContinuation sign_out CTE serializes concurrent preparations at the live cap', async () => {
    const user = await seedUser();
    const authority = await seedLiveAuthority({ user_id: user.id });
    const future = new Date(Date.now() + 120_000).toISOString();
    await db.insert(web_browser_continuations).values(
      Array.from({ length: 3 }, (_, index) => ({
        proof_hash: hash(`race-seed-${index}-${randomUUID()}`),
        binding_hash: authority.binding_hash,
        generation: authority.generation,
        kind: 'sign_out' as const,
        user_id: user.id,
        facts: 'end',
        expires_at: future,
      }))
    );

    // Hold the authority row lock so both concurrent preparations queue after taking their
    // statement snapshots; the second must still observe the first's committed receipt.
    const released = Promise.withResolvers<void>();
    const blockerPid = Promise.withResolvers<number>();
    const blocker = db.transaction(async tx => {
      const { rows } = await tx.execute<{ pid: number }>(sql`
        SELECT pg_backend_pid() AS pid
        FROM web_browser_authorities
        WHERE binding_hash = ${authority.binding_hash}
        FOR NO KEY UPDATE
      `);
      if (!rows[0]) throw new Error('authority row missing for lock blocker');
      blockerPid.resolve(rows[0].pid);
      await released.promise;
    });
    const blockerFinished = blocker.then(() => {
      throw new Error('blocker finished before concurrent preparations queued');
    });
    void blockerFinished.catch(() => undefined);

    const proofs = [`race-a-${randomUUID()}`, `race-b-${randomUUID()}`];
    let pending: Promise<boolean[]> | undefined;
    try {
      const pid = await Promise.race([blockerPid.promise, blockerFinished]);
      pending = Promise.all(
        proofs.map(proof =>
          storeBrowserContinuation(proof, authority, {
            kind: 'sign_out',
            user_id: user.id,
            facts: 'end',
          })
        )
      );
      const queued = (async () => {
        const deadline = performance.now() + 5_000;
        while (performance.now() < deadline) {
          const { rows } = await db.execute<{ waiting: number }>(sql`
            WITH RECURSIVE blocked AS (
              SELECT pid FROM pg_stat_activity
              WHERE datname = current_database() AND ${pid} = ANY(pg_blocking_pids(pid))
              UNION
              SELECT a.pid FROM pg_stat_activity a
              JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
            )
            SELECT count(*)::int AS waiting FROM blocked
          `);
          if ((rows[0]?.waiting ?? 0) >= 2) return;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        throw new Error('concurrent preparations never queued behind the authority lock');
      })();
      await Promise.race([queued, blockerFinished]);
      released.resolve();
      await blocker;
      const outcomes = await pending;
      expect(outcomes.filter(Boolean)).toHaveLength(1);
    } finally {
      released.resolve();
      await blocker.catch(() => undefined);
      await pending?.catch(() => undefined);
    }

    const stored = await db
      .select({ proof_hash: web_browser_continuations.proof_hash })
      .from(web_browser_continuations)
      .where(
        and(
          eq(web_browser_continuations.binding_hash, authority.binding_hash),
          eq(web_browser_continuations.generation, authority.generation),
          eq(web_browser_continuations.kind, 'sign_out')
        )
      );
    expect(stored).toHaveLength(4);
    expect(stored.filter(row => proofs.some(proof => hash(proof) === row.proof_hash))).toHaveLength(
      1
    );
  });

  test('storeBrowserContinuation sign_out CTE refuses stale or expired authority and missing, gone, or deleting users', async () => {
    const user = await seedUser();
    const authority = await seedLiveAuthority({ user_id: user.id });
    const init = { kind: 'sign_out' as const, user_id: user.id, facts: 'end' };

    await expect(
      storeBrowserContinuation(
        `stale-${randomUUID()}`,
        { binding_hash: authority.binding_hash, generation: randomUUID() },
        init
      )
    ).rejects.toThrow('Browser continuation authority is no longer current');

    const expiredAuth = await seedLiveAuthority({
      user_id: user.id,
      binding_expires_at: new Date(Date.now() - 10_000).toISOString(),
    });
    await expect(
      storeBrowserContinuation(`expired-${randomUUID()}`, expiredAuth, init)
    ).rejects.toThrow('Browser continuation authority is no longer current');

    await expect(
      storeBrowserContinuation(`missing-user-${randomUUID()}`, authority, {
        kind: 'sign_out',
        user_id: `missing-${randomUUID()}`,
        facts: 'end',
      })
    ).rejects.toThrow('Browser continuation authority is no longer current');

    const goneUser = await seedUser({
      blocked_reason: 'soft-deleted at 2026-01-01T00:00:00.000Z',
    });
    const goneAuth = await seedLiveAuthority({ user_id: goneUser.id });
    await expect(
      storeBrowserContinuation(`gone-${randomUUID()}`, goneAuth, {
        kind: 'sign_out',
        user_id: goneUser.id,
        facts: 'end',
      })
    ).rejects.toThrow('Browser continuation authority is no longer current');

    const deletingUser = await seedUser({
      blocked_reason: 'deletion-in-progress at 2026-01-01T00:00:00.000Z',
    });
    const deletingAuth = await seedLiveAuthority({ user_id: deletingUser.id });
    await expect(
      storeBrowserContinuation(`deleting-${randomUUID()}`, deletingAuth, {
        kind: 'sign_out',
        user_id: deletingUser.id,
        facts: 'end',
      })
    ).rejects.toThrow('Browser continuation authority is no longer current');

    const blockedUser = await seedUser({ blocked_reason: 'abuse' });
    const blockedAuth = await seedLiveAuthority({ user_id: blockedUser.id });
    await expect(
      storeBrowserContinuation(`blocked-${randomUUID()}`, blockedAuth, {
        kind: 'sign_out',
        user_id: blockedUser.id,
        facts: 'end',
      })
    ).resolves.toBe(true);
  });

  test('uts_start issue claim runs as one parameterized autocommit CTE and reserves the authority', async () => {
    const subject = `cte-user-${randomUUID()}`;
    const authority = await seedLiveAuthority({ user_id: subject });
    const proof = `uts-start-${randomUUID()}`;
    const operation = `operation-${randomUUID()}`;
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    await db.insert(web_browser_continuations).values({
      proof_hash: hash(proof),
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      kind: 'uts_start',
      user_id: subject,
      facts: null,
      expires_at: expiresAt,
    });

    const query = jest.spyOn(Client.prototype, 'query');
    const before = query.mock.calls.length;
    const calls: unknown[][] = [];
    let claimed: BrowserContinuation | undefined;
    try {
      claimed = await consumeBrowserContinuation(proof, authority, 'uts_start', 'issue', {
        operation,
        facts: null,
        userId: subject,
      });
      calls.push(...query.mock.calls.slice(before));
    } finally {
      query.mockRestore();
    }

    const statements = calls.map(call => {
      const config: unknown = call[0];
      if (typeof config === 'string') return config;
      if (config && typeof config === 'object' && 'text' in config) {
        const text = (config as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      }
      return '';
    });
    expect(statements.length).toBeGreaterThan(0);
    expect(statements.filter(text => !/^\s*(?:begin|commit|rollback)\b/i.test(text))).toHaveLength(
      1
    );
    expect(statements.some(text => /^\s*(?:begin|commit|rollback)\b/i.test(text))).toBe(false);
    expect(statements[0]).toMatch(/\bWITH locked_auth AS\b/);

    expect(claimed).toMatchObject({
      proof_hash: hash(proof),
      binding_hash: authority.binding_hash,
      generation: authority.generation,
      kind: 'uts_start',
      user_id: subject,
      facts: null,
      expires_at: expiresAt,
    });
    expect(await readBrowserContinuation(proof, 'uts_start')).toBeUndefined();

    const [reserved] = await db
      .select()
      .from(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, authority.binding_hash));
    expect(reserved?.reservation_hash).toBe(hash(operation));
    expect(reserved?.reservation_action).toBe('issue');
    expect(reserved?.reservation_rotated).toBe(false);
    expect(Date.parse(String(reserved?.reservation_expires_at))).toBe(Date.parse(expiresAt));
  });

  test('uts_start issue CTE enforces scope, authority generation, continuation expiry, and reservation claimability without deleting refused rows', async () => {
    const seedContinuation = async (
      authority: BrowserAuthority,
      overrides: Partial<typeof web_browser_continuations.$inferInsert> = {}
    ) => {
      const proof = `uts-start-${randomUUID()}`;
      await db.insert(web_browser_continuations).values({
        proof_hash: hash(proof),
        binding_hash: authority.binding_hash,
        generation: authority.generation,
        kind: 'uts_start',
        user_id: authority.user_id,
        facts: null,
        expires_at: new Date(Date.now() + 120_000).toISOString(),
        ...overrides,
      });
      return proof;
    };

    // Normal (null-subject) scope: facts/user must both be null.
    const initial = await seedLiveAuthority({
      state: 'initial',
      family: null,
      credential_hash: null,
      user_id: null,
    });
    const nonNullFacts = await seedContinuation(initial, { facts: 'not-null' });
    expect(
      await consumeBrowserContinuation(nonNullFacts, initial, 'uts_start', 'issue', {
        operation: `op-${randomUUID()}`,
        facts: null,
        userId: null,
      })
    ).toBeUndefined();
    expect(await readBrowserContinuation(nonNullFacts, 'uts_start')).toBeDefined();

    const wrongSubject = await seedContinuation(initial, { user_id: `other-${randomUUID()}` });
    expect(
      await consumeBrowserContinuation(wrongSubject, initial, 'uts_start', 'issue', {
        operation: `op-${randomUUID()}`,
        facts: null,
        userId: null,
      })
    ).toBeUndefined();
    expect(await readBrowserContinuation(wrongSubject, 'uts_start')).toBeDefined();

    // Non-null subject scope: wrong subject and non-null facts are refused without deletion.
    const subject = `cte-user-${randomUUID()}`;
    const authority = await seedLiveAuthority({ user_id: subject });
    const wrongUser = await seedContinuation(authority, { user_id: `other-${randomUUID()}` });
    expect(
      await consumeBrowserContinuation(wrongUser, authority, 'uts_start', 'issue', {
        operation: `op-${randomUUID()}`,
        facts: null,
        userId: subject,
      })
    ).toBeUndefined();
    expect(await readBrowserContinuation(wrongUser, 'uts_start')).toBeDefined();
    const facts = await seedContinuation(authority, { facts: { reauth: true } });
    expect(
      await consumeBrowserContinuation(facts, authority, 'uts_start', 'issue', {
        operation: `op-${randomUUID()}`,
        facts: null,
        userId: subject,
      })
    ).toBeUndefined();
    expect(await readBrowserContinuation(facts, 'uts_start')).toBeDefined();

    // Stale generation and expired continuation are refused without deleting.
    const staleExpected = { ...authority, generation: randomUUID() };
    const staleProof = await seedContinuation(authority);
    expect(
      await consumeBrowserContinuation(staleProof, staleExpected, 'uts_start', 'issue', {
        operation: `op-${randomUUID()}`,
        facts: null,
        userId: subject,
      })
    ).toBeUndefined();
    expect(await readBrowserContinuation(staleProof, 'uts_start')).toBeDefined();
    const expiredProof = await seedContinuation(authority, {
      expires_at: new Date(Date.now() - 10_000).toISOString(),
    });
    expect(
      await consumeBrowserContinuation(expiredProof, authority, 'uts_start', 'issue', {
        operation: `op-${randomUUID()}`,
        facts: null,
        userId: subject,
      })
    ).toBeUndefined();
    const [expiredRow] = await db
      .select({ proof_hash: web_browser_continuations.proof_hash })
      .from(web_browser_continuations)
      .where(eq(web_browser_continuations.proof_hash, hash(expiredProof)));
    expect(expiredRow).toBeDefined();

    // The SQL claim of a sign-in refuses exactly the reservations the TypeScript readers name as
    // live or as a pending end: `/api/auth/uts/start` relies on that complement to send a browser
    // that owes a sign-out to finish it instead of to a callback that can never claim.
    const past = () => new Date(Date.now() - 10_000).toISOString();
    const reservationStates = [
      {
        name: 'idle',
        reservation: {},
        pending: null,
        claimable: true,
      },
      {
        name: 'live issue',
        reservation: {
          reservation_hash: hash('live-other'),
          reservation_action: 'issue' as const,
          reservation_rotated: false,
          reservation_expires_at: new Date(Date.now() + 120_000).toISOString(),
        },
        pending: null,
        claimable: false,
      },
      {
        name: 'expired end',
        reservation: {
          reservation_hash: hash('expired-end'),
          reservation_action: 'end' as const,
          reservation_rotated: false,
          reservation_expires_at: past(),
        },
        pending: 'end',
        claimable: false,
      },
      {
        name: 'expired rotated end_all',
        reservation: {
          reservation_hash: hash('expired-rotated-end-all'),
          reservation_action: 'end_all' as const,
          reservation_rotated: true,
          reservation_expires_at: past(),
        },
        pending: 'end_all',
        claimable: false,
      },
      {
        name: 'expired unrotated end_all',
        reservation: {
          reservation_hash: hash('expired-unrotated-end-all'),
          reservation_action: 'end_all' as const,
          reservation_rotated: false,
          reservation_expires_at: past(),
        },
        pending: null,
        claimable: true,
      },
      {
        name: 'expired issue',
        reservation: {
          reservation_hash: hash('expired-issue'),
          reservation_action: 'issue' as const,
          reservation_rotated: false,
          reservation_expires_at: past(),
        },
        pending: null,
        claimable: true,
      },
    ] as const;
    for (const { name, reservation, pending, claimable } of reservationStates) {
      const seeded = await seedLiveAuthority({ user_id: subject, ...reservation });
      expect({ name, pending: pendingBrowserEnd(seeded) }).toEqual({ name, pending });
      const blockedByReaders =
        browserReservationIsLive(seeded) || pendingBrowserEnd(seeded) !== null;
      const proof = await seedContinuation(seeded);
      const operation = `op-${randomUUID()}`;
      const claimed = await consumeBrowserContinuation(proof, seeded, 'uts_start', 'issue', {
        operation,
        facts: null,
        userId: subject,
      });
      expect({ name, claimed: claimed !== undefined }).toEqual({ name, claimed: claimable });
      expect({ name, claimed: claimed !== undefined }).toEqual({
        name,
        claimed: !blockedByReaders,
      });
      const [after] = await db
        .select()
        .from(web_browser_authorities)
        .where(eq(web_browser_authorities.binding_hash, seeded.binding_hash));
      if (claimed === undefined) {
        expect(await readBrowserContinuation(proof, 'uts_start')).toBeDefined();
        expect(after?.reservation_hash).toBe(seeded.reservation_hash);
      } else {
        expect(claimed.proof_hash).toBe(hash(proof));
        expect(after?.reservation_hash).toBe(hash(operation));
        expect(after?.reservation_action).toBe('issue');
      }
    }
  });

  test('uts_start issue CTE serializes concurrent double consume and competing proofs', async () => {
    const subject = `cte-user-${randomUUID()}`;
    const authority = await seedLiveAuthority({ user_id: subject });
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const seed = async () => {
      const proof = `uts-start-${randomUUID()}`;
      await db.insert(web_browser_continuations).values({
        proof_hash: hash(proof),
        binding_hash: authority.binding_hash,
        generation: authority.generation,
        kind: 'uts_start',
        user_id: subject,
        facts: null,
        expires_at: expiresAt,
      });
      return proof;
    };

    const sameProof = await seed();
    const claim = (proof: string) =>
      consumeBrowserContinuation(proof, authority, 'uts_start', 'issue', {
        operation: proof,
        facts: null,
        userId: subject,
      });
    const same = await Promise.all([claim(sameProof), claim(sameProof)]);
    expect(same.filter(row => row !== undefined)).toHaveLength(1);
    expect(await readBrowserContinuation(sameProof, 'uts_start')).toBeUndefined();

    const secondAuthority = await seedLiveAuthority({ user_id: subject });
    const seedSecond = async () => {
      const proof = `uts-start-${randomUUID()}`;
      await db.insert(web_browser_continuations).values({
        proof_hash: hash(proof),
        binding_hash: secondAuthority.binding_hash,
        generation: secondAuthority.generation,
        kind: 'uts_start',
        user_id: subject,
        facts: null,
        expires_at: expiresAt,
      });
      return proof;
    };
    const proofA = await seedSecond();
    const proofB = await seedSecond();
    const competing = await Promise.all([
      consumeBrowserContinuation(proofA, secondAuthority, 'uts_start', 'issue', {
        operation: proofA,
        facts: null,
        userId: subject,
      }),
      consumeBrowserContinuation(proofB, secondAuthority, 'uts_start', 'issue', {
        operation: proofB,
        facts: null,
        userId: subject,
      }),
    ]);
    const winners = [proofA, proofB].filter((_, index) => competing[index] !== undefined);
    expect(winners).toHaveLength(1);
    const winner = winners[0];
    const loser = winner === proofA ? proofB : proofA;
    expect(await readBrowserContinuation(winner, 'uts_start')).toBeUndefined();
    expect(await readBrowserContinuation(loser, 'uts_start')).toBeDefined();
    const [reserved] = await db
      .select()
      .from(web_browser_authorities)
      .where(eq(web_browser_authorities.binding_hash, secondAuthority.binding_hash));
    expect(reserved?.reservation_hash).toBe(hash(winner));
  });
});
