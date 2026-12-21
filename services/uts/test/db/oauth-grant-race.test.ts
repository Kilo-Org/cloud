import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { expect, it } from 'vitest';
import { IdentityStore, TRANSACTION_LOCK_TIMEOUT } from '../../src/db/client';
import {
  REFRESH_GRANT_LOCK_TIMEOUT_MS,
  readFirstPartyRefresh,
} from '../../src/grants/refresh-queries';
import type {
  ExchangeCodeInput,
  FirstPartyRefreshInput,
  RevokeInput,
  ThirdPartyRefreshInput,
} from '../../src/grants/store';
import { identityStoreGrants } from '../../src/grants/store';
import {
  insertAccount,
  insertDeviceSession,
  insertGatePass,
  proofOf,
  TestDatabase,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

const digest = (value: string) => createHash('sha256').update(value).digest();
const firstGrant = '00000000-0000-4000-8000-000000000001';
const family = '00000000-0000-4000-8000-000000000002';
const secondGrant = '00000000-0000-4000-8000-000000000003';
const client = 'https://client.example.com/differential.json';
const redirect = 'http://127.0.0.1:4100/callback';
const scope = 'kilo-api:profile.read';
const codeHash = digest('first-code');
const secondCodeHash = digest('second-code');
const tokenHash = digest('first-refresh');
const secondTokenHash = digest('second-refresh');
const thirdHash = digest('third-refresh');
const jkt = digest('key-thumbprint');
const challenge = digest('code-verifier').toString('base64url');
const environment = 'development';

async function race<T>(
  owner: pg.Client,
  loginA: pg.Client,
  loginB: pg.Client,
  lock: string,
  values: unknown[],
  a: () => Promise<T>,
  b: () => Promise<T>
) {
  await owner.query('BEGIN');
  let candidates: Promise<T[]> | undefined;
  try {
    await owner.query(lock, values);
    const pids = await Promise.all(
      [loginA, loginB].map(
        async login =>
          (await login.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      )
    );
    candidates = Promise.all([a(), b()]);
    void candidates.catch(() => undefined);
    const start = Date.now();
    for (;;) {
      const { rows } = await owner.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE pid = ANY($1) AND wait_event_type = 'Lock'`,
        [pids]
      );
      if (rows[0].waiting === 2) break;
      if (Date.now() - start > 600)
        throw new Error('both app sessions did not reach the row-lock barrier');
      await delay(10);
    }
  } finally {
    await owner.query('COMMIT');
  }
  if (candidates === undefined) throw new Error('race did not start');
  return candidates;
}

type FirstPartyGrantFixture = { grantId: string; tokenHash: Uint8Array; jkt: Uint8Array };

async function insertFirstPartyGrant(owner: pg.Client, accountId: string) {
  const deviceSessionId = await insertDeviceSession(owner, accountId);
  const grantId = randomUUID();
  const tokenHash = randomBytes(32);
  const jkt = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
       token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
     VALUES ($1, $2, $3, 'kilo-cli', 'desktop', $4, $5,
       array['kilo-api:profile.read']::text[], now() + interval '1 hour',
       now() + interval '30 days')`,
    [grantId, accountId, deviceSessionId, tokenHash, jkt]
  );
  return { grantId, tokenHash, jkt } satisfies FirstPartyGrantFixture;
}

async function firstPartyGrantFixture() {
  const db = await TestDatabase.create();
  const owner = await db.connectAsOwner();
  const appA = await db.connect('uts_app_a');
  const appB = await db.connect('uts_app_b');
  const accountId = await insertAccount(owner);
  const grant = await insertFirstPartyGrant(owner, accountId);
  return {
    db,
    owner,
    accountId,
    grant,
    grantsA: identityStoreGrants(new IdentityStore(appA), authorityFixture.ports),
    grantsB: identityStoreGrants(new IdentityStore(appB), authorityFixture.ports),
  };
}

const refreshInput = (grant: FirstPartyGrantFixture): FirstPartyRefreshInput => ({
  environment,
  tokenHash: grant.tokenHash,
  grantId: grant.grantId,
  clientId: 'kilo-cli',
  proof: proofOf(grant.jkt),
  scopes: null,
  resources: null,
});

const introspectInput = (grant: FirstPartyGrantFixture) => ({
  tokenHash: grant.tokenHash,
  clientId: 'kilo-cli',
  proof: proofOf(grant.jkt),
});

async function rejectionOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to fail');
}

/** Runs `work` while `owner` holds `lock` for `holdMs`, then commits the lock. */
async function whileRowLocked<T>(
  owner: pg.Client,
  lock: string,
  values: unknown[],
  holdMs: number,
  work: () => Promise<T>
): Promise<{ result: T; waited: number }> {
  const {
    rows: [{ pid }],
  } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  await owner.query('BEGIN');
  let open = true;
  try {
    await owner.query(lock, values);
    const started = Date.now();
    const pending = work();
    void pending.catch(() => undefined);
    await waitForLockWaiters(owner, pid, 1);
    await delay(holdMs);
    await owner.query('COMMIT');
    open = false;
    return { result: await pending, waited: Date.now() - started };
  } finally {
    if (open) await owner.query('ROLLBACK').catch(() => undefined);
  }
}

async function capture() {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const loginA = await db.connect('uts_app_a');
    const loginB = await db.connect('uts_app_b');
    const account = await insertAccount(owner);
    await owner.query(
      `INSERT INTO uts.authorization_codes (code_hash,client_id,client_kind,account_id,redirect_uri,resources,scopes,code_challenge,dpop_jkt,auth_time,amr,expires_at)
       VALUES ($1,'kilo-cli','first_party',$2,$3,ARRAY['kilo-api']::uts.audience[],$4,$5,$6,'2025-01-01T00:00:00Z','{passkey}',now()+interval '60 seconds'),
              ($7,'kilo-cli','first_party',$2,$3,ARRAY['kilo-api']::uts.audience[],$4,$5,$6,'2025-01-01T00:00:00Z','{passkey}',now()+interval '60 seconds')`,
      [codeHash, account, redirect, [scope], challenge, jkt, secondCodeHash]
    );
    const pass = await insertGatePass(owner, account, 'third_party_approve');
    await owner.query(
      `INSERT INTO uts.third_party_clients
         (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
       VALUES ($1, 'Fixture', '{https://client.example.com/callback}', '{}', now(), now() + interval '10 minutes')`,
      [client]
    );
    await owner.query(
      `WITH consent AS (
      INSERT INTO uts.third_party_consents (account_id,client_id,scopes,gate_pass_id) VALUES ($1,$2,'{kilo-mcp:catalog.read}',$3) RETURNING id
    ), family AS (
      INSERT INTO uts.third_party_grant_families (id,account_id,client_id,consent_id,scopes,auth_time,amr,expires_at)
      SELECT $4,$1,$2,id,'{kilo-mcp:catalog.read}','2025-01-01T00:00:00Z','{passkey}',now()+interval '90 days' FROM consent RETURNING id
    ) INSERT INTO uts.third_party_refresh_tokens (family_id,token_hash,idle_expires_at)
      SELECT id,$5,now()+interval '30 days' FROM family`,
      [account, client, pass, family, thirdHash]
    );

    const a = identityStoreGrants(new IdentityStore(loginA), authorityFixture.ports);
    const b = identityStoreGrants(new IdentityStore(loginB), authorityFixture.ports);

    async function exchange(label: string) {
      const input: ExchangeCodeInput = {
        environment,
        codeHash,
        clientId: 'kilo-cli',
        redirectUri: redirect,
        codeChallenge: challenge,
        grantId: firstGrant,
        refreshTokenHash: tokenHash,
        scopes: null,
        resources: null,
        binding: {
          kind: 'first_party',
          proof: proofOf(jkt, label),
          clientClass: 'desktop',
          device: {
            label: 'Fixture CLI',
            platform: 'linux',
            clientIp: null,
            asn: null,
            country: null,
            city: null,
          },
        },
      };
      const result = await a.exchangeCode(input);
      return {
        outcome: result.outcome,
        token_count: result.outcome === 'issued' ? result.tokenIds.length : 0,
        feed_count: result.outcome === 'issued' ? 0 : result.feedEntries.length,
      };
    }
    const exchangeRace = await race(
      owner,
      loginA,
      loginB,
      'SELECT 1 FROM uts.authorization_codes WHERE code_hash=$1 FOR UPDATE',
      [codeHash],
      () => exchange('exchange-proof-0001'),
      async () => {
        const input: ExchangeCodeInput = {
          environment,
          codeHash,
          clientId: 'kilo-cli',
          redirectUri: redirect,
          codeChallenge: challenge,
          grantId: firstGrant,
          refreshTokenHash: tokenHash,
          scopes: null,
          resources: null,
          binding: {
            kind: 'first_party',
            proof: proofOf(jkt, 'exchange-proof-0002'),
            clientClass: 'desktop',
            device: {
              label: 'Fixture CLI',
              platform: 'linux',
              clientIp: null,
              asn: null,
              country: null,
              city: null,
            },
          },
        };
        const result = await b.exchangeCode(input);
        return {
          outcome: result.outcome,
          token_count: result.outcome === 'issued' ? result.tokenIds.length : 0,
          feed_count: result.outcome === 'issued' ? 0 : result.feedEntries.length,
        };
      }
    );
    // The raced code is strictly single-use: the second exchange revoked `firstGrant`. Mint a
    // clean grant for the refresh, proof-replay, and concurrent-revoke checks below.
    const secondIssued = await a.exchangeCode({
      environment,
      codeHash: secondCodeHash,
      clientId: 'kilo-cli',
      redirectUri: redirect,
      codeChallenge: challenge,
      grantId: secondGrant,
      refreshTokenHash: secondTokenHash,
      scopes: null,
      resources: null,
      binding: {
        kind: 'first_party',
        proof: proofOf(jkt, 'exchange-proof-0003'),
        clientClass: 'desktop',
        device: {
          label: 'Fixture CLI',
          platform: 'linux',
          clientIp: null,
          asn: null,
          country: null,
          city: null,
        },
      },
    });
    expect(secondIssued.outcome).toBe('issued');
    const firstRefreshInput: FirstPartyRefreshInput = {
      environment,
      tokenHash: secondTokenHash,
      clientId: 'kilo-cli',
      grantId: secondGrant,
      proof: proofOf(jkt, 'first-refresh-proof'),
      scopes: null,
      resources: null,
    };
    const firstRefresh = await a.refreshFirstParty(firstRefreshInput);
    const repeatedProof = await b.refreshFirstParty(firstRefreshInput);
    const rotation = await race(
      owner,
      loginA,
      loginB,
      'SELECT 1 FROM uts.third_party_refresh_tokens WHERE family_id=$1 FOR UPDATE',
      [family],
      async () => {
        const input: ThirdPartyRefreshInput = {
          environment,
          tokenHash: thirdHash,
          clientId: client,
          newTokenHash: digest('rotated-refresh'),
          scopes: null,
          resources: null,
        };
        const result = await a.refreshThirdParty(input);
        return {
          outcome: result.outcome,
          token_count: result.outcome === 'issued' ? result.tokenIds.length : 0,
          feed_count: 'feedEntries' in result ? result.feedEntries.length : 0,
        };
      },
      async () => {
        const input: ThirdPartyRefreshInput = {
          environment,
          tokenHash: thirdHash,
          clientId: client,
          newTokenHash: digest('rotated-refresh'),
          scopes: null,
          resources: null,
        };
        const result = await b.refreshThirdParty(input);
        return {
          outcome: result.outcome,
          token_count: result.outcome === 'issued' ? result.tokenIds.length : 0,
          feed_count: 'feedEntries' in result ? result.feedEntries.length : 0,
        };
      }
    );
    const revoke = await race(
      owner,
      loginA,
      loginB,
      'SELECT 1 FROM uts.refresh_grants WHERE id=$1 FOR UPDATE',
      [secondGrant],
      async () => {
        const input: RevokeInput = {
          environment,
          clientId: 'kilo-cli',
          tokenHash: secondTokenHash,
        };
        const result = await a.revoke(input);
        return {
          outcome: result.outcome,
          token_count: 0,
          feed_count: result.feedEntries.length,
        };
      },
      async () => {
        const input: RevokeInput = {
          environment,
          clientId: 'kilo-cli',
          tokenHash: secondTokenHash,
        };
        const result = await b.revoke(input);
        return {
          outcome: result.outcome,
          token_count: 0,
          feed_count: result.feedEntries.length,
        };
      }
    );
    const { rows } = await owner.query(`SELECT jsonb_build_object(
      'code', (SELECT jsonb_agg(jsonb_build_array(status,grant_id,EXTRACT(epoch FROM expires_at-created_at))) FROM uts.authorization_codes),
      'grants', (SELECT jsonb_agg(jsonb_build_array(id,client_id,allowed_scopes,status,revoke_reason,EXTRACT(epoch FROM expires_at-created_at))) FROM uts.refresh_grants),
      'device', (SELECT jsonb_agg(jsonb_build_array(status,revoke_reason,device_label,platform,amr)) FROM uts.device_sessions),
      'dpop', (SELECT jsonb_agg(CASE WHEN jti IN ('exchange-proof-0001', 'exchange-proof-0002') THEN 'exchange-proof-winner' ELSE jti END ORDER BY CASE WHEN jti IN ('exchange-proof-0001', 'exchange-proof-0002') THEN 'exchange-proof-winner' ELSE jti END) FROM uts.dpop_proofs),
      'families', (SELECT jsonb_agg(jsonb_build_array(id,status,revoke_reason)) FROM uts.third_party_grant_families),
      'current', (SELECT jsonb_agg(jsonb_build_array(family_id,EXTRACT(epoch FROM idle_expires_at-issued_at))) FROM uts.third_party_refresh_tokens),
      'rotated', (SELECT jsonb_agg(family_id) FROM uts.third_party_rotated_tokens),
      'feed', (SELECT jsonb_agg(jsonb_build_array(kind,subject_id,EXTRACT(epoch FROM feed_expires_at-revoked_at)) ORDER BY id) FROM uts.revocations),
      'audit', (SELECT jsonb_agg(jsonb_build_array(event_type,event#>>'{data,outcome}',event#>>'{data,attributes,grantId}',event#>>'{data,attributes,rotation}',event#>'{data,attributes,scopes}') ORDER BY id) FROM uts.audit_events),
      'notices', (SELECT jsonb_agg(kind ORDER BY id) FROM uts.notices),
      'signIns', (SELECT count(*) FROM uts.sign_ins),
      'devices', (SELECT count(*) FROM uts.known_devices),
      'networks', (SELECT count(*) FROM uts.known_networks)
    ) AS effects`);
    return {
      exchange: exchangeRace.sort((x, y) => x.outcome.localeCompare(y.outcome)),
      firstRefresh,
      repeatedProof,
      rotation: rotation
        .sort((x, y) => x.outcome.localeCompare(y.outcome))
        .map(result => ({
          outcome: result.outcome,
          token_count: result.token_count,
          feed_count: result.feed_count,
        })),
      revoke: revoke.map(result => result.feed_count),
      effects: rows[0]?.effects,
    };
  } finally {
    await db.drop();
  }
}

it('waits for a short concurrent grant lock instead of failing immediately', async () => {
  const fixture = await firstPartyGrantFixture();
  try {
    const refreshed = await whileRowLocked(
      fixture.owner,
      'SELECT 1 FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE',
      [fixture.grant.grantId],
      60,
      () => fixture.grantsA.refreshFirstParty(refreshInput(fixture.grant))
    );
    expect(refreshed.result).toMatchObject({ outcome: 'issued' });
    expect(refreshed.waited).toBeGreaterThanOrEqual(50);

    const introspected = await whileRowLocked(
      fixture.owner,
      'SELECT 1 FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE',
      [fixture.grant.grantId],
      60,
      () => fixture.grantsB.introspect(introspectInput(fixture.grant))
    );
    expect(introspected.result).toMatchObject({
      outcome: 'active',
      grantId: fixture.grant.grantId,
    });
    expect(introspected.waited).toBeGreaterThanOrEqual(50);
  } finally {
    await fixture.db.drop();
  }
});

it('waits for a short concurrent revocation and reads the committed revoked row', async () => {
  const fixture = await firstPartyGrantFixture();
  try {
    const revokedRefresh = await whileRowLocked(
      fixture.owner,
      `UPDATE uts.refresh_grants
         SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = $1`,
      [fixture.grant.grantId],
      60,
      () => fixture.grantsA.refreshFirstParty(refreshInput(fixture.grant))
    );
    expect(revokedRefresh.result).toEqual({ outcome: 'invalid_grant' });
    expect(revokedRefresh.waited).toBeGreaterThanOrEqual(50);

    const second = await insertFirstPartyGrant(fixture.owner, fixture.accountId);
    const revokedIntrospect = await whileRowLocked(
      fixture.owner,
      `UPDATE uts.refresh_grants
         SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = $1`,
      [second.grantId],
      60,
      () => fixture.grantsB.introspect(introspectInput(second))
    );
    expect(revokedIntrospect.result).toEqual({ outcome: 'inactive' });
    expect(revokedIntrospect.waited).toBeGreaterThanOrEqual(50);
  } finally {
    await fixture.db.drop();
  }
});

it('aborts a stalled grant lock at the bounded timeout with retryable 55P03', async () => {
  const fixture = await firstPartyGrantFixture();
  try {
    await fixture.owner.query('BEGIN');
    let open = true;
    try {
      await fixture.owner.query(
        'SELECT 1 FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE',
        [fixture.grant.grantId]
      );
      // Measure each caller separately against the stalled lock: PostgreSQL applies lock_timeout
      // per lock acquisition, so two waiters on the same tuple would stack tuple + xid waits.
      const refreshStarted = Date.now();
      const refreshError = await rejectionOf(() =>
        fixture.grantsA.refreshFirstParty(refreshInput(fixture.grant))
      );
      const refreshElapsed = Date.now() - refreshStarted;
      const introspectStarted = Date.now();
      const introspectError = await rejectionOf(() =>
        fixture.grantsB.introspect(introspectInput(fixture.grant))
      );
      const introspectElapsed = Date.now() - introspectStarted;
      await fixture.owner.query('COMMIT');
      open = false;
      expect(refreshError).toMatchObject({ failure: 'retryable', sqlState: '55P03' });
      expect(introspectError).toMatchObject({ failure: 'retryable', sqlState: '55P03' });
      for (const elapsed of [refreshElapsed, introspectElapsed]) {
        expect(elapsed).toBeGreaterThanOrEqual(REFRESH_GRANT_LOCK_TIMEOUT_MS - 100);
        expect(elapsed).toBeLessThan(900);
      }
    } finally {
      if (open) await fixture.owner.query('ROLLBACK').catch(() => undefined);
    }
    expect(await fixture.grantsA.refreshFirstParty(refreshInput(fixture.grant))).toMatchObject({
      outcome: 'issued',
    });
  } finally {
    await fixture.db.drop();
  }
});

it('scopes the bounded lock timeout to the transaction and restores the default afterwards', async () => {
  const fixture = await firstPartyGrantFixture();
  try {
    const store = new IdentityStore(await fixture.db.connect('uts_app_a'));
    for (const lock of ['update', 'share'] as const) {
      await store.transaction(
        async tx => {
          await readFirstPartyRefresh(tx, fixture.grant.tokenHash, lock);
          const { rows } = await tx.execute<{ lock_timeout: string }>(
            sql`SELECT current_setting('lock_timeout') AS lock_timeout`
          );
          expect(rows).toEqual([{ lock_timeout: `${REFRESH_GRANT_LOCK_TIMEOUT_MS}ms` }]);
        },
        { lockTimeoutMillis: REFRESH_GRANT_LOCK_TIMEOUT_MS }
      );
    }
    await store.transaction(async tx => {
      const { rows } = await tx.execute<{ lock_timeout: string }>(
        sql`SELECT current_setting('lock_timeout') AS lock_timeout`
      );
      expect(rows).toEqual([{ lock_timeout: TRANSACTION_LOCK_TIMEOUT }]);
    });
  } finally {
    await fixture.db.drop();
  }
});

it('lets two concurrent refreshes proceed under a shared grant lock', async () => {
  const fixture = await firstPartyGrantFixture();
  try {
    await fixture.owner.query('BEGIN');
    try {
      await fixture.owner.query('SELECT 1 FROM uts.refresh_grants WHERE id = $1 FOR SHARE', [
        fixture.grant.grantId,
      ]);
      const [first, second] = await Promise.all([
        fixture.grantsA.refreshFirstParty(refreshInput(fixture.grant)),
        fixture.grantsB.refreshFirstParty(refreshInput(fixture.grant)),
      ]);
      expect(first).toMatchObject({ outcome: 'issued' });
      expect(second).toMatchObject({ outcome: 'issued' });
    } finally {
      await fixture.owner.query('ROLLBACK');
    }
  } finally {
    await fixture.db.drop();
  }
});

it('audits a mismatched refresh even while another transaction holds the shared grant lock', async () => {
  const fixture = await firstPartyGrantFixture();
  try {
    await fixture.owner.query('BEGIN');
    try {
      await fixture.owner.query('SELECT 1 FROM uts.refresh_grants WHERE id = $1 FOR SHARE', [
        fixture.grant.grantId,
      ]);
      const result = await fixture.grantsA.refreshFirstParty({
        ...refreshInput(fixture.grant),
        proof: proofOf(randomBytes(32)),
      });
      expect(result).toEqual({ outcome: 'dpop_mismatch' });
    } finally {
      await fixture.owner.query('ROLLBACK');
    }
    const audit = await fixture.owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM uts.audit_events
       WHERE event_type = 'ai.kilo.uts.token.denied'
         AND event#>>'{data,attributes,grantId}' = $1`,
      [fixture.grant.grantId]
    );
    expect(audit.rows).toEqual([{ count: 1 }]);
    const stored = await fixture.owner.query<{ denied_audited_at: Date | null }>(
      'SELECT denied_audited_at FROM uts.refresh_grants WHERE id = $1',
      [fixture.grant.grantId]
    );
    expect(stored.rows).toEqual([{ denied_audited_at: null }]);
  } finally {
    await fixture.db.drop();
  }
});

it('pins the committed grant effects of two queued Drizzle writers', async () => {
  const baseline = await capture();
  expect(baseline.exchange).toEqual([
    { outcome: 'invalid_grant', token_count: 0, feed_count: 1 },
    { outcome: 'issued', token_count: 1, feed_count: 0 },
  ]);
  expect(baseline.firstRefresh).toMatchObject({ outcome: 'issued', tokenIds: expect.any(Array) });
  expect(baseline.repeatedProof.outcome).toBe('dpop_replay');
  expect(baseline.rotation).toEqual([
    { outcome: 'issued', token_count: 1, feed_count: 0 },
    { outcome: 'reuse_detected', token_count: 0, feed_count: 1 },
  ]);
  expect(baseline.revoke).toEqual([1, 1]);
  const repeat = await capture();
  expect(repeat.exchange).toEqual(baseline.exchange);
  expect(repeat.repeatedProof).toEqual(baseline.repeatedProof);
  expect(repeat.rotation).toEqual(baseline.rotation);
  expect(repeat.revoke).toEqual(baseline.revoke);
  expect(repeat.effects).toEqual(baseline.effects);
});
