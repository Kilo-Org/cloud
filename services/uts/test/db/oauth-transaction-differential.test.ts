import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import { expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type {
  ExchangeCodeInput,
  FirstPartyRefreshInput,
  RevokeInput,
  ThirdPartyRefreshInput,
} from '../../src/grants/store';
import { identityStoreGrants } from '../../src/grants/store';
import { insertAccount, insertGatePass, TestDatabase } from './harness';

const digest = (value: string) => createHash('sha256').update(value).digest();
const firstGrant = '00000000-0000-4000-8000-000000000001';
const family = '00000000-0000-4000-8000-000000000002';
const client = 'https://client.example.com/differential.json';
const redirect = 'http://127.0.0.1:4100/callback';
const scope = 'kilo-api:profile.read';
const codeHash = digest('first-code');
const tokenHash = digest('first-refresh');
const thirdHash = digest('third-refresh');
const jkt = digest('key-thumbprint');
const challenge = digest('code-verifier').toString('base64url');
const environment = 'development';

type Arm = 'legacy' | 'drizzle';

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

async function capture(arms: readonly [Arm, Arm], reverse = false) {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const loginA = await db.connect('uts_app_a');
    const loginB = await db.connect('uts_app_b');
    const account = await insertAccount(owner);
    await owner.query(
      `INSERT INTO uts.authorization_codes (code_hash,client_id,client_kind,account_id,redirect_uri,resources,scopes,code_challenge,dpop_jkt,auth_time,amr,expires_at)
       VALUES ($1,'kilo-cli','first_party',$2,$3,ARRAY['kilo-api']::uts.audience[],$4,$5,$6,'2025-01-01T00:00:00Z','{passkey}',now()+interval '60 seconds')`,
      [codeHash, account, redirect, [scope], challenge, jkt]
    );
    const pass = await insertGatePass(owner, account, 'third_party_approve');
    await owner.query(
      `SELECT uts.save_third_party_client($1,'Fixture','{https://client.example.com/callback}','{}',NULL,600)`,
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

    function operations(login: pg.Client, arm: Arm) {
      const store = identityStoreGrants(new IdentityStore(login));
      async function old(text: string, values: unknown[]) {
        return (
          await login.query<{ outcome: string; feed_count: number; token_count: number }>(
            text,
            values
          )
        ).rows[0];
      }
      return {
        async exchange(label: string) {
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
              proof: { jkt, jti: label },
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
          if (arm === 'legacy')
            return old(
              `SELECT outcome, coalesce(cardinality(token_ids),0) AS token_count, 0 AS feed_count
            FROM uts.exchange_authorization_code($1,$2,'kilo-cli',$3,$4,$5,$6,$7,$8,'desktop','Fixture CLI','linux',NULL,NULL,NULL,NULL,NULL,NULL)`,
              [environment, codeHash, redirect, challenge, jkt, label, firstGrant, tokenHash]
            );
          const result = await store.exchangeCode(input);
          return {
            outcome: result.outcome,
            token_count: result.outcome === 'issued' ? result.tokenIds.length : 0,
            feed_count: result.outcome === 'issued' ? 0 : result.feedEntries.length,
          };
        },
        async refresh(label: string) {
          const input: FirstPartyRefreshInput = {
            environment,
            tokenHash,
            clientId: 'kilo-cli',
            grantId: firstGrant,
            proof: { jkt, jti: label },
            scopes: null,
            resources: null,
          };
          if (arm === 'legacy')
            return old(
              `SELECT outcome, coalesce(cardinality(token_ids),0) AS token_count, 0 AS feed_count
            FROM uts.refresh_first_party($1,$2,$3,'kilo-cli',$4,$5,NULL,NULL)`,
              [environment, tokenHash, firstGrant, jkt, label]
            );
          const result = await store.refreshFirstParty(input);
          return {
            outcome: result.outcome,
            token_count: result.outcome === 'issued' ? result.tokenIds.length : 0,
            feed_count: 0,
          };
        },
        async rotate() {
          const newTokenHash = digest('rotated-refresh');
          const input: ThirdPartyRefreshInput = {
            environment,
            tokenHash: thirdHash,
            clientId: client,
            newTokenHash,
            scopes: null,
            resources: null,
          };
          if (arm === 'legacy')
            return old(
              `SELECT outcome, coalesce(cardinality(token_ids),0) AS token_count,
            CASE WHEN outcome = 'reuse_detected' THEN jsonb_array_length(uts.feed_entries_of_statement()) ELSE 0 END AS feed_count
            FROM uts.refresh_third_party($1,$2,$3,$4,NULL,NULL)`,
              [environment, thirdHash, client, newTokenHash]
            );
          const result = await store.refreshThirdParty(input);
          return {
            outcome: result.outcome,
            token_count: result.outcome === 'issued' ? result.tokenIds.length : 0,
            feed_count: result.outcome === 'issued' ? 0 : result.feedEntries.length,
          };
        },
        async revoke() {
          const input: RevokeInput = { environment, clientId: 'kilo-cli', tokenHash };
          if (arm === 'legacy')
            return old(
              `SELECT outcome, 0 AS token_count, jsonb_array_length(CASE WHEN outcome='already_revoked'
            THEN uts.live_feed_entries_of_refresh_token($2,'kilo-cli') ELSE uts.feed_entries_of_statement() END) AS feed_count
            FROM uts.revoke_refresh_token($1,$2,'kilo-cli')`,
              [environment, tokenHash]
            );
          const result = await store.revoke(input);
          return { outcome: result.outcome, token_count: 0, feed_count: result.feedEntries.length };
        },
      };
    }
    const a = operations(loginA, arms[0]);
    const b = operations(loginB, arms[1]);
    const exchange = await race(
      owner,
      loginA,
      loginB,
      'SELECT 1 FROM uts.authorization_codes WHERE code_hash=$1 FOR UPDATE',
      [codeHash],
      () => (reverse ? b.exchange('exchange-proof-0001') : a.exchange('exchange-proof-0001')),
      () => (reverse ? a.exchange('exchange-proof-0002') : b.exchange('exchange-proof-0002'))
    );
    const firstRefresh = await a.refresh('first-refresh-proof');
    const repeatedProof = await b.refresh('first-refresh-proof');
    const rotation = await race(
      owner,
      loginA,
      loginB,
      'SELECT 1 FROM uts.third_party_refresh_tokens WHERE family_id=$1 FOR UPDATE',
      [family],
      () => (reverse ? b.rotate() : a.rotate()),
      () => (reverse ? a.rotate() : b.rotate())
    );
    const revoke = await race(
      owner,
      loginA,
      loginB,
      'SELECT 1 FROM uts.refresh_grants WHERE id=$1 FOR UPDATE',
      [firstGrant],
      () => (reverse ? b.revoke() : a.revoke()),
      () => (reverse ? a.revoke() : b.revoke())
    );
    const { rows } = await owner.query(`SELECT jsonb_build_object(
      'code', (SELECT jsonb_agg(jsonb_build_array(status,grant_id,EXTRACT(epoch FROM expires_at-created_at))) FROM uts.authorization_codes),
      'grants', (SELECT jsonb_agg(jsonb_build_array(id,client_id,allowed_scopes,status,revoke_reason,EXTRACT(epoch FROM expires_at-created_at))) FROM uts.refresh_grants),
      'device', (SELECT jsonb_agg(jsonb_build_array(status,revoke_reason,device_label,platform,amr)) FROM uts.device_sessions),
      'dpop', (SELECT jsonb_agg(jti ORDER BY jti) FROM uts.dpop_proofs),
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
      exchange,
      firstRefresh,
      repeatedProof,
      rotation: rotation.sort((x, y) => x.outcome.localeCompare(y.outcome)),
      revoke: revoke.sort((x, y) => x.outcome.localeCompare(y.outcome)),
      effects: rows[0]?.effects,
    };
  } finally {
    await db.drop();
  }
}

it('preserves committed grant outcomes in two real app sessions during old/new overlap', async () => {
  const baseline = await capture(['legacy', 'legacy']);
  expect(baseline.exchange.map(result => result.outcome)).toEqual(['issued', 'issued']);
  expect(baseline.firstRefresh).toEqual({ outcome: 'issued', token_count: 1, feed_count: 0 });
  expect(baseline.repeatedProof.outcome).toBe('dpop_replay');
  expect(baseline.rotation).toEqual([
    { outcome: 'issued', token_count: 1, feed_count: 0 },
    { outcome: 'reuse_detected', token_count: 0, feed_count: 1 },
  ]);
  expect(baseline.revoke.map(result => result.feed_count)).toEqual([1, 1]);
  expect(await capture(['legacy', 'legacy'], true)).toEqual(baseline);
  expect(await capture(['drizzle', 'drizzle'])).toEqual(baseline);
  expect(await capture(['legacy', 'drizzle'])).toEqual(baseline);
  expect(await capture(['legacy', 'drizzle'], true)).toEqual(baseline);
});
