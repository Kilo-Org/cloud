/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PENDING_PURGE_BATCHES_PER_RUN,
  PENDING_PURGE_BATCH_SIZE,
  type NewPendingAuthorization,
} from './oauth-store';
import { getOAuthApi, type OAuthProviderOptions } from '@cloudflare/workers-oauth-provider';
import backfillPreviousRefreshTokenSql from '../../drizzle/0013_backfill_previous_refresh_token.sql';
import { TOKEN_REQUEST_MAX_BYTES, hashRefreshToken } from '../oauth/refresh-reuse';
import { totpCode } from '../otp/totp';
import { isRetryable } from '../test-support/cloudflare-durable-objects-stub';

// `cloudflare:workers` does not exist under plain node vitest; the DO under
// test only extends its DurableObject base, so a stub base class is enough.
// Hoist-safe: the factory closes over nothing.
vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {},
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const {
  default: worker,
  KiloMcpOAuthStore,
  providerOptions: shippedProviderOptions,
} = await import('../index');

// Test support, inlined: a fake `DurableObjectStorage` whose `sql.exec`
// delegates to a real `node:sqlite` database, so these tests run the REAL
// drizzle durable-sqlite driver, the REAL generated migration SQL, and real
// SQLite semantics inside plain node vitest.
type CursorRow = Record<string, unknown>;

function toSqliteParam(value: unknown): string | number | bigint | null | Uint8Array {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value as string | number | bigint | Uint8Array | null;
}

function sqlExec(db: DatabaseSync, query: string, ...params: unknown[]) {
  const rows = db.prepare(query).all(...params.map(toSqliteParam)) as CursorRow[];
  const arrays = rows.map(row => Object.values(row));
  let index = 0;
  const iterator = {
    next: (): IteratorResult<CursorRow> =>
      index < rows.length
        ? { value: rows[index++], done: false }
        : { value: undefined as never, done: true },
  };
  return {
    toArray: () => rows,
    one: () => rows[0],
    raw: () => ({ toArray: () => arrays, one: () => arrays[0] }),
    next: () => iterator.next(),
    [Symbol.iterator]: () => iterator,
  };
}

/**
 * What the fake storage saw, for tests that assert on the shape of the SQL the
 * store issued and on the alarm it scheduled.
 */
type FakeDoStateRecorder = {
  statements: { query: string; params: unknown[] }[];
  alarms: number[];
};

function alarmTimeMs(time: number | Date | string): number {
  if (time instanceof Date) return time.getTime();
  return typeof time === 'number' ? time : Date.parse(time);
}

/** A `DurableObjectState`-shaped fake for constructing the DO under test. */
function createFakeDoState(db: DatabaseSync, recorder?: FakeDoStateRecorder) {
  const kv = new Map<string, unknown>();
  let ready: Promise<unknown> = Promise.resolve();
  return {
    waitUntil: (_promise: Promise<unknown>) => {},
    /** Resolves once the constructor's migration finished; lets a test drop a table safely. */
    whenReady: () => ready,
    storage: {
      sql: {
        exec: (query: string, ...params: unknown[]) => {
          recorder?.statements.push({ query, params });
          return sqlExec(db, query, ...params);
        },
      },
      transactionSync: <T>(callback: () => T): T => {
        db.exec('BEGIN');
        try {
          const result = callback();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      get: async (key: string) => kv.get(key),
      put: async (key: string, value: unknown) => {
        kv.set(key, value);
      },
      getAlarm: async () => {
        const scheduled = recorder?.alarms.at(-1);
        return scheduled ?? null;
      },
      setAlarm: async (time: number | Date | string) => {
        recorder?.alarms.push(alarmTimeMs(time));
      },
    },
    blockConcurrencyWhile: <T>(callback: () => Promise<T>): Promise<T> => {
      const migration = callback();
      ready = migration;
      return migration;
    },
  };
}

const NOW = '2026-09-09T12:00:00.000Z';
const LATER = '2026-09-09T12:05:00.000Z';
const EXPIRED = '2026-09-09T11:00:00.000Z';

function createStore(db: DatabaseSync): InstanceType<typeof KiloMcpOAuthStore> {
  return new KiloMcpOAuthStore(createFakeDoState(db) as never, {} as never);
}

describe('KiloMcpOAuthStore (real drizzle durable-sqlite over node:sqlite)', () => {
  let db: DatabaseSync;
  let store: InstanceType<typeof KiloMcpOAuthStore>;

  beforeAll(async () => {
    db = new DatabaseSync(':memory:');
    store = createStore(db);
  });

  describe('refresh history', () => {
    it('persists current and superseded hashes across DO recreation and isolates grants', async () => {
      const first = await hashRefreshToken('u:g:first');
      const second = await hashRefreshToken('u:g:second');
      const other = await hashRefreshToken('u:other:secret');
      await store.rememberRefreshToken(first, { userId: 'u', grantId: 'g' }, LATER, null);
      await store.rememberRefreshToken(other, { userId: 'u', grantId: 'other' }, LATER, null);
      await store.rememberRefreshToken(second, { userId: 'u', grantId: 'g' }, LATER, null);
      const recreated = createStore(db);
      expect(await recreated.getRefreshToken(first, NOW)).toEqual({
        userId: 'u',
        grantId: 'g',
        current: false,
        previous: false,
      });
      expect(await recreated.getRefreshToken(second, NOW)).toEqual({
        userId: 'u',
        grantId: 'g',
        current: true,
        previous: false,
      });
      expect(await recreated.getRefreshToken(other, NOW)).toEqual({
        userId: 'u',
        grantId: 'other',
        current: true,
        previous: false,
      });
      expect(await recreated.getRefreshToken('u:g:second', NOW)).toBeNull();
      expect(await recreated.getRefreshToken(second, LATER)).toBeNull();
      await recreated.purgeExpired('2026-09-09T12:06:00.000Z');
      expect(db.prepare('SELECT count(*) AS n FROM oauth_refresh_token_history').get()?.n).toBe(0);
    });

    it('records the presented token as the previous one and keeps both across pruning', async () => {
      // Ten rotations: the presented hash must stay the previous token even
      // when the keep bound would otherwise have shed it, and the newest row is
      // the only current one.
      const grant = { userId: 'u', grantId: 'rotating' };
      const hashes = Array.from({ length: 10 }, (_value, index) => `rot-${index}`);
      await store.rememberRefreshToken(hashes[0]!, grant, LATER, null);
      for (let index = 1; index < hashes.length; index++) {
        await store.rememberRefreshToken(hashes[index]!, grant, LATER, hashes[index - 1]!);
      }

      const rows = db
        .prepare(
          'SELECT token_hash, current, previous FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ? ORDER BY expires_at DESC, rowid DESC'
        )
        .all('u', 'rotating') as Array<{ token_hash: string; current: number; previous: number }>;
      expect(rows).toHaveLength(8);
      expect(rows[0]).toEqual({ token_hash: hashes[9], current: 1, previous: 0 });
      expect(rows[1]).toEqual({ token_hash: hashes[8], current: 0, previous: 1 });
      expect(rows.slice(2).every(row => row.current === 0 && row.previous === 0)).toBe(true);

      expect(await store.getRefreshToken(hashes[9]!, NOW)).toEqual({
        userId: 'u',
        grantId: 'rotating',
        current: true,
        previous: false,
      });
      expect(await store.getRefreshToken(hashes[8]!, NOW)).toEqual({
        userId: 'u',
        grantId: 'rotating',
        current: false,
        previous: true,
      });
      expect(await store.getRefreshToken(hashes[0]!, NOW)).toBeNull();
    });

    it('keeps the newest hashes when every write shares one expires_at', async () => {
      // `expiresAt` is a millisecond clock, so two rotations of one grant can
      // rank equal by `expires_at` alone. The prune must still keep the newest
      // eight by insertion order: the row just inserted and the provider's
      // other accepted token, the previous one, are both in that set, and a
      // LIMIT over an unordered tie may drop either.
      const grant = { userId: 'u', grantId: 'tied' };
      const hashes = Array.from({ length: 10 }, (_value, index) => `tied-${index}`);
      await store.rememberRefreshToken(hashes[0]!, grant, LATER, null);
      for (const hash of hashes.slice(1))
        await store.rememberRefreshToken(hash, grant, LATER, null);

      const rows = db
        .prepare(
          'SELECT token_hash FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ?'
        )
        .all('u', 'tied') as Array<{ token_hash: string }>;
      expect(rows.map(row => row.token_hash).sort()).toEqual([...hashes.slice(2)].sort());

      expect(await store.getRefreshToken('tied-9', NOW)).toEqual({
        userId: 'u',
        grantId: 'tied',
        current: true,
        previous: false,
      });
      expect(await store.getRefreshToken('tied-8', NOW)).toEqual({
        userId: 'u',
        grantId: 'tied',
        current: false,
        previous: false,
      });
      // The two oldest are the ones the bound is supposed to shed.
      expect(await store.getRefreshToken('tied-1', NOW)).toBeNull();
      expect(await store.getRefreshToken('tied-0', NOW)).toBeNull();
    });

    it('forgets one grant’s hashes without touching another grant', async () => {
      const revoked = await hashRefreshToken('u:revoked:first');
      const revokedNext = await hashRefreshToken('u:revoked:second');
      const live = await hashRefreshToken('u:live:only');
      await store.rememberRefreshToken(revoked, { userId: 'u', grantId: 'revoked' }, LATER, null);
      await store.rememberRefreshToken(
        revokedNext,
        { userId: 'u', grantId: 'revoked' },
        LATER,
        revoked
      );
      await store.rememberRefreshToken(live, { userId: 'u', grantId: 'live' }, LATER, null);

      await store.forgetRefreshTokens({ userId: 'u', grantId: 'revoked' });

      expect(await store.getRefreshToken(revoked, NOW)).toBeNull();
      expect(await store.getRefreshToken(revokedNext, NOW)).toBeNull();
      expect(await store.getRefreshToken(live, NOW)).toEqual({
        userId: 'u',
        grantId: 'live',
        current: true,
        previous: false,
      });
    });

    it('backfills the previous token of each existing grant, and none for a single-row grant', async () => {
      // The rows the old guard left behind: every rotation was recorded with
      // `previous = false`, so the token the provider still accepts after the
      // last rotation is the second-newest row of the grant.
      const seeded: Array<[string, string]> = [
        ['backfill-1', '2026-09-09T10:00:00.000Z'],
        ['backfill-2', '2026-09-09T11:00:00.000Z'],
        ['backfill-3', '2026-09-09T12:00:00.000Z'],
      ];
      for (const [hash, expiresAt] of seeded) {
        await store.rememberRefreshToken(
          hash,
          { userId: 'backfill', grantId: 'rotated' },
          expiresAt,
          null
        );
      }
      await store.rememberRefreshToken(
        'backfill-single',
        { userId: 'backfill', grantId: 'single' },
        LATER,
        null
      );
      expect(
        db
          .prepare(
            'SELECT count(*) AS n FROM oauth_refresh_token_history WHERE user_id = ? AND previous = 1'
          )
          .get('backfill')?.n
      ).toBe(0);

      db.exec(backfillPreviousRefreshTokenSql);

      expect(
        db
          .prepare(
            'SELECT grant_id, previous FROM oauth_refresh_token_history WHERE user_id = ? ORDER BY grant_id, expires_at DESC, rowid DESC'
          )
          .all('backfill')
      ).toEqual([
        { grant_id: 'rotated', previous: 0 },
        { grant_id: 'rotated', previous: 1 },
        { grant_id: 'rotated', previous: 0 },
        { grant_id: 'single', previous: 0 },
      ]);
    });

    it('rolls back supersession if recording the newly issued hash fails', async () => {
      await store.rememberRefreshToken('original', { userId: 'atomic', grantId: 'g' }, LATER, null);
      db.exec(
        "CREATE TRIGGER fail_history BEFORE INSERT ON oauth_refresh_token_history WHEN NEW.token_hash = 'fail' BEGIN SELECT RAISE(ABORT, 'write failed'); END"
      );
      try {
        await expect(
          store.rememberRefreshToken('fail', { userId: 'atomic', grantId: 'g' }, LATER, 'original')
        ).rejects.toThrow();
        expect(await store.getRefreshToken('original', NOW)).toEqual({
          userId: 'atomic',
          grantId: 'g',
          current: true,
          previous: false,
        });
      } finally {
        db.exec('DROP TRIGGER fail_history');
      }
    });
  });

  describe('pending authorizations (s2, library-owned flow)', () => {
    const authRequest = {
      responseType: 'code',
      clientId: 'c-1',
      redirectUri: 'https://a.test/cb',
      scope: ['mcp'],
      state: 'st',
      codeChallenge: 'challenge-value-000000000000000000000000000000',
      codeChallengeMethod: 'S256',
      resource: 'https://mcp.test/mcp',
    };
    const pendingInput = (
      overrides: Partial<NewPendingAuthorization> = {}
    ): NewPendingAuthorization => ({
      id: 'pa-1',
      authRequest,
      deviceAuthCode: 'PAIR-PA-1',
      userCode: 'SHOW-CODE',
      flowToken: 'flow-tok-1',
      createdAt: NOW,
      expiresAt: LATER,
      ...overrides,
    });

    it('creates a pending record and round-trips the AuthRequest JSON', async () => {
      await store.createPendingAuthorization(pendingInput());
      const record = await store.getPendingAuthorization('pa-1');
      expect(record).toMatchObject({
        id: 'pa-1',
        deviceAuthCode: 'PAIR-PA-1',
        userCode: 'SHOW-CODE',
        status: 'pending',
        kiloUserId: null,
        organizationId: null,
        kiloToken: null,
        flowToken: 'flow-tok-1',
        createdAt: NOW,
        expiresAt: LATER,
      });
      expect(record?.authRequest).toEqual(authRequest);
      const appliedMigrations = db.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();
      const recreated = createStore(db);
      expect(await recreated.getPendingAuthorization('pa-1')).toEqual(record);
      expect(db.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all()).toEqual(
        appliedMigrations
      );
      expect(await store.getPendingAuthorization('pa-ghost')).toBeNull();
    });

    it('enforces the unique device_auth_code index across records', async () => {
      await store.createPendingAuthorization(
        pendingInput({ id: 'pa-2', deviceAuthCode: 'PAIR-PA-2' })
      );
      await expect(
        store.createPendingAuthorization(
          pendingInput({ id: 'pa-dup', deviceAuthCode: 'PAIR-PA-2' })
        )
      ).rejects.toThrow();
    });

    it('records the pairing first-writer-wins and never overwrites the token', async () => {
      expect(
        await store.recordPairingApproval(
          'PAIR-PA-1',
          { kiloUserId: 'u-1', kiloToken: 'kilo-1' },
          NOW
        )
      ).toBe(true);
      expect(
        await store.recordPairingApproval(
          'PAIR-PA-1',
          { kiloUserId: 'u-stolen', kiloToken: 'kilo-stolen' },
          NOW
        )
      ).toBe(false);
      expect(await store.getPendingAuthorization('pa-1')).toMatchObject({
        status: 'pending',
        kiloUserId: 'u-1',
        kiloToken: 'kilo-1',
      });
      expect(
        await store.recordPairingApproval('PAIR-PA-GHOST', { kiloUserId: 'u', kiloToken: 't' }, NOW)
      ).toBe(false);
    });

    it('refuses to record an expired pending authorization', async () => {
      await store.createPendingAuthorization(
        pendingInput({ id: 'pa-exp-rec', deviceAuthCode: 'PAIR-PA-EXPREC', expiresAt: EXPIRED })
      );
      expect(
        await store.recordPairingApproval(
          'PAIR-PA-EXPREC',
          { kiloUserId: 'u', kiloToken: 't' },
          NOW
        )
      ).toBe(false);
    });

    it('approves a pending authorization exactly once and keeps the recorded token', async () => {
      expect(
        await store.approvePendingAuthorization(
          'PAIR-PA-1',
          { kiloUserId: 'u-1', organizationId: 'o-1' },
          NOW
        )
      ).toBe(true);
      // not pending anymore — a second approval changes nothing.
      expect(
        await store.approvePendingAuthorization(
          'PAIR-PA-1',
          { kiloUserId: 'u-2', organizationId: null },
          NOW
        )
      ).toBe(false);
      expect(await store.getPendingAuthorization('pa-1')).toMatchObject({
        status: 'approved',
        kiloUserId: 'u-1',
        organizationId: 'o-1',
        kiloToken: 'kilo-1',
      });
      expect(
        await store.approvePendingAuthorization(
          'PAIR-PA-GHOST',
          { kiloUserId: 'u', organizationId: null },
          NOW
        )
      ).toBe(false);
    });

    it('completes only an approved, live authorization, exactly once', async () => {
      expect(await store.completePendingAuthorization('pa-not-approved', NOW)).toBe(false);
      await store.createPendingAuthorization(
        pendingInput({ id: 'pa-not-approved', deviceAuthCode: 'PAIR-PA-NA' })
      );
      expect(await store.completePendingAuthorization('pa-not-approved', NOW)).toBe(false);

      expect(await store.completePendingAuthorization('pa-1', NOW)).toBe(true);
      expect(await store.completePendingAuthorization('pa-1', NOW)).toBe(false);
      expect((await store.getPendingAuthorization('pa-1'))?.status).toBe('completed');
      expect(await store.completePendingAuthorization('pa-ghost', NOW)).toBe(false);
    });

    it('refuses to complete an approved authorization after expiry', async () => {
      await store.createPendingAuthorization(
        pendingInput({ id: 'pa-complete-exp', deviceAuthCode: 'PAIR-PA-CEX', expiresAt: LATER })
      );
      await store.approvePendingAuthorization(
        'PAIR-PA-CEX',
        { kiloUserId: 'u', organizationId: null },
        NOW
      );
      expect(await store.completePendingAuthorization('pa-complete-exp', LATER)).toBe(false);
      expect((await store.getPendingAuthorization('pa-complete-exp'))?.status).toBe('approved');
    });

    it('releases an approved authorization back to retryable pending, exactly once', async () => {
      await store.createPendingAuthorization(
        pendingInput({ id: 'pa-release', deviceAuthCode: 'PAIR-PA-REL' })
      );
      // Still pending: nothing to release.
      expect(await store.releasePendingAuthorization('pa-release', NOW)).toBe(false);
      expect(
        await store.approvePendingAuthorization(
          'PAIR-PA-REL',
          { kiloUserId: 'u-rel', organizationId: 'o-rel' },
          NOW
        )
      ).toBe(true);
      expect(await store.releasePendingAuthorization('pa-release', NOW)).toBe(true);
      // The pairing is kept (the retry must not repeat sign-in) but the org
      // choice is dropped with the non-terminal status.
      expect(await store.getPendingAuthorization('pa-release')).toMatchObject({
        status: 'pending',
        kiloUserId: 'u-rel',
        organizationId: null,
      });
      expect(await store.releasePendingAuthorization('pa-release', NOW)).toBe(false);
      expect(await store.releasePendingAuthorization('pa-ghost', NOW)).toBe(false);
    });

    it('refuses to release an approved authorization after expiry', async () => {
      await store.createPendingAuthorization(
        pendingInput({ id: 'pa-release-exp', deviceAuthCode: 'PAIR-PA-REX', expiresAt: LATER })
      );
      await store.approvePendingAuthorization(
        'PAIR-PA-REX',
        { kiloUserId: 'u', organizationId: null },
        NOW
      );
      expect(await store.releasePendingAuthorization('pa-release-exp', LATER)).toBe(false);
      expect((await store.getPendingAuthorization('pa-release-exp'))?.status).toBe('approved');
    });

    it('denies a pending authorization exactly once', async () => {
      await store.createPendingAuthorization(
        pendingInput({ id: 'pa-deny', deviceAuthCode: 'PAIR-PA-DENY' })
      );
      expect(await store.denyPendingAuthorization('PAIR-PA-DENY', NOW)).toBe(true);
      expect((await store.getPendingAuthorization('pa-deny'))?.status).toBe('denied');
      expect(await store.denyPendingAuthorization('PAIR-PA-DENY', NOW)).toBe(false);
      expect(await store.denyPendingAuthorization('PAIR-PA-GHOST', NOW)).toBe(false);
    });

    it('expires a pending authorization exactly once', async () => {
      await store.createPendingAuthorization(
        pendingInput({ id: 'pa-expire', deviceAuthCode: 'PAIR-PA-EXP' })
      );
      expect(await store.expirePendingAuthorization('PAIR-PA-EXP', NOW)).toBe(true);
      expect((await store.getPendingAuthorization('pa-expire'))?.status).toBe('expired');
      expect(await store.expirePendingAuthorization('PAIR-PA-EXP', NOW)).toBe(false);
      expect(await store.expirePendingAuthorization('PAIR-PA-GHOST', NOW)).toBe(false);
    });

    it('purges expired pending rows and keeps live ones', async () => {
      await store.createPendingAuthorization(
        pendingInput({
          id: 'pa-purge',
          deviceAuthCode: 'PAIR-PA-PURGE',
          createdAt: EXPIRED,
          expiresAt: EXPIRED,
        })
      );
      const deleted = await store.purgeExpired(NOW);
      expect(deleted).toBeGreaterThanOrEqual(1);
      expect(await store.getPendingAuthorization('pa-purge')).toBeNull();
      expect(await store.getPendingAuthorization('pa-2')).not.toBeNull();
    });

    it('reclaims one expired batch per start and keeps live rows', async () => {
      const insertDb = new DatabaseSync(':memory:');
      const recorder: FakeDoStateRecorder = { statements: [], alarms: [] };
      const insertState = createFakeDoState(insertDb, recorder);
      const insertStore = new KiloMcpOAuthStore(insertState as never, {} as never);
      await insertState.whenReady();
      // Seeded rows carry the same timestamp they expired at, so no seed call
      // reclaims anything: only a later start may.
      const expiredCount = PENDING_PURGE_BATCH_SIZE * 2 + 5;
      for (let index = 0; index < expiredCount; index += 1) {
        await insertStore.createPendingAuthorization(
          pendingInput({
            id: `pa-stale-${index}`,
            deviceAuthCode: `PAIR-STALE-${index}`,
            createdAt: EXPIRED,
            expiresAt: EXPIRED,
          })
        );
      }
      const countErased = () =>
        Number(
          insertDb
            .prepare('SELECT count(*) AS n FROM oauth_pending_authorizations WHERE expires_at < ?')
            .get(NOW)?.n ?? -1
        );
      expect(countErased()).toBe(expiredCount);

      recorder.statements.length = 0;
      await insertStore.createPendingAuthorization(
        pendingInput({ id: 'pa-fresh', deviceAuthCode: 'PAIR-FRESH' })
      );

      expect(countErased()).toBe(expiredCount - PENDING_PURGE_BATCH_SIZE);
      expect(await insertStore.getPendingAuthorization('pa-fresh')).toMatchObject({
        status: 'pending',
        expiresAt: LATER,
      });
      for (const statement of recorder.statements) {
        expect(statement.params.length).toBeLessThanOrEqual(100);
      }
    });

    it('reclaims at most one expired batch per create', async () => {
      const backlogDb = new DatabaseSync(':memory:');
      const backlogState = createFakeDoState(backlogDb);
      const backlogStore = new KiloMcpOAuthStore(backlogState as never, {} as never);
      await backlogState.whenReady();
      const expiredCount = PENDING_PURGE_BATCH_SIZE * 2 + 5;
      for (let index = 0; index < expiredCount; index += 1) {
        await backlogStore.createPendingAuthorization(
          pendingInput({
            id: `pa-backlog-${index}`,
            deviceAuthCode: `PAIR-BACKLOG-${index}`,
            createdAt: EXPIRED,
            expiresAt: EXPIRED,
          })
        );
      }
      const countErased = () =>
        Number(
          backlogDb
            .prepare('SELECT count(*) AS n FROM oauth_pending_authorizations WHERE expires_at < ?')
            .get(NOW)?.n ?? -1
        );

      for (const step of [1, 2, 3]) {
        await backlogStore.createPendingAuthorization(
          pendingInput({ id: `pa-next-${step}`, deviceAuthCode: `PAIR-NEXT-${step}` })
        );
        expect(countErased()).toBe(Math.max(0, expiredCount - PENDING_PURGE_BATCH_SIZE * step));
      }
      expect(
        backlogDb
          .prepare('SELECT count(*) AS n FROM oauth_pending_authorizations WHERE expires_at >= ?')
          .get(NOW)?.n
      ).toBe(3);
    });

    it('keeps a start whose own timestamp is already past', async () => {
      // Reclaim runs before the insert, so a caller-supplied timestamp in the
      // past does not make the call delete the record it is writing.
      await store.createPendingAuthorization(
        pendingInput({
          id: 'pa-stale-start',
          deviceAuthCode: 'PAIR-STALE-START',
          createdAt: NOW,
          expiresAt: EXPIRED,
        })
      );
      expect(await store.getPendingAuthorization('pa-stale-start')).not.toBeNull();
    });

    it('reclaims expired rows on a later create and keeps live rows', async () => {
      const orderDb = new DatabaseSync(':memory:');
      const orderState = createFakeDoState(orderDb);
      const orderStore = new KiloMcpOAuthStore(orderState as never, {} as never);
      await orderState.whenReady();
      const baseMs = Date.parse(NOW);
      const ttlMs = 10 * 60 * 1000;
      const minuteIso = (minute: number) => new Date(baseMs + minute * 60 * 1000).toISOString();
      const createMinute = async (minute: number) => {
        for (let slot = 0; slot < 40; slot += 1) {
          await orderStore.createPendingAuthorization(
            pendingInput({
              id: `pa-order-${minute}-${slot}`,
              deviceAuthCode: `PAIR-ORDER-${minute}-${slot}`,
              createdAt: minuteIso(minute),
              expiresAt: new Date(baseMs + minute * 60 * 1000 + ttlMs).toISOString(),
            })
          );
        }
      };
      const countExpiredAt = (minute: number) =>
        Number(
          orderDb
            .prepare('SELECT count(*) AS n FROM oauth_pending_authorizations WHERE expires_at < ?')
            .get(minuteIso(minute))?.n ?? -1
        );

      await createMinute(0);
      await createMinute(5);
      expect(countExpiredAt(5)).toBe(0);

      await createMinute(12);

      // The minute-0 records reached their expiry; the minute-5 and minute-12
      // records are still actionable and untouched.
      expect(countExpiredAt(12)).toBe(0);
      const remainingIds = new Set(
        (
          orderDb
            .prepare('SELECT id FROM oauth_pending_authorizations WHERE expires_at >= ?')
            .all(minuteIso(12)) as Array<{ id: string }>
        ).map(row => row.id)
      );
      expect(remainingIds.size).toBe(80);
      expect(remainingIds.has('pa-order-0-0')).toBe(false);
      expect(remainingIds.has('pa-order-5-0')).toBe(true);
      expect(remainingIds.has('pa-order-12-0')).toBe(true);
    });

    it('deletes a large expired set with an exact count', async () => {
      const bulkDb = new DatabaseSync(':memory:');
      const recorder: FakeDoStateRecorder = { statements: [], alarms: [] };
      const bulkState = createFakeDoState(bulkDb, recorder);
      const bulkStore = new KiloMcpOAuthStore(bulkState as never, {} as never);
      await bulkState.whenReady();
      const expiredCount = PENDING_PURGE_BATCH_SIZE * 3 + 7;
      // The live row first: a later start reclaims an expired batch in its own
      // call, which would take rows away from the count under test.
      await bulkStore.createPendingAuthorization(
        pendingInput({ id: 'pa-live', deviceAuthCode: 'PAIR-LIVE' })
      );
      for (let index = 0; index < expiredCount; index += 1) {
        await bulkStore.createPendingAuthorization(
          pendingInput({
            id: `pa-expired-${index}`,
            deviceAuthCode: `PAIR-EXPIRED-${index}`,
            createdAt: EXPIRED,
            expiresAt: EXPIRED,
          })
        );
      }

      recorder.statements.length = 0;
      expect(await bulkStore.purgeExpired(NOW)).toBe(expiredCount);

      const pendingRows = bulkDb
        .prepare('SELECT id FROM oauth_pending_authorizations ORDER BY id')
        .all();
      expect(pendingRows).toEqual([{ id: 'pa-live' }]);
      expect(
        recorder.statements.filter(statement =>
          /delete from "oauth_pending_authorizations"/i.test(statement.query)
        ).length
      ).toBeGreaterThan(1);
      for (const statement of recorder.statements) {
        expect(statement.params.length).toBeLessThanOrEqual(100);
      }
    });

    it('deletes a large expired set in one call', async () => {
      const singleDb = new DatabaseSync(':memory:');
      const recorder: FakeDoStateRecorder = { statements: [], alarms: [] };
      const singleState = createFakeDoState(singleDb, recorder);
      const singleStore = new KiloMcpOAuthStore(singleState as never, {} as never);
      await singleState.whenReady();
      const expiredCount = PENDING_PURGE_BATCH_SIZE * (PENDING_PURGE_BATCHES_PER_RUN + 2);
      for (let index = 0; index < expiredCount; index += 1) {
        await singleStore.createPendingAuthorization(
          pendingInput({
            id: `pa-single-${index}`,
            deviceAuthCode: `PAIR-SINGLE-${index}`,
            createdAt: EXPIRED,
            expiresAt: EXPIRED,
          })
        );
      }

      expect(await singleStore.purgeExpired(NOW)).toBe(expiredCount);
      expect(
        singleDb.prepare('SELECT count(*) AS n FROM oauth_pending_authorizations').get()?.n
      ).toBe(0);
    });

    it('finishes a set larger than one run over successive runs', async () => {
      const cappedDb = new DatabaseSync(':memory:');
      const recorder: FakeDoStateRecorder = { statements: [], alarms: [] };
      const cappedState = createFakeDoState(cappedDb, recorder);
      const cappedStore = new KiloMcpOAuthStore(cappedState as never, {} as never);
      await cappedState.whenReady();
      const expiredCount = PENDING_PURGE_BATCH_SIZE * (PENDING_PURGE_BATCHES_PER_RUN + 2);
      for (let index = 0; index < expiredCount; index += 1) {
        await cappedStore.createPendingAuthorization(
          pendingInput({
            id: `pa-capped-${index}`,
            deviceAuthCode: `PAIR-CAPPED-${index}`,
            createdAt: EXPIRED,
            expiresAt: EXPIRED,
          })
        );
      }
      const countPending = () =>
        Number(
          cappedDb.prepare('SELECT count(*) AS n FROM oauth_pending_authorizations').get()?.n ?? -1
        );
      recorder.alarms.length = 0;

      await cappedStore.alarm();
      expect(countPending()).toBe(PENDING_PURGE_BATCH_SIZE * 2);
      const early = recorder.alarms[0];
      expect(early).toBeGreaterThan(Date.now() + 4 * 60 * 1000);
      expect(early).toBeLessThan(Date.now() + 6 * 60 * 1000);

      await cappedStore.alarm();
      expect(countPending()).toBe(0);
      expect(recorder.alarms).toHaveLength(2);
      const periodic = recorder.alarms[1];
      expect(periodic).toBeGreaterThan(Date.now() + 5 * 60 * 60 * 1000);
      expect(periodic).toBeLessThan(Date.now() + 7 * 60 * 60 * 1000);
    });

    it('deletes expired history and protected-request rows on its own run', async () => {
      const tablesDb = new DatabaseSync(':memory:');
      const recorder: FakeDoStateRecorder = { statements: [], alarms: [] };
      const tablesState = createFakeDoState(tablesDb, recorder);
      const tablesStore = new KiloMcpOAuthStore(tablesState as never, {} as never);
      await tablesState.whenReady();
      await tablesStore.rememberRefreshToken(
        'table-row',
        { userId: 'u', grantId: 'g' },
        EXPIRED,
        null
      );
      tablesDb
        .prepare(
          `INSERT INTO mcp_protected_requests
             (id, session_id, kilo_user_id, client_id, path, kind, status, created_at, expires_at)
           VALUES ('pr-row', 's', 'u', 'c', '/x', 'admin', 'pending', ?, ?)`
        )
        .run(EXPIRED, EXPIRED);
      recorder.alarms.length = 0;

      await tablesStore.alarm();

      expect(
        tablesDb.prepare('SELECT count(*) AS n FROM oauth_refresh_token_history').get()?.n
      ).toBe(0);
      expect(tablesDb.prepare('SELECT count(*) AS n FROM mcp_protected_requests').get()?.n).toBe(0);
    });

    it('sets an alarm on each run', async () => {
      const alarmDb = new DatabaseSync(':memory:');
      const recorder: FakeDoStateRecorder = { statements: [], alarms: [] };
      const alarmState = createFakeDoState(alarmDb, recorder);
      const alarmStore = new KiloMcpOAuthStore(alarmState as never, {} as never);
      await alarmState.whenReady();
      recorder.alarms.length = 0;

      await alarmStore.alarm();
      expect(recorder.alarms).toHaveLength(1);
      const periodic = recorder.alarms[0];
      expect(periodic).toBeGreaterThan(Date.now() + 5 * 60 * 60 * 1000);
      expect(periodic).toBeLessThan(Date.now() + 7 * 60 * 60 * 1000);

      alarmDb.exec('DROP TABLE oauth_pending_authorizations');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(alarmStore.alarm()).resolves.toBeUndefined();
        await expect(alarmStore.alarm()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('[kilo-mcp] oauth store housekeeping incomplete')
        );
      } finally {
        warn.mockRestore();
      }
      expect(recorder.alarms).toHaveLength(3);
      const early = recorder.alarms[2];
      expect(early).toBeGreaterThan(Date.now() + 4 * 60 * 1000);
      expect(early).toBeLessThan(Date.now() + 6 * 60 * 1000);
    });
  });
});

describe('production token routing (real provider + DO SQLite)', () => {
  async function harness() {
    const db = new DatabaseSync(':memory:');
    // A `KVNamespace` fake that honours the write options the provider passes,
    // against the same clock the provider reads. Without this an entry the
    // provider asked to expire is still served, and a lifetime assertion passes
    // vacuously. `expirationTtl` is a relative number of seconds;
    // `expiration` is an absolute epoch second (`saveGrantWithTTL`).
    type FakeKvEntry = { value: string; expiresAtMs: number | null };
    const kv = new Map<string, FakeKvEntry>();
    const isExpired = (entry: FakeKvEntry) =>
      entry.expiresAtMs !== null && Date.now() >= entry.expiresAtMs;
    const context = createFakeDoState(db);
    let store: InstanceType<typeof KiloMcpOAuthStore>;
    const getByName = vi.fn(() => store);
    const env = {
      WEB_BASE_URL: 'https://app.kilo.ai',
      KILO_MCP_OAUTH_STORE: { getByName },
      OAUTH_KV: {
        get: async (key: string, options?: { type?: string }) => {
          const entry = kv.get(key);
          if (!entry) return null;
          if (isExpired(entry)) {
            kv.delete(key);
            return null;
          }
          return options?.type === 'json' ? JSON.parse(entry.value) : entry.value;
        },
        put: async (
          key: string,
          value: string,
          options?: { expirationTtl?: number; expiration?: number }
        ) => {
          const expiresAtMs =
            options?.expirationTtl !== undefined
              ? Date.now() + options.expirationTtl * 1000
              : options?.expiration !== undefined
                ? options.expiration * 1000
                : null;
          kv.set(key, { value, expiresAtMs });
        },
        delete: async (key: string) => {
          kv.delete(key);
        },
        list: async ({ prefix }: { prefix: string }) => ({
          keys: [...kv.entries()]
            .filter(([key, entry]) => key.startsWith(prefix) && !isExpired(entry))
            .map(([name]) => ({ name })),
          list_complete: true,
        }),
      },
    } as unknown as Env;
    store = new KiloMcpOAuthStore(context as unknown as DurableObjectState, env);
    const providerOptions: OAuthProviderOptions<Env> = {
      apiRoute: '/mcp',
      apiHandler: { fetch: async () => Response.json({}) },
      defaultHandler: { fetch: async () => new Response('Not found', { status: 404 }) },
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      scopesSupported: ['mcp'],
    };
    const helpers = getOAuthApi(providerOptions, env);
    // DCR is not served: the Worker answers `/register` with 404 and UTS owns
    // authorization. Seed the client through the provider API of the SAME
    // options `src/index.ts` ships, so the record's lifetime is the one the
    // Worker writes.
    const client = await getOAuthApi(shippedProviderOptions, env).createClient({
      redirectUris: ['https://client.test/cb'],
    });
    const verifier = 'v'.repeat(43);
    const challenge = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
    ).toString('base64url');
    const { redirectTo } = await helpers.completeAuthorization({
      request: {
        clientId: client.clientId,
        redirectUri: 'https://client.test/cb',
        responseType: 'code',
        scope: ['mcp'],
        state: 'state',
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        resource: 'https://kilo-mcp.test/mcp',
      },
      userId: 'user',
      scope: ['mcp'],
      metadata: {},
      props: {
        kiloUserId: 'user',
        kiloToken: 'kilo-token',
        organizationId: null,
        clientId: client.clientId,
      },
    });
    const postForm = (body: URLSearchParams) =>
      worker.fetch(
        new Request('https://kilo-mcp.test/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        }),
        env,
        context as unknown as ExecutionContext
      );
    const post = (body: Record<string, string>) =>
      postForm(
        new URLSearchParams({
          client_id: client.clientId,
          ...(client.clientSecret !== undefined && { client_secret: client.clientSecret }),
          ...body,
        })
      );
    const exchange = (code: string) =>
      post({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: 'https://client.test/cb',
      });
    const exchanged = await exchange(new URL(redirectTo).searchParams.get('code') ?? '');
    expect(exchanged.status).toBe(200);
    const initial = (await exchanged.json()) as { refresh_token: string; access_token: string };
    const refresh = (token: string) => post({ grant_type: 'refresh_token', refresh_token: token });
    /**
     * Drive the REAL browser consent flow (`/authorize` -> `/authorize/status`
     * -> `/authorize/org`) so the completion path's client-record renewal runs,
     * and return the authorization code the client would exchange. Only the
     * apps/web device-auth pairing calls are stubbed, on the global fetch the
     * consent deps fall back to when no `fetchImpl` is injected.
     */
    const signIn = async (): Promise<string> => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith('/api/device-auth/codes')) {
            return Response.json({
              code: 'PAIR-1',
              user_code: 'SHOW-CODE',
              requestingClient: {
                clientId: client.clientId,
                clientName: 'Test Client',
                redirectOrigin: 'https://client.test',
              },
            });
          }
          if (url.endsWith('/api/device-auth/codes/PAIR-1')) {
            return Response.json({
              status: 'approved',
              token: 'kilo-token-2',
              userId: 'user-2',
              requestingClient: {
                clientId: client.clientId,
                clientName: 'Test Client',
                redirectOrigin: 'https://client.test',
              },
              clientConfirmed: true,
            });
          }
          throw new Error(`unexpected fetch during the consent flow: ${url}`);
        })
      );
      const url = new URL('https://kilo-mcp.test/authorize');
      url.searchParams.set('client_id', client.clientId);
      url.searchParams.set('redirect_uri', 'https://client.test/cb');
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('scope', 'mcp');
      url.searchParams.set('state', 'state');
      url.searchParams.set('resource', 'https://kilo-mcp.test/mcp');
      const page = await worker.fetch(
        new Request(url),
        env,
        context as unknown as ExecutionContext
      );
      expect(page.status).toBe(200);
      // The pending record the consent page just created carries its own id
      // and the flow token the page set as the binding cookie.
      const row = db
        .prepare(
          'SELECT id, flow_token FROM oauth_pending_authorizations ORDER BY created_at DESC LIMIT 1'
        )
        .get() as { id: string; flow_token: string } | undefined;
      const id = row?.id ?? '';
      const cookie = `kilo_mcp_flow_${id}=${row?.flow_token ?? ''}`;
      const status = await worker.fetch(
        new Request(`https://kilo-mcp.test/authorize/status?id=${encodeURIComponent(id)}`, {
          headers: { Cookie: cookie },
        }),
        env,
        context as unknown as ExecutionContext
      );
      expect(status.status).toBe(200);
      const chosen = await worker.fetch(
        new Request(`https://kilo-mcp.test/authorize/org?id=${encodeURIComponent(id)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
          body: new URLSearchParams({ organization_id: 'personal' }),
        }),
        env,
        context as unknown as ExecutionContext
      );
      expect(chosen.status).toBe(302);
      const code = new URL(chosen.headers.get('Location') as string).searchParams.get('code');
      if (!code) throw new Error('the consent flow returned no authorization code');
      return code;
    };
    return {
      db,
      env,
      getByName,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      initial,
      refresh,
      exchange,
      signIn,
      postForm,
      fetchToken: (request: Request) =>
        worker.fetch(request, env, context as unknown as ExecutionContext),
      recreate: () => {
        store = new KiloMcpOAuthStore(context as unknown as DurableObjectState, env);
      },
      mcp: (access: string) =>
        worker.fetch(
          new Request('https://kilo-mcp.test/mcp', {
            method: 'POST',
            headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
          }),
          env,
          context as unknown as ExecutionContext
        ),
    };
  }

  it('serializes concurrent refreshes and accepts the second use of the token', async () => {
    const h = await harness();
    try {
      const responses = await Promise.all([
        h.refresh(h.initial.refresh_token),
        h.refresh(h.initial.refresh_token),
      ]);
      // Two clients refreshing at once is what the provider tolerates: the
      // second request presents the token the first rotated away from.
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      const newest = (await responses[0]!.json()) as {
        refresh_token: string;
        access_token: string;
      };
      // The library keeps only the latest token and the one it replaced, so the
      // token the first response issued is already unrecognised by both.
      expect((await h.refresh(newest.refresh_token)).status).toBe(400);
      expect((await h.mcp(newest.access_token)).status).toBe(401);
      expect((await h.mcp(h.initial.access_token)).status).toBe(401);
      expect(h.getByName).toHaveBeenCalledWith('kilo-mcp-oauth');
    } finally {
      h.db.close();
    }
  });

  it('forged public parts cannot revoke; successive rotations work and historic replay revokes after restart', async () => {
    const h = await harness();
    try {
      const [user, grant] = h.initial.refresh_token.split(':');
      const forged = await h.refresh(`${user}:${grant}:forged`);
      expect(forged.status).toBe(400);
      expect(await forged.json()).toMatchObject({
        error: 'invalid_grant',
        error_description: 'Invalid refresh token',
      });
      expect((await h.mcp(h.initial.access_token)).status).toBe(200);
      const secondResponse = await h.refresh(h.initial.refresh_token);
      expect(secondResponse.status).toBe(200);
      const second = (await secondResponse.json()) as { refresh_token: string };
      h.recreate();
      const thirdResponse = await h.refresh(second.refresh_token);
      expect(thirdResponse.status).toBe(200);
      const third = (await thirdResponse.json()) as { refresh_token: string; access_token: string };
      expect((await h.refresh(h.initial.refresh_token)).status).toBe(400);
      expect((await h.refresh(third.refresh_token)).status).toBe(400);
      expect((await h.mcp(third.access_token)).status).toBe(401);
    } finally {
      h.db.close();
    }
  });

  it('forgets a revoked grant’s history instead of keeping it for the history TTL', async () => {
    const h = await harness();
    try {
      const [, grantId] = h.initial.refresh_token.split(':');
      const historyRows = () =>
        h.db
          .prepare(
            'SELECT token_hash FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ?'
          )
          .all('user', grantId ?? '') as Array<{ token_hash: string }>;
      expect((await h.refresh(h.initial.refresh_token)).status).toBe(200);
      expect(historyRows()).toHaveLength(2);

      // Two rotations later the original token is older than the previous one,
      // which is the guard's revoke path: the grant dies, so its hashes can
      // never authenticate another replay and must not sit in the single global
      // DO until the TTL would remove them.
      const second = (await (await h.refresh(h.initial.refresh_token)).json()) as {
        refresh_token: string;
      };
      expect((await h.refresh(second.refresh_token)).status).toBe(200);
      const replay = await h.refresh(h.initial.refresh_token);
      expect(replay.status).toBe(400);
      expect(await replay.json()).toMatchObject({
        error: 'invalid_grant',
        error_description: 'Refresh token reuse detected; the grant has been revoked.',
      });
      expect(historyRows()).toHaveLength(0);
    } finally {
      h.db.close();
    }
  });

  describe('session lifetime (one sign-in per month)', () => {
    /** Day 0: the instant the authorization code is exchanged for a grant. */
    const SESSION_START_MS = Date.UTC(2026, 0, 1, 12);
    const atDay = (day: number) => SESSION_START_MS + day * 24 * 60 * 60 * 1000;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(SESSION_START_MS);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('continues a live session late in the month', async () => {
      const h = await harness();
      try {
        // Day 29 is the last full day inside the one-month bound and well past
        // the two-week floor the request names.
        vi.setSystemTime(atDay(29));
        const refreshed = await h.refresh(h.initial.refresh_token);
        expect(refreshed.status).toBe(200);
        const rotated = (await refreshed.json()) as {
          access_token: string;
          refresh_token: string;
          expires_in: number;
        };
        // The wire contract the client keeps using, silently.
        expect(rotated.expires_in).toBe(3600);
        expect((await h.mcp(rotated.access_token)).status).toBe(200);
        // An hourly access token dying is not the session dying.
        expect((await h.mcp(h.initial.access_token)).status).toBe(401);
      } finally {
        h.db.close();
      }
    });

    it('keeps the DCR record past the grant bound, so a lapsed session is invalid_grant not invalid_client', async () => {
      const h = await harness();
      try {
        // The DCR record is looked up before the grant. Were it to expire with
        // the grant, day 31 would be `401 invalid_client`; the session+margin
        // record keeps it a re-authorizable `invalid_grant`.
        vi.setSystemTime(atDay(31));
        const lapsed = await h.refresh(h.initial.refresh_token);
        expect(lapsed.status).toBe(400);
        expect(await lapsed.json()).toMatchObject({ error: 'invalid_grant' });
      } finally {
        h.db.close();
      }
    });

    it('ends the session at the one-month bound instead of renewing it forever', async () => {
      const h = await harness();
      try {
        vi.setSystemTime(atDay(29));
        const refreshed = await h.refresh(h.initial.refresh_token);
        expect(refreshed.status).toBe(200);
        const rotated = (await refreshed.json()) as { access_token: string; refresh_token: string };
        expect((await h.mcp(rotated.access_token)).status).toBe(200);

        vi.setSystemTime(atDay(31));
        const lapsed = await h.refresh(rotated.refresh_token);
        expect(lapsed.status).toBe(400);
        // Only the OAuth error is contractual: the grant's KV expiration may
        // report "Grant not found" rather than "Refresh token has expired".
        expect(await lapsed.json()).toMatchObject({ error: 'invalid_grant' });
        // The MCP surface answers with the bearer challenge, so the client
        // re-runs the authorization-code exchange instead of retrying.
        const refused = await h.mcp(rotated.access_token);
        expect(refused.status).toBe(401);
        expect(refused.headers.get('WWW-Authenticate')).toContain('Bearer');
      } finally {
        h.db.close();
      }
    });
  });

  describe('bounded refresh-history memory (one global DO)', () => {
    /** Day 0: the second the grant is minted by `harness`. */
    const SESSION_START_MS = Date.UTC(2026, 0, 1, 12);
    const atSecond = (second: number) => SESSION_START_MS + second * 1000;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(SESSION_START_MS);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('keeps only the newest 8 hashes and still refuses a replay after pruning', async () => {
      const h = await harness();
      try {
        const [, grantId] = h.initial.refresh_token.split(':');
        const issued = [h.initial.refresh_token];
        for (let i = 1; i <= 20; i++) {
          // A real rotation lands milliseconds apart; step the clock a second
          // so the prune order is the order the tokens were issued.
          vi.setSystemTime(atSecond(i));
          const response = await h.refresh(issued[i - 1]!);
          expect(response.status).toBe(200);
          issued.push(((await response.json()) as { refresh_token: string }).refresh_token);
        }

        const rows = h.db
          .prepare(
            'SELECT token_hash, current, previous FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ? ORDER BY expires_at DESC, rowid DESC'
          )
          .all('user', grantId) as Array<{
          token_hash: string;
          current: number;
          previous: number;
        }>;
        const hashes = await Promise.all(issued.map(token => hashRefreshToken(token)));
        // (i) A month of rotations cannot grow the single global DO without bound.
        expect(rows).toHaveLength(8);
        // (ii) Both tokens the provider still accepts survive with right flags.
        expect(rows[0]).toEqual({ token_hash: hashes[20], current: 1, previous: 0 });
        expect(rows[1]).toEqual({ token_hash: hashes[19], current: 0, previous: 1 });
        expect(rows.slice(2).every(row => row.current === 0 && row.previous === 0)).toBe(true);

        // (iii) A pruned hash is no longer matched by the guard, so the replay
        // reaches the provider and is refused there — and the grant stays alive
        // for the token the client actually holds.
        vi.setSystemTime(atSecond(21));
        const replay = await h.refresh(issued[0]!);
        expect(replay.status).toBe(400);
        expect(await replay.json()).toMatchObject({
          error: 'invalid_grant',
          error_description: 'Invalid refresh token',
        });

        // (iv) The token the provider rotated away from last is still accepted,
        // after pruning, and the rotation it performs succeeds.
        vi.setSystemTime(atSecond(22));
        const previous = await h.refresh(issued[19]!);
        expect(previous.status).toBe(200);
        const rotated = (await previous.json()) as { access_token: string };
        expect((await h.mcp(rotated.access_token)).status).toBe(200);

        // (v) That acceptance leaves issued[20] as neither current nor previous,
        // so a replay of it is the case the provider refuses: the guard revokes.
        vi.setSystemTime(atSecond(23));
        const stale = await h.refresh(issued[20]!);
        expect(stale.status).toBe(400);
        expect(await stale.json()).toMatchObject({
          error: 'invalid_grant',
          error_description: 'Refresh token reuse detected; the grant has been revoked.',
        });
      } finally {
        h.db.close();
      }
    });
  });

  describe('token request handling (real provider + DO SQLite)', () => {
    const deferred = () => {
      let resolve = () => {};
      const promise = new Promise<void>(settle => {
        resolve = settle;
      });
      return { promise, resolve };
    };

    const endlessBody = (chunkSize: number): ReadableStream<Uint8Array> => {
      let pulled = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 1) return new Promise<void>(() => {});
          pulled += 1;
          controller.enqueue(new Uint8Array(chunkSize).fill(0x61));
        },
      });
    };

    const streamed = (body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
      new Request('https://kilo-mcp.test/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
        body,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });

    it('answers 413 and keeps exchange, rotation and bearer use working', async () => {
      const h = await harness();
      try {
        const declared = await h.fetchToken(
          streamed(endlessBody(4096), {
            'Content-Length': String(TOKEN_REQUEST_MAX_BYTES + 1),
          })
        );
        expect(declared.status).toBe(413);
        expect(await declared.json()).toEqual({
          error: 'invalid_request',
          error_description: `Request body must be at most ${TOKEN_REQUEST_MAX_BYTES} bytes.`,
        });

        const streamedPast = await h.fetchToken(streamed(endlessBody(TOKEN_REQUEST_MAX_BYTES + 1)));
        expect(streamedPast.status).toBe(413);

        const refreshed = await h.refresh(h.initial.refresh_token);
        expect(refreshed.status).toBe(200);
        const rotated = (await refreshed.json()) as {
          refresh_token: string;
          access_token: string;
        };
        expect((await h.mcp(rotated.access_token)).status).toBe(200);
        expect((await h.refresh(rotated.refresh_token)).status).toBe(200);
      } finally {
        h.db.close();
      }
    });

    it('rotates a refresh carrying extension parameters and repeated resources', async () => {
      const h = await harness();
      try {
        const form = (token: string) => {
          const params = new URLSearchParams();
          params.set('client_id', h.clientId);
          if (h.clientSecret !== undefined) params.set('client_secret', h.clientSecret);
          params.set('grant_type', 'refresh_token');
          params.set('refresh_token', token);
          params.append('resource', 'https://kilo-mcp.test/mcp');
          params.append('resource', 'https://kilo-mcp.test/mcp');
          params.set('scope', 'mcp');
          params.set('unknown_extension', 'value');
          return params;
        };
        const rotated = await h.postForm(form(h.initial.refresh_token));
        expect(rotated.status).toBe(200);
        const next = (await rotated.json()) as { refresh_token: string; access_token: string };
        expect((await h.mcp(next.access_token)).status).toBe(200);

        // One more rotation leaves the initial token older than the previous
        // one, which is the replay the guard revokes.
        const advanced = await h.postForm(form(next.refresh_token));
        expect(advanced.status).toBe(200);

        const replay = await h.postForm(form(h.initial.refresh_token));
        expect(replay.status).toBe(400);
        expect(await replay.json()).toMatchObject({
          error: 'invalid_grant',
          error_description: 'Refresh token reuse detected; the grant has been revoked.',
        });
        expect((await h.postForm(form(next.refresh_token))).status).toBe(400);
      } finally {
        h.db.close();
      }
    });

    it('completes a real refresh after other requests are served', async () => {
      const h = await harness();
      try {
        const arriving = deferred();
        const slow = h.fetchToken(
          streamed(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                await arriving.promise;
                controller.enqueue(new TextEncoder().encode('grant_type=refresh_token'));
                controller.close();
              },
            })
          )
        );
        const refreshed = await h.refresh(h.initial.refresh_token);
        expect(refreshed.status).toBe(200);
        const rotated = (await refreshed.json()) as { access_token: string };
        expect((await h.mcp(rotated.access_token)).status).toBe(200);
        arriving.resolve();
        expect((await slow).status).toBeGreaterThanOrEqual(400);
      } finally {
        h.db.close();
      }
    });
  });
});

describe('native retry safety (marked RPCs under a lost acknowledgement)', () => {
  /** Every table the store's migrations create; a replay must leave all of them alone. */
  const TABLES = [
    '__drizzle_migrations',
    'oauth_pending_authorizations',
    'oauth_refresh_token_history',
    'mcp_admin_authenticators',
    'mcp_protected_requests',
  ];
  const WRITE_STATEMENT =
    /\b(insert|update|delete|create|drop|alter|pragma|begin|commit|rollback)\b/i;

  let db: DatabaseSync;
  let recorder: FakeDoStateRecorder;
  let store: InstanceType<typeof KiloMcpOAuthStore>;

  const snapshot = () =>
    TABLES.map(table => ({
      table,
      rows: db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    }));

  const authRequest = {
    responseType: 'code',
    clientId: 'c-retry',
    redirectUri: 'https://a.test/cb',
    scope: ['mcp'],
    state: 'st-retry',
    codeChallenge: 'challenge-value-000000000000000000000000000000',
    codeChallengeMethod: 'S256',
    resource: 'https://mcp.test/mcp',
  };

  beforeEach(async () => {
    db = new DatabaseSync(':memory:');
    recorder = { statements: [], alarms: [] };
    const state = createFakeDoState(db, recorder);
    store = new KiloMcpOAuthStore(state as never, {} as never);
    await state.whenReady();
  });

  afterEach(() => {
    db.close();
  });

  it('marks the three read RPCs on the deployed store class', () => {
    // The wrangler binding is this subclass (src/index.ts); the marks sit on
    // the base prototype functions it inherits, so read them through it.
    for (const method of [
      KiloMcpOAuthStore.prototype.getPendingAuthorization,
      KiloMcpOAuthStore.prototype.peekProtectedRequest,
      KiloMcpOAuthStore.prototype.getRefreshToken,
    ]) {
      expect(isRetryable(method)).toBe(true);
    }
  });

  it('answers repeated marked reads identically and writes nothing', async () => {
    await store.createPendingAuthorization({
      id: 'pa-retry',
      authRequest,
      deviceAuthCode: 'PAIR-RETRY',
      userCode: 'SHOW-RETRY',
      flowToken: 'flow-retry',
      createdAt: NOW,
      expiresAt: LATER,
    });
    const hash = await hashRefreshToken('u:g:retry');
    await store.rememberRefreshToken(hash, { userId: 'u', grantId: 'g' }, LATER, null);
    const { secret } = await store.ensureAuthenticator('admin-retry', NOW);
    expect(
      await store.confirmAuthenticator('admin-retry', await totpCode(secret, Date.parse(NOW)), NOW)
    ).toBe(true);
    const request = await store.createProtectedRequest({
      sessionId: 'session-retry',
      kiloUserId: 'admin-retry',
      clientId: 'client-retry',
      path: 'organizations.admin.list',
      kind: 'admin',
      inputJson: '{"limit":10}',
      nowIso: NOW,
    });

    const before = snapshot();
    recorder.statements.length = 0;
    recorder.alarms.length = 0;

    const readAll = async () => ({
      pending: await store.getPendingAuthorization('pa-retry'),
      refresh: await store.getRefreshToken(hash, NOW),
      peek: await store.peekProtectedRequest(request.id, 'session-retry', NOW),
    });
    const first = await readAll();
    expect(first.pending).toMatchObject({ id: 'pa-retry', status: 'pending' });
    expect(first.refresh).toEqual({ userId: 'u', grantId: 'g', current: true, previous: false });
    expect(first.peek).toEqual({ status: 'pending' });

    // A duplicate delivery issues the same SELECTs and returns the same rows.
    expect(await readAll()).toEqual(first);
    expect(snapshot()).toEqual(before);
    expect(recorder.alarms).toEqual([]);
    expect(recorder.statements.some(s => WRITE_STATEMENT.test(s.query))).toBe(false);
  });

  it('claims a protected request once, so a replayed verifyOtpAndClaim cannot run it again', async () => {
    const { secret } = await store.ensureAuthenticator('admin-claim', NOW);
    const code = await totpCode(secret, Date.parse(NOW));
    expect(await store.confirmAuthenticator('admin-claim', code, NOW)).toBe(true);
    const request = await store.createProtectedRequest({
      sessionId: 'session-claim',
      kiloUserId: 'admin-claim',
      clientId: 'client-claim',
      path: 'organizations.admin.list',
      kind: 'admin',
      inputJson: '{"limit":10}',
      nowIso: NOW,
    });
    const claim = () =>
      store.verifyOtpAndClaim({
        id: request.id,
        sessionId: 'session-claim',
        kiloUserId: 'admin-claim',
        code,
        nowIso: NOW,
      });

    expect(await claim()).toEqual({
      status: 'ok',
      path: 'organizations.admin.list',
      inputJson: '{"limit":10}',
    });
    // The duplicate delivery must not run the guarded call a second time.
    expect(await claim()).toEqual({ status: 'not_pending' });
    expect(
      db.prepare('SELECT status FROM mcp_protected_requests WHERE id = ?').get(request.id)
    ).toEqual({ status: 'used' });
  });

  it('leaves the one-shot claim unmarked', () => {
    expect(isRetryable(KiloMcpOAuthStore.prototype.verifyOtpAndClaim)).toBe(false);
  });
});
