/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOAuthApi, type OAuthProviderOptions } from '@cloudflare/workers-oauth-provider';
import backfillPreviousRefreshTokenSql from '../../drizzle/0013_backfill_previous_refresh_token.sql';
import refreshTokenRoleSql from '../../drizzle/0016_refresh_token_role.sql';
import { hashRefreshToken, TOKEN_REQUEST_MAX_BYTES } from '../oauth/refresh-reuse';
import { createFakeDoState, type FakeDoStateRecorder } from '../test-support/fake-do-state';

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

const NOW = '2026-09-09T12:00:00.000Z';
const LATER = '2026-09-09T12:05:00.000Z';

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
        role: 'superseded',
      });
      expect(await recreated.getRefreshToken(second, NOW)).toEqual({
        userId: 'u',
        grantId: 'g',
        role: 'current',
      });
      expect(await recreated.getRefreshToken(other, NOW)).toEqual({
        userId: 'u',
        grantId: 'other',
        role: 'current',
      });
      expect(await recreated.getRefreshToken('u:g:second', NOW)).toBeNull();
      expect(await recreated.getRefreshToken(second, LATER)).toBeNull();
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse('2026-09-09T12:06:00.000Z'));
        await recreated.alarm();
      } finally {
        vi.useRealTimers();
      }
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
          'SELECT token_hash, current, previous, role FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ? ORDER BY expires_at DESC, rowid DESC'
        )
        .all('u', 'rotating') as Array<{
        token_hash: string;
        current: number;
        previous: number;
        role: string | null;
      }>;
      expect(rows).toHaveLength(8);
      expect(rows[0]).toEqual({
        token_hash: hashes[9],
        current: 1,
        previous: 0,
        role: 'current',
      });
      expect(rows[1]).toEqual({
        token_hash: hashes[8],
        current: 0,
        previous: 1,
        role: 'previous',
      });
      expect(
        rows
          .slice(2)
          .every(row => row.current === 0 && row.previous === 0 && row.role === 'superseded')
      ).toBe(true);

      expect(await store.getRefreshToken(hashes[9]!, NOW)).toEqual({
        userId: 'u',
        grantId: 'rotating',
        role: 'current',
      });
      expect(await store.getRefreshToken(hashes[8]!, NOW)).toEqual({
        userId: 'u',
        grantId: 'rotating',
        role: 'previous',
      });
      expect(await store.getRefreshToken(hashes[0]!, NOW)).toBeNull();
    });

    it('retains pre-wrapper rows while rotating bounded wrapped history', async () => {
      const grant = { userId: 'u', grantId: 'legacy-retained' };
      db.prepare(
        'INSERT INTO oauth_refresh_token_history (token_hash, user_id, grant_id, current, previous, role, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('legacy-row', 'u', 'legacy-retained', 1, 0, 'current', LATER);
      await store.rememberRefreshToken('wrapped-0', grant, LATER, 'legacy-row');
      for (let index = 1; index <= 10; index++) {
        await store.rememberRefreshToken(
          `wrapped-${index}`,
          grant,
          LATER,
          index === 1 ? 'wrapped-0' : `wrapped-${index - 1}`
        );
      }
      const rows = db
        .prepare(
          'SELECT token_hash, legacy FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ? ORDER BY expires_at DESC, rowid DESC'
        )
        .all('u', 'legacy-retained') as Array<{ token_hash: string; legacy: number }>;
      expect(rows.map(row => row.token_hash)).toContain('legacy-row');
      expect(rows.map(row => row.token_hash)).not.toContain('wrapped-0');
      expect(rows.find(row => row.token_hash === 'legacy-row')?.legacy).toBe(1);
      expect(rows.filter(row => row.legacy === 0)).toHaveLength(8);
      expect(await store.getRefreshToken('legacy-row', NOW)).toEqual({
        userId: 'u',
        grantId: 'legacy-retained',
        role: 'superseded',
      });
      expect(await store.getRefreshToken('wrapped-0', NOW)).toBeNull();
    });

    it('bounds every history row of a grant by the earliest stored expiry', async () => {
      const grant = { userId: 'u', grantId: 'bounded-rows' };
      const late = '2026-09-09T12:10:00.000Z';
      db.prepare(
        'INSERT INTO oauth_refresh_token_history (token_hash, user_id, grant_id, current, previous, role, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('older-row', 'u', 'bounded-rows', 1, 0, 'current', LATER);
      db.prepare(
        'INSERT INTO oauth_refresh_token_history (token_hash, user_id, grant_id, current, previous, role, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('later-row', 'u', 'bounded-rows', 0, 0, 'superseded', late);
      await store.rememberRefreshToken('new-row', grant, late, 'older-row');
      const rows = db
        .prepare(
          'SELECT token_hash, expires_at FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ?'
        )
        .all('u', 'bounded-rows') as Array<{ token_hash: string; expires_at: string }>;
      expect(rows).toHaveLength(3);
      expect(rows.every(row => row.expires_at === LATER)).toBe(true);
      expect(await store.hasActiveRefreshTokens(grant, NOW)).toBe(true);
      expect(await store.hasActiveRefreshTokens(grant, '2026-09-09T12:06:00.000Z')).toBe(false);
      expect(await store.getRefreshToken('new-row', '2026-09-09T12:06:00.000Z')).toBeNull();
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
        role: 'current',
      });
      expect(await store.getRefreshToken('tied-8', NOW)).toEqual({
        userId: 'u',
        grantId: 'tied',
        role: 'superseded',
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
        role: 'current',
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

    it('adds the nullable role column in the additive migration and backfills legacy rows once', async () => {
      const legacy = new DatabaseSync(':memory:');
      try {
        legacy.exec(`
          CREATE TABLE oauth_refresh_token_history (
            token_hash text PRIMARY KEY NOT NULL,
            user_id text NOT NULL,
            grant_id text NOT NULL,
            current integer NOT NULL,
            previous integer NOT NULL DEFAULT false,
            expires_at text NOT NULL
          );
          CREATE INDEX idx_oauth_refresh_token_grant
            ON oauth_refresh_token_history (user_id, grant_id);
        `);
        const insertLegacy = legacy.prepare(
          'INSERT INTO oauth_refresh_token_history (token_hash, user_id, grant_id, current, previous, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
        );
        insertLegacy.run('legacy-current', 'u', 'g', 1, 0, LATER);
        insertLegacy.run('legacy-both', 'u', 'g', 1, 1, LATER);
        insertLegacy.run('legacy-previous', 'u', 'g', 0, 1, LATER);
        insertLegacy.run('legacy-superseded', 'u', 'g', 0, 0, LATER);

        legacy.exec(refreshTokenRoleSql);

        // The migration is expand-only: it adds the nullable column, leaving
        // data convergence to store startup.
        const expandedRows = legacy
          .prepare('SELECT token_hash, role FROM oauth_refresh_token_history ORDER BY token_hash')
          .all() as Array<{ token_hash: string; role: string | null }>;
        expect(expandedRows).toEqual([
          { token_hash: 'legacy-both', role: null },
          { token_hash: 'legacy-current', role: null },
          { token_hash: 'legacy-previous', role: null },
          { token_hash: 'legacy-superseded', role: null },
        ]);
      } finally {
        legacy.close();
      }

      const upgraded = new DatabaseSync(':memory:');
      try {
        const initState = createFakeDoState(upgraded);
        new KiloMcpOAuthStore(initState as never, {} as never);
        await initState.whenReady();

        const insert = upgraded.prepare(
          'INSERT INTO oauth_refresh_token_history (token_hash, user_id, grant_id, current, previous, role, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        insert.run('legacy-current', 'u', 'g', 1, 0, null, LATER);
        insert.run('legacy-both', 'u', 'g', 1, 1, null, LATER);
        insert.run('legacy-previous', 'u', 'g', 0, 1, null, LATER);
        insert.run('legacy-superseded', 'u', 'g', 0, 0, null, LATER);
        insert.run('already-canonical', 'u', 'g', 1, 1, 'superseded', LATER);

        // Shared DO storage persists across cold starts, as it does in production.
        const storage = new Map<string, unknown>();
        const startupRecorder: FakeDoStateRecorder = { statements: [], alarms: [] };
        const startupState = createFakeDoState(upgraded, startupRecorder, storage);
        const started = new KiloMcpOAuthStore(startupState as never, {} as never);
        await startupState.whenReady();

        // The first startup fills only null roles and records the one-time guard.
        expect(
          startupRecorder.statements.some(statement => /^\s*update\b/i.test(statement.query))
        ).toBe(true);
        const rows = upgraded
          .prepare('SELECT token_hash, role FROM oauth_refresh_token_history ORDER BY token_hash')
          .all() as Array<{ token_hash: string; role: string | null }>;
        expect(rows).toEqual([
          { token_hash: 'already-canonical', role: 'superseded' },
          { token_hash: 'legacy-both', role: 'current' },
          { token_hash: 'legacy-current', role: 'current' },
          { token_hash: 'legacy-previous', role: 'previous' },
          { token_hash: 'legacy-superseded', role: 'superseded' },
        ]);
        expect(await started.getRefreshToken('legacy-both', NOW)).toEqual({
          userId: 'u',
          grantId: 'g',
          role: 'current',
        });
        expect(await started.getRefreshToken('already-canonical', NOW)).toEqual({
          userId: 'u',
          grantId: 'g',
          role: 'superseded',
        });

        // A later cold start must not scan the table again. Rows a pre-role
        // writer leaves with a null role still read from the legacy flags.
        insert.run('post-guard-legacy', 'u', 'g', 0, 1, null, LATER);
        const reopenRecorder: FakeDoStateRecorder = { statements: [], alarms: [] };
        const reopenedState = createFakeDoState(upgraded, reopenRecorder, storage);
        const reopened = new KiloMcpOAuthStore(reopenedState as never, {} as never);
        await reopenedState.whenReady();

        expect(
          reopenRecorder.statements.some(statement => /^\s*update\b/i.test(statement.query))
        ).toBe(false);
        expect(
          upgraded
            .prepare('SELECT role FROM oauth_refresh_token_history WHERE token_hash = ?')
            .get('post-guard-legacy')
        ).toEqual({ role: null });
        expect(await reopened.getRefreshToken('post-guard-legacy', NOW)).toEqual({
          userId: 'u',
          grantId: 'g',
          role: 'previous',
        });
      } finally {
        upgraded.close();
      }
    });

    it('lets non-contradictory legacy flags override a stale role after a mixed-version write', async () => {
      const insert = db.prepare(
        'INSERT INTO oauth_refresh_token_history (token_hash, user_id, grant_id, current, previous, role, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      const seeded: Array<[string, number, number, string | null]> = [
        // A pre-role writer superseded this row's flags without clearing its
        // stale `current` role: it must read as superseded so a replay revokes.
        ['stale-current-superseded', 0, 0, 'current'],
        // A pre-role writer made this row the previous token without changing
        // its stale `current` role: the provider still accepts it.
        ['stale-current-previous', 0, 1, 'current'],
        // A pre-role writer made this row current again without clearing its
        // stale `previous` role: it must not be treated as only previous.
        ['stale-previous-current', 1, 0, 'previous'],
        ['stale-previous-superseded', 0, 0, 'previous'],
        ['stale-superseded-previous', 0, 1, 'superseded'],
        ['stale-superseded-current', 1, 0, 'superseded'],
        // Contradictory legacy flags cannot come from a single role; the
        // stored role keeps its precedence.
        ['contradictory-role', 1, 1, 'superseded'],
        ['legacy-current-row', 1, 0, null],
        ['legacy-both-row', 1, 1, null],
        ['legacy-previous-row', 0, 1, null],
        ['legacy-superseded-row', 0, 0, null],
      ];
      for (const [hash, current, previous, role] of seeded) {
        insert.run(hash, 'u', 'roles', current, previous, role, LATER);
      }

      const read = async (hash: string) => (await store.getRefreshToken(hash, NOW))?.role ?? null;
      expect(await read('stale-current-superseded')).toBe('superseded');
      expect(await read('stale-current-previous')).toBe('previous');
      expect(await read('stale-previous-current')).toBe('current');
      expect(await read('stale-previous-superseded')).toBe('superseded');
      expect(await read('stale-superseded-previous')).toBe('previous');
      expect(await read('stale-superseded-current')).toBe('current');
      expect(await read('contradictory-role')).toBe('superseded');
      expect(await read('legacy-current-row')).toBe('current');
      expect(await read('legacy-both-row')).toBe('current');
      expect(await read('legacy-previous-row')).toBe('previous');
      expect(await read('legacy-superseded-row')).toBe('superseded');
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
          role: 'current',
        });
      } finally {
        db.exec('DROP TRIGGER fail_history');
      }
    });
  });

  it('indexes the expiry columns the alarm schedules from', () => {
    const indexNames = (table: string) =>
      (db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>).map(
        row => row.name
      );

    expect(indexNames('oauth_refresh_token_history')).toContain(
      'idx_oauth_refresh_token_history_expires_at'
    );
    expect(indexNames('mcp_protected_requests')).toContain('idx_mcp_protected_requests_expires_at');
  });

  it('drops the dead pending-authorization table and its indexes', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    expect(tables.map(row => row.name)).not.toContain('oauth_pending_authorizations');
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{
      name: string;
    }>;
    expect(indexes.map(row => row.name)).not.toContain(
      'uq_oauth_pending_authorizations_device_auth_code'
    );
    expect(indexes.map(row => row.name)).not.toContain(
      'idx_oauth_pending_authorizations_expires_at'
    );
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
      resourceMetadata: { resource: 'https://kilo-mcp.test/mcp' },
      requiredScopes: ['mcp'],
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
    return {
      db,
      env,
      getByName,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      initial,
      refresh,
      verifyRefreshToken: (token: string) => store.verifyRefreshToken(token),
      exchange,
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

  it('rotates a pre-existing unwrapped refresh token and upgrades it to a signed token', async () => {
    const h = await harness();
    try {
      const verified = await h.verifyRefreshToken(h.initial.refresh_token);
      expect(verified.authenticated).toBe(true);
      if (!verified.authenticated) throw new Error('expected a wrapped refresh token');
      const legacy = verified.token;
      const stored = h.db
        .prepare('SELECT token_hash FROM oauth_refresh_token_history')
        .all() as Array<{ token_hash: string }>;
      expect(stored.map(row => row.token_hash)).toContain(await hashRefreshToken(legacy));
      expect(stored.map(row => row.token_hash)).not.toContain(
        await hashRefreshToken(h.initial.refresh_token)
      );

      const response = await h.refresh(legacy);
      expect(response.status).toBe(200);
      const rotated = (await response.json()) as { refresh_token: string; access_token: string };
      expect(rotated.refresh_token).toContain('.v1.');
      expect(rotated.refresh_token).not.toBe(legacy);
      expect((await h.mcp(rotated.access_token)).status).toBe(200);
      expect((await h.refresh(rotated.refresh_token)).status).toBe(200);
    } finally {
      h.db.close();
    }
  });

  it('still revokes a superseded token when its signature suffix is stripped', async () => {
    const h = await harness();
    try {
      const firstResponse = await h.refresh(h.initial.refresh_token);
      expect(firstResponse.status).toBe(200);
      const first = (await firstResponse.json()) as { refresh_token: string; access_token: string };
      const secondResponse = await h.refresh(first.refresh_token);
      expect(secondResponse.status).toBe(200);
      const second = (await secondResponse.json()) as { access_token: string };
      expect((await h.mcp(second.access_token)).status).toBe(200);

      const separator = h.initial.refresh_token.lastIndexOf('.v1.');
      const stripped = h.initial.refresh_token.slice(0, separator);
      const replay = await h.refresh(stripped);
      expect(replay.status).toBe(400);
      expect(await replay.json()).toEqual({
        error: 'invalid_grant',
        error_description: 'Refresh token reuse detected; the grant has been revoked.',
      });
      expect((await h.mcp(second.access_token)).status).toBe(401);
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
      vi.useFakeTimers({ toFake: ['Date'] });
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
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(SESSION_START_MS);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('keeps only the newest 8 hashes and still refuses a replay after pruning', async () => {
      const h = await harness();
      try {
        const [userId, grantId] = h.initial.refresh_token.split(':');
        const issued = [h.initial.refresh_token];
        const accesses = [h.initial.access_token];
        for (let i = 1; i <= 20; i++) {
          // A real rotation lands milliseconds apart; step the clock a second
          // so the prune order is the order the tokens were issued.
          vi.setSystemTime(atSecond(i));
          const response = await h.refresh(issued[i - 1]!);
          expect(response.status).toBe(200);
          const rotated = (await response.json()) as {
            refresh_token: string;
            access_token: string;
          };
          issued.push(rotated.refresh_token);
          accesses.push(rotated.access_token);
        }
        expect(issued.every(token => token.includes('.v1.'))).toBe(true);

        const rows = h.db
          .prepare(
            'SELECT token_hash, current, previous, role FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ? ORDER BY expires_at DESC, rowid DESC'
          )
          .all('user', grantId) as Array<{
          token_hash: string;
          current: number;
          previous: number;
          role: string | null;
        }>;
        // History is keyed by the raw provider token, never its client wrapper.
        const rawTokens = await Promise.all(
          issued.map(async token => {
            const verified = await h.verifyRefreshToken(token);
            if (!verified.authenticated) throw new Error('expected a wrapped refresh token');
            return verified.token;
          })
        );
        const hashes = await Promise.all(rawTokens.map(token => hashRefreshToken(token)));
        expect(rows.map(row => row.token_hash)).not.toContain(await hashRefreshToken(issued[20]!));
        // (i) A month of rotations cannot grow the single global DO without bound.
        expect(rows).toHaveLength(8);
        expect(rows.map(row => row.token_hash)).toEqual(hashes.slice(13).reverse());
        // (ii) Both tokens the provider still accepts survive with right flags.
        expect(rows[0]).toEqual({
          token_hash: hashes[20],
          current: 1,
          previous: 0,
          role: 'current',
        });
        expect(rows[1]).toEqual({
          token_hash: hashes[19],
          current: 0,
          previous: 1,
          role: 'previous',
        });
        expect(
          rows
            .slice(2)
            .every(row => row.current === 0 && row.previous === 0 && row.role === 'superseded')
        ).toBe(true);

        // (iii) Forged public parts and tampered tags are forwarded and refused
        // by the provider without ending the live grant.
        vi.setSystemTime(atSecond(21));
        const forged = await h.refresh(`${userId}:${grantId}:forged`);
        expect(forged.status).toBe(400);
        expect(await forged.json()).toMatchObject({
          error: 'invalid_grant',
          error_description: 'Invalid refresh token',
        });
        const current = issued[20]!;
        const signatureStart = current.lastIndexOf('.v1.') + 4;
        const tampered =
          current.slice(0, signatureStart) +
          (current[signatureStart] === 'A' ? 'B' : 'A') +
          current.slice(signatureStart + 1);
        const tamperedResponse = await h.refresh(tampered);
        expect(tamperedResponse.status).toBe(400);
        expect(await tamperedResponse.json()).toMatchObject({
          error: 'invalid_grant',
          error_description: 'Invalid refresh token',
        });
        expect((await h.mcp(accesses[20]!)).status).toBe(200);

        // (iv) The token the provider rotated away from last is still accepted,
        // after pruning, and the rotation it performs succeeds.
        vi.setSystemTime(atSecond(22));
        const previous = await h.refresh(issued[19]!);
        expect(previous.status).toBe(200);
        const rotated = (await previous.json()) as { access_token: string; refresh_token: string };
        expect((await h.mcp(rotated.access_token)).status).toBe(200);

        // (v) Replaying the pruned issued token is authenticated by its tag and
        // the grant's live history, so the guard revokes the whole grant rather
        // than forwarding a token only the provider knows is stale.
        vi.setSystemTime(atSecond(23));
        const replay = await h.refresh(issued[0]!);
        expect(replay.status).toBe(400);
        expect(await replay.json()).toEqual({
          error: 'invalid_grant',
          error_description: 'Refresh token reuse detected; the grant has been revoked.',
        });
        const historyCount = () =>
          h.db
            .prepare(
              'SELECT count(*) AS n FROM oauth_refresh_token_history WHERE user_id = ? AND grant_id = ?'
            )
            .get('user', grantId)?.n;
        expect(historyCount()).toBe(0);
        expect((await h.refresh(rotated.refresh_token)).status).toBe(400);
        expect((await h.mcp(rotated.access_token)).status).toBe(401);

        // (vi) A replay after the grant's history is gone forwards again instead
        // of emitting a second reuse revocation.
        vi.setSystemTime(atSecond(24));
        const afterRevoke = await h.refresh(rotated.refresh_token);
        expect(afterRevoke.status).toBe(400);
        const afterRevokeBody = (await afterRevoke.json()) as {
          error?: string;
          error_description?: string;
        };
        expect(afterRevokeBody.error).toBe('invalid_grant');
        expect(afterRevokeBody.error_description).not.toBe(
          'Refresh token reuse detected; the grant has been revoked.'
        );
        expect(historyCount()).toBe(0);
      } finally {
        h.db.close();
      }
    });

    it('recognizes a pruned token after its visible suffix is removed', async () => {
      const h = await harness();
      try {
        const issued = [h.initial.refresh_token];
        for (let i = 1; i <= 20; i++) {
          vi.setSystemTime(atSecond(i));
          const response = await h.refresh(issued[i - 1]!);
          expect(response.status).toBe(200);
          const rotated = (await response.json()) as { refresh_token: string };
          issued.push(rotated.refresh_token);
        }
        const oldest = issued[0]!;
        const separator = oldest.lastIndexOf('.v1.');
        expect(separator).toBeGreaterThan(0);
        const replay = await h.refresh(oldest.slice(0, separator));
        expect(replay.status).toBe(400);
        expect(await replay.json()).toEqual({
          error: 'invalid_grant',
          error_description: 'Refresh token reuse detected; the grant has been revoked.',
        });
        expect((await h.refresh(issued[20]!)).status).toBe(400);
      } finally {
        h.db.close();
      }
    });

    it('bounds rotated history by the original grant deadline', async () => {
      const h = await harness();
      try {
        vi.setSystemTime(atSecond(29 * 24 * 60 * 60));
        let current = h.initial.refresh_token;
        const rotated: string[] = [];
        for (let i = 0; i < 10; i++) {
          const response = await h.refresh(current);
          expect(response.status).toBe(200);
          const body = (await response.json()) as { refresh_token: string };
          rotated.push(body.refresh_token);
          current = body.refresh_token;
        }
        vi.setSystemTime(atSecond(31 * 24 * 60 * 60));
        const replay = await h.refresh(rotated[0]!);
        expect(replay.status).toBe(400);
        const body = (await replay.json()) as { error?: string; error_description?: string };
        expect(body.error).toBe('invalid_grant');
        expect(body.error_description).not.toBe(
          'Refresh token reuse detected; the grant has been revoked.'
        );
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

describe('alarm housekeeping batching', () => {
  let db: DatabaseSync;
  let recorder: FakeDoStateRecorder;
  let state: ReturnType<typeof createFakeDoState>;
  let store: InstanceType<typeof KiloMcpOAuthStore>;

  const PAST = '2026-09-09T11:00:00.000Z';
  const FUTURE = LATER;

  beforeEach(async () => {
    db = new DatabaseSync(':memory:');
    recorder = { statements: [], alarms: [] };
    state = createFakeDoState(db, recorder);
    store = new KiloMcpOAuthStore(state as never, {} as never);
    await state.whenReady();
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  const count = (table: string, where = '', ...params: string[]) =>
    (
      db
        .prepare(`SELECT count(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`)
        .get(...params) as { n: number }
    ).n;

  const seedHistory = (prefix: string, rows: number, expiresAt: string) => {
    const insert = db.prepare(
      'INSERT INTO oauth_refresh_token_history (token_hash, user_id, grant_id, current, previous, expires_at) VALUES (?, ?, ?, 1, 0, ?)'
    );
    db.exec('BEGIN');
    try {
      for (let index = 0; index < rows; index++) {
        insert.run(`${prefix}-${index}`, 'u', `${prefix}-grant`, expiresAt);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const seedRequests = (prefix: string, rows: number, expiresAt: string) => {
    const insert = db.prepare(
      "INSERT INTO mcp_protected_requests (id, session_id, kilo_user_id, client_id, path, kind, input_json, status, attempts, created_at, expires_at) VALUES (?, 's', 'admin', 'c', 'p', 'admin', NULL, 'pending', 0, ?, ?)"
    );
    db.exec('BEGIN');
    try {
      for (let index = 0; index < rows; index++) {
        insert.run(`${prefix}-${index}`, PAST, expiresAt);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const seedAuthenticator = () => {
    db.prepare(
      "INSERT INTO mcp_admin_authenticators (kilo_user_id, secret, verified_at, created_at, updated_at) VALUES ('admin', 'secret', ?, ?, ?)"
    ).run(NOW, NOW, NOW);
  };

  it('deletes expired rows in bounded primary-key batches and arms a continuation alarm', async () => {
    seedHistory('old', 130, PAST);
    seedRequests('old', 70, PAST);
    seedHistory('future', 3, FUTURE);
    seedRequests('future', 2, FUTURE);
    seedAuthenticator();
    recorder.statements.length = 0;
    recorder.alarms.length = 0;

    await store.alarm();

    expect(count('oauth_refresh_token_history', 'expires_at < ?', NOW)).toBe(66);
    expect(count('mcp_protected_requests', 'expires_at < ?', NOW)).toBe(6);
    expect(count('oauth_refresh_token_history', 'expires_at > ?', NOW)).toBe(3);
    expect(count('mcp_protected_requests', 'expires_at > ?', NOW)).toBe(2);
    expect(count('mcp_admin_authenticators')).toBe(1);

    const deletes = recorder.statements.filter(statement => /^\s*delete\b/i.test(statement.query));
    expect(deletes).toHaveLength(2);
    expect(recorder.statements.every(statement => statement.params.length <= 100)).toBe(true);
    expect(deletes.every(statement => statement.params.length <= 64)).toBe(true);
    expect(recorder.alarms.at(-1)).toBe(Date.parse(NOW) + 1000);
  });

  it('drains a multi-batch backlog across continuation alarms and arms the next future expiry', async () => {
    seedHistory('old', 130, PAST);
    seedHistory('future', 1, FUTURE);
    recorder.alarms.length = 0;

    await store.alarm();
    expect(count('oauth_refresh_token_history', 'expires_at < ?', NOW)).toBe(66);
    expect(recorder.alarms.at(-1)).toBe(Date.parse(NOW) + 1000);

    await store.alarm();
    expect(count('oauth_refresh_token_history', 'expires_at < ?', NOW)).toBe(2);
    expect(recorder.alarms.at(-1)).toBe(Date.parse(NOW) + 1000);

    await store.alarm();
    expect(count('oauth_refresh_token_history', 'expires_at < ?', NOW)).toBe(0);
    expect(count('oauth_refresh_token_history', 'expires_at > ?', NOW)).toBe(1);
    expect(recorder.alarms.at(-1)).toBe(Date.parse(FUTURE));
  });

  it('clears the alarm once every expired row is gone and both tables are empty', async () => {
    seedHistory('old', 10, PAST);
    seedRequests('old', 10, PAST);

    await store.alarm();

    expect(count('oauth_refresh_token_history')).toBe(0);
    expect(count('mcp_protected_requests')).toBe(0);
    expect(await state.storage.getAlarm()).toBeNull();
  });

  it('reopening replaces a later or stale stored alarm with the earliest expiry', async () => {
    seedHistory('future', 1, FUTURE);

    await state.storage.setAlarm(Date.parse(FUTURE) + 60 * 60 * 1000);
    new KiloMcpOAuthStore(state as never, {} as never);
    await state.whenReady();
    expect(await state.storage.getAlarm()).toBe(Date.parse(FUTURE));

    await state.storage.setAlarm(Date.parse(NOW) - 6 * 60 * 1000);
    new KiloMcpOAuthStore(state as never, {} as never);
    await state.whenReady();
    expect(await state.storage.getAlarm()).toBe(Date.parse(FUTURE));
  });

  it('reopening preserves a fresh earlier stored alarm instead of delaying it', async () => {
    seedHistory('future', 1, FUTURE);
    const freshEarlier = Date.parse(NOW) - 2_000;
    await state.storage.setAlarm(freshEarlier);

    new KiloMcpOAuthStore(state as never, {} as never);
    await state.whenReady();

    expect(await state.storage.getAlarm()).toBe(freshEarlier);
  });

  it('arming a new expiry replaces a stale past alarm', async () => {
    const stale = Date.parse(NOW) - 6 * 60 * 1000;
    await state.storage.setAlarm(stale);
    const hash = await hashRefreshToken('u:g:stale-alarm');

    await store.rememberRefreshToken(hash, { userId: 'u', grantId: 'g' }, FUTURE, null);

    expect(await state.storage.getAlarm()).toBe(Date.parse(FUTURE));
  });
});

describe('native retry safety (marked RPCs under a lost acknowledgement)', () => {
  const WRITE_STATEMENT =
    /\b(insert|update|delete|create|drop|alter|pragma|begin|commit|rollback)\b/i;

  let db: DatabaseSync;
  let recorder: FakeDoStateRecorder;
  let store: InstanceType<typeof KiloMcpOAuthStore>;

  /** Every table the migrations created, discovered so a new one is covered too. */
  const snapshot = () => {
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all() as Array<{ name: string }>;
    return names.map(({ name }) => ({
      table: name,
      rows: db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
    }));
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

  it('answers repeated marked reads identically and writes nothing', async () => {
    const hash = await hashRefreshToken('u:g:retry');
    await store.rememberRefreshToken(hash, { userId: 'u', grantId: 'g' }, LATER, null);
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
      refresh: await store.getRefreshToken(hash, NOW),
      peek: await store.peekProtectedRequest(request.id, 'session-retry', NOW),
    });
    const first = await readAll();
    expect(first.refresh).toEqual({ userId: 'u', grantId: 'g', role: 'current' });
    expect(first.peek).toEqual({ status: 'pending' });

    // A duplicate delivery issues the same SELECTs and returns the same rows.
    expect(await readAll()).toEqual(first);
    expect(snapshot()).toEqual(before);
    expect(recorder.alarms).toEqual([]);
    expect(recorder.statements.some(s => WRITE_STATEMENT.test(s.query))).toBe(false);
  });
});

describe('startup lifecycle (real drizzle durable-sqlite over node:sqlite)', () => {
  it('completes startup after the database closes during key provisioning', async () => {
    const db = new DatabaseSync(':memory:');
    const kv = new Map<string, unknown>();
    let closed = false;
    try {
      const initState = createFakeDoState(db, undefined, kv);
      new KiloMcpOAuthStore(initState as never, {} as never);
      await initState.whenReady();
      db.prepare(
        'INSERT INTO oauth_refresh_token_history (token_hash, user_id, grant_id, current, previous, role, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run('startup-row', 'u', 'g', 1, 0, 'current', LATER);

      const base = createFakeDoState(db, undefined, kv);
      const state = {
        ...base,
        storage: {
          ...base.storage,
          get: async (key: string) => {
            if (key === 'refresh_token_mac_key') {
              db.close();
              closed = true;
            }
            return base.storage.get(key);
          },
        },
      };
      new KiloMcpOAuthStore(state as never, {} as never);
      await state.whenReady();
      expect(await state.storage.getAlarm()).toBe(Date.parse(LATER));
    } finally {
      if (!closed) db.close();
    }
  });
});
