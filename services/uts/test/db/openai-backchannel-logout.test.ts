import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { exchangeCode, issueCode } from '../../src/grants/codes';
import { maintainOAuthRows } from '../../src/grants/maintenance';
import { exchangeDeviceCode } from '../../src/signin/device/exchange-store';
import { applyBackchannelLogout } from '../../src/signin/providers/backchannel-logout-store';
import { completeFlow } from '../../src/signin/providers/flow-store';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';
import { completeSignUp } from '../../src/signin/signup/store';
import type { NetworkContext } from '../../src/signin/store';
import {
  TestDatabase,
  insertAccount,
  insertGatePass,
  sqlStateOf,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture } from './sso-stub';

const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'oaiapp_test_client';
const environment = 'development' as const;
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const network: NetworkContext = {
  userAgent: 'Mozilla/5.0',
  clientIp: '198.51.100.20',
  asn: 64500,
  country: 'US',
  city: 'San Francisco',
};

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let store: IdentityStore;
const authorityFixture = new AuthorityFixture();

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  store = new IdentityStore(app);
});

afterAll(() => db.drop());

async function seedOpenAiAccount(sub: string, email: string) {
  const accountId = await insertAccount(owner);
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
     VALUES ($1, 'openai', $2, $3)`,
    [accountId, sub, email]
  );
  return accountId;
}

/** An OpenAI sign-in whose flow started; `complete` is its callback's settlement. */
async function startOpenAiSignIn(sub: string, email: string, sid?: string) {
  const providerStore = identityStoreProviderSignIn(store, authorityFixture.sso, {
    orgs: authorityFixture.orgs,
  });
  const stateHash = sha256(randomUUID());
  const binderHash = sha256(randomUUID());
  const started = await providerStore.startFlow({
    environment,
    stateHash,
    binderHash,
    provider: 'openai',
    intent: { kind: 'sign_in' },
    ssoDomain: null,
    ssoConnectionId: null,
    ssoConfirmed: null,
    returnTo: '/app',
  });
  expect(started.outcome).toBe('started');
  const input = {
    environment,
    stateHash,
    binderHash,
    provider: 'openai' as const,
    identity: {
      subject: sub,
      issuer: ISSUER,
      ...(sid === undefined ? {} : { sid }),
      email,
      emailProven: true,
      workosConnectionId: null,
      workosOrganizationId: null,
      profile: { clientId: CLIENT_ID },
    },
    sessionTokenHash: sha256(randomUUID()),
    network,
  };
  return { input, complete: () => providerStore.completeFlow(input) };
}

async function signInWithOpenAi(sub: string, email: string, sid?: string) {
  const completed = await (await startOpenAiSignIn(sub, email, sid)).complete();
  if (completed.outcome !== 'signed_in') {
    throw new Error(`Expected signed_in, got ${completed.outcome}`);
  }
  return completed.signedIn.sessionId;
}

async function mintNativeDeviceFromBrowser(accountId: string, browserSessionId: string) {
  const rawCode = randomBytes(32).toString('base64url');
  const codeHash = sha256(rawCode);
  const dpopJkt = randomBytes(32);
  const redirectUri = 'http://127.0.0.1:8787/callback';
  const codeChallenge = randomBytes(32).toString('base64url');
  const issued = await store.transaction(tx =>
    issueCode(
      tx,
      {
        environment,
        codeHash,
        client: {
          kind: 'first_party',
          clientId: 'kilo-cli',
          dpopJkt,
        },
        accountId,
        browserSessionId,
        redirectUri,
        audiences: ['kilo-api'],
        scopes: ['kilo-api:user.read'],
        orgId: null,
        codeChallenge,
        authTime: new Date(),
        amr: ['oauth'],
      },
      null,
      null
    )
  );
  expect(issued.outcome).toBe('issued');

  const grantId = randomUUID();
  const exchanged = await store.transaction(tx =>
    exchangeCode(
      tx,
      {
        environment,
        codeHash,
        clientId: 'kilo-cli',
        redirectUri,
        codeChallenge,
        grantId,
        refreshTokenHash: sha256(randomUUID()),
        scopes: null,
        resources: null,
        binding: {
          kind: 'first_party',
          clientClass: 'desktop',
          proof: { jkt: dpopJkt, jti: randomUUID(), iat: Math.floor(Date.now() / 1000) },
          device: {
            label: 'MacBook',
            platform: 'darwin',
            clientIp: '198.51.100.20',
            asn: 64500,
            country: 'US',
            city: 'San Francisco',
          },
        },
      },
      null
    )
  );
  expect(exchanged.outcome).toBe('issued');
  return grantId;
}

type ParkOptions = {
  provider?: 'openai' | 'google';
  clientId?: string;
  /** The start of the flow whose callback parks the sign-up; a flow started now by default. */
  flowStartedAt?: string;
};

/** Starts a provider flow and reads its start time back, as its callback does. */
async function startedFlow(provider: 'openai' | 'google' = 'openai'): Promise<string> {
  const signIn = identityStoreProviderSignIn(store, authorityFixture.sso);
  const stateHash = sha256(randomUUID());
  const binderHash = sha256(randomUUID());
  await signIn.startFlow({
    environment,
    stateHash,
    binderHash,
    provider,
    intent: { kind: 'sign_in' },
    ssoDomain: null,
    ssoConnectionId: null,
    ssoConfirmed: null,
    returnTo: '/signin/done',
  });
  const createdAt = (await signIn.readFlow(stateHash, binderHash, provider))?.createdAt;
  if (createdAt === undefined) throw new Error('expected a live flow');
  return createdAt;
}

/** The provider callback's attempt to park a sign-up; null when the provider logged it out. */
async function beginParkedSignUp(
  sub: string,
  sid: string | null,
  { provider = 'openai', clientId = CLIENT_ID, flowStartedAt }: ParkOptions = {}
) {
  const signIn = identityStoreProviderSignIn(store, authorityFixture.sso, {
    orgs: authorityFixture.orgs,
  });
  const email = `parked-${randomUUID()}@example.com`;
  const pending = await signIn.beginSignUp({
    environment,
    provider,
    flowStartedAt: flowStartedAt ?? (await startedFlow(provider)),
    subject: sub,
    email,
    emailProven: true,
    method: 'oauth',
    turnstilePassed: false,
    returnTo: '/signin/done',
    clientId,
    hostedDomain: null,
    name: null,
    imageUrl: null,
    providerIssuer: ISSUER,
    ...(sid === null ? {} : { providerSid: sid }),
  });
  if (pending === null) return null;
  const cookieHash = sha256(pending.secret);
  const completion = (expectedAccount: string) => ({
    environment,
    id: pending.id,
    cookieHash,
    expectedAccount,
    sessionTokenHash: sha256(randomUUID()),
    network,
  });
  return {
    id: pending.id,
    email,
    completion,
    complete: (accountId: string) => signIn.completeSignUp(completion(accountId)),
    isLive: async () => (await signIn.readSignUp(pending.id, cookieHash)) !== null,
  };
}

/** A sign-up whose create card is still open, as the provider callback parks it. */
async function parkSignUp(sub: string, sid: string | null, options?: ParkOptions) {
  const parked = await beginParkedSignUp(sub, sid, options);
  if (parked === null) throw new Error('expected a parked sign-up');
  return parked;
}

function logOut(claims: { sub?: string; sid?: string }, jti = `jti-parked-${randomUUID()}`) {
  return store.transaction(tx =>
    applyBackchannelLogout(tx, environment, {
      issuer: ISSUER,
      clientId: CLIENT_ID,
      jti,
      exp: Math.floor(Date.now() / 1000) + 120,
      ...claims,
    })
  );
}

async function sessionStatuses(accountId: string): Promise<string[]> {
  const { rows } = await owner.query<{ status: string }>(
    `SELECT status::text FROM uts.browser_sessions WHERE account_id = $1`,
    [accountId]
  );
  return rows.map(row => row.status);
}

describe('OpenAI OIDC Back-Channel Logout Postgres store', () => {
  it('captures sid on browser_sessions and propagates it to derived device_sessions, then revokes only matching sid on session logout', async () => {
    const sub = `sub-sid-${randomUUID()}`;
    const email = `sid-${randomUUID()}@example.com`;
    const accountId = await seedOpenAiAccount(sub, email);

    const sid1Browser = await signInWithOpenAi(sub, email, 'sid-one');
    const sid2Browser = await signInWithOpenAi(sub, email, 'sid-two');
    const noSidBrowser = await signInWithOpenAi(sub, email);

    const sid1Grant = await mintNativeDeviceFromBrowser(accountId, sid1Browser);
    const sid2Grant = await mintNativeDeviceFromBrowser(accountId, sid2Browser);

    // Redeem a first-party device code approved by sid1Browser to prove gatePassOrigin copies sid.
    const redeemedGatePassId = await insertGatePass(
      owner,
      accountId,
      'device_approve',
      sid1Browser
    );
    const redeemedDeviceCodeHash = sha256(randomUUID());
    await owner.query(
      `INSERT INTO uts.device_codes (
         device_code_hash, user_code_hash, client_id, scopes, status, account_id,
         gate_pass_id, approved_at, auth_time, amr, expires_at
       ) VALUES ($1, $2, 'kilo-cli', ARRAY['kilo-api:user.read']::uts.scope_set, 'approved', $3,
         $4, now(), now(), ARRAY['oauth']::uts.auth_method[], now() + interval '10 minutes')`,
      [redeemedDeviceCodeHash, sha256(randomUUID()), accountId, redeemedGatePassId]
    );
    const deviceGrantId = randomUUID();
    const redeemedDevice = await store.transaction(tx =>
      exchangeDeviceCode(
        tx,
        {
          environment,
          deviceCodeHash: redeemedDeviceCodeHash,
          clientId: 'kilo-cli',
          firstParty: {
            clientClass: 'desktop',
            grantId: deviceGrantId,
            proof: {
              jkt: randomBytes(32),
              jti: randomUUID(),
              iat: Math.floor(Date.now() / 1000),
            },
            device: {
              label: 'CLI Box',
              platform: 'linux',
              clientIp: '198.51.100.20',
              asn: 64500,
              country: 'US',
              city: 'San Francisco',
            },
          },
          refreshTokenHash: sha256(randomUUID()),
          scopes: null,
          resources: null,
        },
        null
      )
    );
    expect(redeemedDevice.outcome).toBe('issued');

    // Leave approved device codes bound to sid1Browser (must be denied) and sid2Browser (must stay approved).
    const sid1PendingGate = await insertGatePass(owner, accountId, 'device_approve', sid1Browser);
    const sid2PendingGate = await insertGatePass(owner, accountId, 'device_approve', sid2Browser);
    const sid1DeviceCodeHash = sha256(randomUUID());
    const sid2DeviceCodeHash = sha256(randomUUID());
    await owner.query(
      `INSERT INTO uts.device_codes (
         device_code_hash, user_code_hash, client_id, scopes, status, account_id,
         gate_pass_id, approved_at, auth_time, amr, expires_at
       ) VALUES
         ($1, $2, 'kilo-cli', ARRAY['kilo-api:user.read']::uts.scope_set, 'approved', $3, $4, now(), now(), ARRAY['oauth']::uts.auth_method[], now() + interval '10 minutes'),
         ($5, $6, 'kilo-cli', ARRAY['kilo-api:user.read']::uts.scope_set, 'approved', $3, $7, now(), now(), ARRAY['oauth']::uts.auth_method[], now() + interval '10 minutes')`,
      [
        sid1DeviceCodeHash,
        sha256(randomUUID()),
        accountId,
        sid1PendingGate,
        sid2DeviceCodeHash,
        sha256(randomUUID()),
        sid2PendingGate,
      ]
    );

    // Also issue an unredeemed native authorization code bound to sid1Browser.
    const pendingCodeHash = sha256(randomUUID());
    const pendingCode = await store.transaction(tx =>
      issueCode(
        tx,
        {
          environment,
          codeHash: pendingCodeHash,
          client: {
            kind: 'first_party',
            clientId: 'kilo-cli',
            dpopJkt: randomBytes(32),
          },
          accountId,
          browserSessionId: sid1Browser,
          redirectUri: 'http://127.0.0.1:8787/callback',
          audiences: ['kilo-api'],
          scopes: ['kilo-api:user.read'],
          orgId: null,
          codeChallenge: randomBytes(32).toString('base64url'),
          authTime: new Date(),
          amr: ['oauth'],
        },
        null,
        null
      )
    );
    expect(pendingCode.outcome).toBe('issued');

    const nowSec = Math.floor(Date.now() / 1000);
    const result = await store.transaction(tx =>
      applyBackchannelLogout(tx, environment, {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: `jti-sid-${randomUUID()}`,
        exp: nowSec + 120,
        sub,
        sid: 'sid-one',
      })
    );

    expect(result.outcome).toBe('applied');
    if (result.outcome === 'applied') {
      expect(result.scope).toBe('session');
      expect(result.browserSessions).toBe(1);
      expect(result.deviceGrants).toBe(2);
      expect(result.feedEntries.some(e => e.kind === 'session' && e.id === sid1Browser)).toBe(true);
      expect(result.feedEntries.some(e => e.kind === 'grant' && e.id === sid1Grant)).toBe(true);
      expect(result.feedEntries.some(e => e.kind === 'grant' && e.id === deviceGrantId)).toBe(true);
    }

    const browsers = await owner.query<{ id: string; status: string }>(
      `SELECT id, status::text FROM uts.browser_sessions WHERE id = ANY($1::uuid[])`,
      [[sid1Browser, sid2Browser, noSidBrowser]]
    );
    const statusByBrowser = new Map(browsers.rows.map(r => [r.id, r.status]));
    expect(statusByBrowser.get(sid1Browser)).toBe('revoked');
    expect(statusByBrowser.get(sid2Browser)).toBe('active');
    expect(statusByBrowser.get(noSidBrowser)).toBe('active');

    const grants = await owner.query<{ id: string; status: string }>(
      `SELECT id, status::text FROM uts.refresh_grants WHERE id = ANY($1::uuid[])`,
      [[sid1Grant, deviceGrantId, sid2Grant]]
    );
    const statusByGrant = new Map(grants.rows.map(r => [r.id, r.status]));
    expect(statusByGrant.get(sid1Grant)).toBe('revoked');
    expect(statusByGrant.get(deviceGrantId)).toBe('revoked');
    expect(statusByGrant.get(sid2Grant)).toBe('active');

    const pendingDeviceCodes = await owner.query<{ hash: Buffer; status: string }>(
      `SELECT device_code_hash AS hash, status::text FROM uts.device_codes WHERE device_code_hash = ANY($1::bytea[])`,
      [[sid1DeviceCodeHash, sid2DeviceCodeHash]]
    );
    const statusByDeviceCode = new Map(
      pendingDeviceCodes.rows.map(r => [r.hash.toString('hex'), r.status])
    );
    expect(statusByDeviceCode.get(sid1DeviceCodeHash.toString('hex'))).toBe('denied');
    expect(statusByDeviceCode.get(sid2DeviceCodeHash.toString('hex'))).toBe('approved');

    const codeRemaining = await owner.query(
      `SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1`,
      [pendingCodeHash]
    );
    expect(codeRemaining.rowCount).toBe(0);

    const cutoff = await owner.query<{ revoked_before: string | null }>(
      `SELECT revoked_before::text FROM uts.accounts WHERE id = $1`,
      [accountId]
    );
    expect(cutoff.rows[0]?.revoked_before).toBeNull();
    const subjectRevocation = await owner.query(
      `SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = $1`,
      [accountId]
    );
    expect(subjectRevocation.rowCount).toBe(0);
  });

  it('never falls back to user logout on unknown sid and checks sub ownership when both sid and sub are present', async () => {
    const subA = `sub-a-${randomUUID()}`;
    const subB = `sub-b-${randomUUID()}`;
    const emailA = `a-${randomUUID()}@example.com`;
    const emailB = `b-${randomUUID()}@example.com`;
    await seedOpenAiAccount(subA, emailA);
    await seedOpenAiAccount(subB, emailB);

    const browserA = await signInWithOpenAi(subA, emailA, 'sid-owned-by-a');
    const nowSec = Math.floor(Date.now() / 1000);

    // Unknown sid with valid sub -> must NOT trigger user logout!
    const unknownSid = await store.transaction(tx =>
      applyBackchannelLogout(tx, environment, {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: `jti-unknown-sid-${randomUUID()}`,
        exp: nowSec + 120,
        sub: subA,
        sid: 'sid-does-not-exist',
      })
    );
    expect(unknownSid.outcome).toBe('applied');
    if (unknownSid.outcome === 'applied') {
      expect(unknownSid.browserSessions).toBe(0);
    }

    // Mismatched subB with sid owned by A -> must NOT revoke A's session!
    const wrongSub = await store.transaction(tx =>
      applyBackchannelLogout(tx, environment, {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: `jti-wrong-sub-${randomUUID()}`,
        exp: nowSec + 120,
        sub: subB,
        sid: 'sid-owned-by-a',
      })
    );
    expect(wrongSub.outcome).toBe('applied');
    if (wrongSub.outcome === 'applied') {
      expect(wrongSub.browserSessions).toBe(0);
    }

    const stillActive = await owner.query<{ status: string }>(
      `SELECT status::text FROM uts.browser_sessions WHERE id = $1`,
      [browserA]
    );
    expect(stillActive.rows[0]?.status).toBe('active');

    // Sid-only logout (without sub) revokes browserA cleanly.
    const sidOnly = await store.transaction(tx =>
      applyBackchannelLogout(tx, environment, {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: `jti-sid-only-${randomUUID()}`,
        exp: nowSec + 120,
        sid: 'sid-owned-by-a',
      })
    );
    expect(sidOnly.outcome).toBe('applied');
    if (sidOnly.outcome === 'applied') {
      expect(sidOnly.browserSessions).toBe(1);
    }
    const revoked = await owner.query<{ status: string }>(
      `SELECT status::text FROM uts.browser_sessions WHERE id = $1`,
      [browserA]
    );
    expect(revoked.rows[0]?.status).toBe('revoked');
  });

  it('user logout ends every browser and device session of the OpenAI account, keeps sign_in_methods, and deduplicates jti replays', async () => {
    const sub = `sub-user-${randomUUID()}`;
    const otherSub = `sub-other-${randomUUID()}`;
    const email = `user-${randomUUID()}@example.com`;
    const otherEmail = `other-${randomUUID()}@example.com`;
    const accountId = await seedOpenAiAccount(sub, email);
    await seedOpenAiAccount(otherSub, otherEmail);

    const browser1 = await signInWithOpenAi(sub, email, 'sid-u1');
    const browser2 = await signInWithOpenAi(sub, email, 'sid-u2');
    const otherBrowser = await signInWithOpenAi(otherSub, otherEmail, 'sid-other');
    const grant1 = await mintNativeDeviceFromBrowser(accountId, browser1);

    // Seed an unredeemed first-party native authorization code (exercises scope='user' delete guard).
    const userNativeCodeHash = sha256(randomUUID());
    const userNativeCode = await store.transaction(tx =>
      issueCode(
        tx,
        {
          environment,
          codeHash: userNativeCodeHash,
          client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: randomBytes(32) },
          accountId,
          browserSessionId: browser1,
          redirectUri: 'http://127.0.0.1:8787/callback',
          audiences: ['kilo-api'],
          scopes: ['kilo-api:user.read'],
          orgId: null,
          codeChallenge: randomBytes(32).toString('base64url'),
          authTime: new Date(),
          amr: ['oauth'],
        },
        null,
        null
      )
    );
    expect(userNativeCode.outcome).toBe('issued');

    // Seed approved first-party AND third-party (https://) device codes plus an active third-party grant family.
    const tpClientId = `https://tp-${randomUUID()}.example.com/client.json`;
    await owner.query(
      `INSERT INTO uts.third_party_clients (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
       VALUES ($1, 'TP Client', ARRAY['https://tp.example.com/cb'], '{}'::jsonb, now(), now() + interval '1 day')`,
      [tpClientId]
    );
    const consentGate = await insertGatePass(owner, accountId, 'third_party_approve', browser1);
    const consentId = randomUUID();
    await owner.query(
      `INSERT INTO uts.third_party_consents (id, account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, $3, ARRAY['kilo-api:user.read']::uts.scope_set, $4)`,
      [consentId, accountId, tpClientId, consentGate]
    );
    const tpFamilyId = randomUUID();
    await owner.query(
      `INSERT INTO uts.third_party_grant_families (id, account_id, client_id, consent_id, scopes, auth_time, amr, expires_at)
       VALUES ($1, $2, $3, $4, ARRAY['kilo-api:user.read']::uts.scope_set, now(), ARRAY['oauth']::uts.auth_method[], now() + interval '30 days')`,
      [tpFamilyId, accountId, tpClientId, consentId]
    );
    const fpDeviceGate = await insertGatePass(owner, accountId, 'device_approve', browser1);
    const tpDeviceGate = await insertGatePass(owner, accountId, 'device_approve', browser2);
    const fpDeviceCodeHash = sha256(randomUUID());
    const tpDeviceCodeHash = sha256(randomUUID());
    await owner.query(
      `INSERT INTO uts.device_codes (
         device_code_hash, user_code_hash, client_id, scopes, status, account_id,
         gate_pass_id, approved_at, auth_time, amr, expires_at
       ) VALUES
         ($1, $2, 'kilo-cli', ARRAY['kilo-api:user.read']::uts.scope_set, 'approved', $3, $4, now(), now(), ARRAY['oauth']::uts.auth_method[], now() + interval '10 minutes'),
         ($5, $6, $7, ARRAY['kilo-api:user.read']::uts.scope_set, 'approved', $3, $8, now(), now(), ARRAY['oauth']::uts.auth_method[], now() + interval '10 minutes')`,
      [
        fpDeviceCodeHash,
        sha256(randomUUID()),
        accountId,
        fpDeviceGate,
        tpDeviceCodeHash,
        sha256(randomUUID()),
        tpClientId,
        tpDeviceGate,
      ]
    );

    const jti = `jti-user-${randomUUID()}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const first = await store.transaction(tx =>
      applyBackchannelLogout(tx, environment, {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti,
        exp: nowSec + 120,
        sub,
      })
    );
    expect(first.outcome).toBe('applied');
    if (first.outcome === 'applied') {
      expect(first.scope).toBe('user');
      expect(first.browserSessions).toBe(2);
      expect(first.deviceGrants).toBe(1);
    }

    // Both victim browser sessions are revoked; other user's session is untouched; sign_in_methods stays intact.
    const victimBrowsers = await owner.query<{ id: string; status: string }>(
      `SELECT id, status::text FROM uts.browser_sessions WHERE id = ANY($1::uuid[])`,
      [[browser1, browser2]]
    );
    expect(victimBrowsers.rows.every(r => r.status === 'revoked')).toBe(true);
    const otherStatus = await owner.query<{ status: string }>(
      `SELECT status::text FROM uts.browser_sessions WHERE id = $1`,
      [otherBrowser]
    );
    expect(otherStatus.rows[0]?.status).toBe('active');
    const methodCount = await owner.query(
      `SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'openai' AND provider_subject = $2`,
      [accountId, sub]
    );
    expect(methodCount.rowCount).toBe(1);

    // User signs back in after logout -> gets a new active session.
    const freshBrowser = await signInWithOpenAi(sub, email, 'sid-after-logout');

    // Replaying the same jti must NOT revoke freshBrowser and must return the original feed entries.
    const replay = await store.transaction(tx =>
      applyBackchannelLogout(tx, environment, {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti,
        exp: nowSec + 120,
        sub,
      })
    );
    expect(replay.outcome).toBe('replayed');
    expect(replay.feedEntries).toEqual(first.feedEntries);

    const freshStatus = await owner.query<{ status: string }>(
      `SELECT status::text FROM uts.browser_sessions WHERE id = $1`,
      [freshBrowser]
    );
    expect(freshStatus.rows[0]?.status).toBe('active');

    const grantStatus = await owner.query<{ status: string }>(
      `SELECT status::text FROM uts.refresh_grants WHERE id = $1`,
      [grant1]
    );
    expect(grantStatus.rows[0]?.status).toBe('revoked');

    const userCodeRemaining = await owner.query(
      `SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1`,
      [userNativeCodeHash]
    );
    expect(userCodeRemaining.rowCount).toBe(0);

    const userDeviceCodes = await owner.query<{ hash: Buffer; status: string }>(
      `SELECT device_code_hash AS hash, status::text FROM uts.device_codes WHERE device_code_hash = ANY($1::bytea[])`,
      [[fpDeviceCodeHash, tpDeviceCodeHash]]
    );
    expect(userDeviceCodes.rows.every(r => r.status === 'denied')).toBe(true);

    const tpFamilyStatus = await owner.query<{ status: string }>(
      `SELECT status::text FROM uts.third_party_grant_families WHERE id = $1`,
      [tpFamilyId]
    );
    expect(tpFamilyStatus.rows[0]?.status).toBe('revoked');

    // Defense in depth: a forged `kid` entry in stored receipt JSON is stripped by verifiedFeedEntries on replay.
    const forgedJti = `jti-forged-feed-${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.backchannel_logout_tokens (issuer, client_id, jti, expires_at, feed_entries)
       VALUES ($1, $2, $3, now() + interval '2 minutes', $4::jsonb)`,
      [
        ISSUER,
        CLIENT_ID,
        forgedJti,
        JSON.stringify([
          {
            kind: 'kid',
            id: 'forged-signing-key',
            revokedBefore: null,
            revokedAt: Date.now(),
            expiresAt: Date.now() + 60_000,
          },
        ]),
      ]
    );
    const forgedReplay = await store.transaction(tx =>
      applyBackchannelLogout(tx, environment, {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: forgedJti,
        exp: nowSec + 120,
        sub,
      })
    );
    expect(forgedReplay).toEqual({ outcome: 'replayed', feedEntries: [] });
  });

  it('user logout ends active runtime parents and sandbox grants and advances the subject cutoff', async () => {
    const sub = `sub-revoke-${randomUUID()}`;
    const email = `revoke-${randomUUID()}@example.com`;
    const accountId = await seedOpenAiAccount(sub, email);
    const parentId = randomUUID();
    await owner.query(
      `INSERT INTO uts.session_ingest_runtime_parents
         (id, kind, environment, account_id, root_session_id, expires_at)
       VALUES ($1, 'bot_lease', 'development', $2, $3, now() + interval '1 hour')`,
      [parentId, accountId, `ses_${randomBytes(13).toString('hex')}`]
    );
    const sandbox = await owner.query<{ id: string }>(
      `INSERT INTO uts.sandbox_grants (account_id, sandbox_session_id, authorization_id,
         allocation_id, allowed_scopes, expires_at)
       VALUES ($1, $2, 'auth', 'alloc', '{kilo-api:profile.read}', now() + interval '1 hour')
       RETURNING id`,
      [accountId, `sandbox-${randomUUID()}:0`]
    );
    const sandboxId = sandbox.rows[0].id;

    const nowSec = Math.floor(Date.now() / 1000);
    const result = await store.transaction(tx =>
      applyBackchannelLogout(tx, environment, {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: `jti-revoke-${randomUUID()}`,
        exp: nowSec + 120,
        sub,
      })
    );
    expect(result.outcome).toBe('applied');
    if (result.outcome === 'applied') {
      expect(result.scope).toBe('user');
      expect(
        result.feedEntries.some(entry => entry.kind === 'runtime_lease' && entry.id === parentId)
      ).toBe(true);
      expect(
        result.feedEntries.some(entry => entry.kind === 'sandbox_grant' && entry.id === sandboxId)
      ).toBe(true);
      expect(
        result.feedEntries.some(
          entry => entry.kind === 'subject' && entry.id === accountId && entry.revokedBefore > 0
        )
      ).toBe(true);
    }

    const parent = await owner.query<{ ended_at: string | null }>(
      `SELECT ended_at::text FROM uts.session_ingest_runtime_parents WHERE id = $1`,
      [parentId]
    );
    expect(parent.rows[0]?.ended_at).not.toBeNull();
    const sandboxGrant = await owner.query<{ status: string; ended_at: string | null }>(
      `SELECT status::text, ended_at::text FROM uts.sandbox_grants WHERE id = $1`,
      [sandboxId]
    );
    expect(sandboxGrant.rows[0]?.status).toBe('ended');
    expect(sandboxGrant.rows[0]?.ended_at).not.toBeNull();
    const cutoff = await owner.query<{ revoked_before: string; account_cutoff: string }>(
      `SELECT r.revoked_before::text AS revoked_before, a.revoked_before::text AS account_cutoff
       FROM uts.revocations AS r JOIN uts.accounts AS a ON a.id = r.subject_id
       WHERE r.kind = 'subject' AND r.subject_id = $1`,
      [accountId]
    );
    expect(cutoff.rows[0]?.revoked_before).not.toBeNull();
    expect(cutoff.rows[0]?.account_cutoff).toBe(cutoff.rows[0]?.revoked_before);
  });

  it('preserves provider_issuer and provider_sid across pending signup completion', async () => {
    const providerStore = identityStoreProviderSignIn(store, authorityFixture.sso, {
      orgs: authorityFixture.orgs,
    });
    const sub = `sub-signup-${randomUUID()}`;
    const email = `signup-${randomUUID()}@example.com`;
    const pending = await providerStore.beginSignUp({
      environment,
      provider: 'openai',
      subject: sub,
      email,
      emailProven: true,
      method: 'oauth',
      turnstilePassed: true,
      returnTo: '/app',
      clientId: CLIENT_ID,
      hostedDomain: null,
      name: 'New User',
      imageUrl: null,
      providerIssuer: ISSUER,
      providerSid: 'sid-from-signup',
    });
    if (pending === null) throw new Error('expected a pending sign-up');

    const accountId = await seedOpenAiAccount(sub, email);
    const completed = await providerStore.completeSignUp({
      environment,
      id: pending.id,
      cookieHash: sha256(pending.secret),
      expectedAccount: accountId,
      sessionTokenHash: sha256(randomUUID()),
      network,
    });
    expect(completed.outcome).toBe('signed_in');
    if (completed.outcome !== 'signed_in') throw new Error('expected signed_in');

    const row = await owner.query<{
      provider_issuer: string | null;
      provider_client_id: string | null;
      provider_sid: string | null;
    }>(
      `SELECT provider_issuer, provider_client_id, provider_sid FROM uts.browser_sessions WHERE id = $1`,
      [completed.signedIn.sessionId]
    );
    expect(row.rows[0]).toEqual({
      provider_issuer: ISSUER,
      provider_client_id: CLIENT_ID,
      provider_sid: 'sid-from-signup',
    });
  });

  it('session logout ends only the parked sign-ups of its sid', async () => {
    const sub = `sub-parked-${randomUUID()}`;
    const sid = `sid-${randomUUID()}`;
    const target = await parkSignUp(sub, sid);
    const otherSid = await parkSignUp(sub, `sid-${randomUUID()}`);
    const noSid = await parkSignUp(sub, null);
    const otherClient = await parkSignUp(sub, sid, { clientId: 'oaiapp_other_client' });

    // A sid that names another subject belongs to nobody in this token.
    await logOut({ sid, sub: `sub-stranger-${randomUUID()}` });
    expect(await target.isLive()).toBe(true);

    // No account exists yet, so the parked row is the only state this logout can end.
    expect(await logOut({ sid, sub })).toMatchObject({ outcome: 'applied', accounts: 0 });
    expect(await target.isLive()).toBe(false);
    expect(await otherSid.isLive()).toBe(true);
    expect(await noSid.isLive()).toBe(true);
    expect(await otherClient.isLive()).toBe(true);

    // The card posts after the logout: the account can exist by then, but no session starts.
    const accountId = await seedOpenAiAccount(sub, target.email);
    expect(await target.complete(accountId)).toEqual({ outcome: 'expired' });
    expect(await sessionStatuses(accountId)).toEqual([]);
    expect(await otherSid.complete(accountId)).toMatchObject({ outcome: 'signed_in' });
  });

  it('sid-only logout ends the parked sign-up without a sub', async () => {
    const sid = `sid-${randomUUID()}`;
    const target = await parkSignUp(`sub-parked-${randomUUID()}`, sid);
    await logOut({ sid });
    expect(await target.isLive()).toBe(false);
  });

  it('user logout ends every parked OpenAI sign-up of the sub, and a replay ends no newer one', async () => {
    const sub = `sub-parked-${randomUUID()}`;
    const withSid = await parkSignUp(sub, `sid-${randomUUID()}`);
    const withoutSid = await parkSignUp(sub, null);
    const otherSub = await parkSignUp(`sub-parked-${randomUUID()}`, null);
    const otherProvider = await parkSignUp(sub, null, { provider: 'google' });
    const jti = `jti-parked-${randomUUID()}`;

    expect(await logOut({ sub }, jti)).toMatchObject({ outcome: 'applied', scope: 'user' });
    expect(await withSid.isLive()).toBe(false);
    expect(await withoutSid.isLive()).toBe(false);
    expect(await otherSub.isLive()).toBe(true);
    expect(await otherProvider.isLive()).toBe(true);

    const accountId = await seedOpenAiAccount(sub, withSid.email);
    expect(await withSid.complete(accountId)).toEqual({ outcome: 'expired' });
    expect(await sessionStatuses(accountId)).toEqual([]);

    const newer = await parkSignUp(sub, null);
    expect(await logOut({ sub }, jti)).toMatchObject({ outcome: 'replayed' });
    expect(await newer.isLive()).toBe(true);
  });

  it.each([
    ['a live', false],
    ['an expired', true],
  ])(
    'waits for a completion that holds %s parked row, then revokes its session',
    async (_name, expires) => {
      const sub = `sub-parked-${randomUUID()}`;
      const sid = `sid-${randomUUID()}`;
      const parked = await parkSignUp(sub, sid);
      const accountId = await seedOpenAiAccount(sub, parked.email);
      const racer = await db.connect('uts_app_b');
      const { rows } = await racer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');

      const { completed, logout } = await new IdentityStore(racer).transaction(async tx => {
        // The completion judges expiry by its transaction's start, so the row is live for it and
        // already expired for the logout, which starts later.
        if (expires)
          await owner.query(
            `UPDATE uts.sign_in_pending_signups SET expires_at = clock_timestamp() WHERE id = $1`,
            [parked.id]
          );
        const completed = await completeSignUp(tx, parked.completion(accountId), {
          checkedAccountId: accountId,
          checkedDomain: 'example.com',
          required: false,
          liveAuthority: async () => ({ outcome: 'not_found' as const }),
        });
        const logout = logOut({ sid });
        await waitForLockWaiters(owner, rows[0].pid, 1);
        return { completed, logout };
      });

      expect(completed.outcome).toBe('signed_in');
      expect(await logout).toMatchObject({ outcome: 'applied', browserSessions: 1 });
      expect(await sessionStatuses(accountId)).toEqual(['revoked']);
    }
  );

  it('refuses to park a sign-up of a session that is already logged out', async () => {
    const sub = `sub-parked-${randomUUID()}`;
    const sid = `sid-${randomUUID()}`;
    await logOut({ sid });
    expect(await beginParkedSignUp(sub, sid)).toBeNull();
    // Another session of the user, and the same `sid` of another client, are not logged out.
    expect(await beginParkedSignUp(sub, `sid-${randomUUID()}`)).not.toBeNull();
    expect(await beginParkedSignUp(sub, sid, { clientId: 'oaiapp_other_client' })).not.toBeNull();

    // A marker ends after 15 minutes, and a later logout of the same session still counts.
    await owner.query(
      `UPDATE uts.backchannel_logout_tokens SET expires_at = now() - interval '1 second'
       WHERE jti LIKE 'uts:bcl-sid:' || encode(sha256(convert_to($1, 'UTF8')), 'hex') || ':%'`,
      [sid]
    );
    expect(await beginParkedSignUp(sub, sid)).not.toBeNull();
    await logOut({ sid });
    expect(await beginParkedSignUp(sub, sid)).toBeNull();
  });

  it('refuses to park a sign-up whose flow started before a user logout, not a newer one', async () => {
    const sub = `sub-parked-${randomUUID()}`;
    const flowStartedAt = await startedFlow();
    await logOut({ sub });
    expect(await beginParkedSignUp(sub, null, { flowStartedAt })).toBeNull();
    expect(await beginParkedSignUp(sub, `sid-${randomUUID()}`, { flowStartedAt })).toBeNull();
    expect(
      await beginParkedSignUp(`sub-parked-${randomUUID()}`, null, { flowStartedAt })
    ).not.toBeNull();
    expect(
      await beginParkedSignUp(sub, null, { flowStartedAt, provider: 'google' })
    ).not.toBeNull();

    const newer = await startedFlow();
    expect(await beginParkedSignUp(sub, null, { flowStartedAt: newer })).not.toBeNull();
    // A second user logout covers the newer flow too.
    await logOut({ sub });
    expect(await beginParkedSignUp(sub, null, { flowStartedAt: newer })).toBeNull();
  });

  it.each(['sid', 'sub'] as const)(
    'makes a sign-up wait for a %s logout in progress, then refuses it',
    async kind => {
      const sub = `sub-parked-${randomUUID()}`;
      const sid = `sid-${randomUUID()}`;
      const flowStartedAt = await startedFlow();
      const racer = await db.connect('uts_app_b');
      const { rows } = await racer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const { parked } = await new IdentityStore(racer).transaction(async tx => {
        await applyBackchannelLogout(tx, environment, {
          issuer: ISSUER,
          clientId: CLIENT_ID,
          jti: `jti-parked-${randomUUID()}`,
          exp: Math.floor(Date.now() / 1000) + 120,
          ...(kind === 'sid' ? { sid } : { sub }),
        });
        const parked = beginParkedSignUp(sub, sid, { flowStartedAt });
        await waitForLockWaiters(owner, rows[0].pid, 1);
        return { parked };
      });
      expect(await parked).toBeNull();
    }
  );

  it.each(['sid', 'sub'] as const)(
    'refuses the sign-in of an existing account after a %s logout during its callback',
    async kind => {
      const sub = `sub-flight-${randomUUID()}`;
      const sid = `sid-${randomUUID()}`;
      const email = `flight-${randomUUID()}@example.com`;
      const accountId = await seedOpenAiAccount(sub, email);
      const inFlight = await startOpenAiSignIn(sub, email, sid);

      await logOut(kind === 'sid' ? { sid, sub } : { sub });
      expect(await inFlight.complete()).toEqual({ outcome: 'invalid_state' });
      expect(await sessionStatuses(accountId)).toEqual([]);
      // The refusal spends the flow, so the callback cannot be replayed.
      expect(await inFlight.complete()).toEqual({ outcome: 'invalid_state' });

      // A new sign-in, with its new upstream session, is not affected.
      await signInWithOpenAi(sub, email, `sid-${randomUUID()}`);
      expect(await sessionStatuses(accountId)).toEqual(['active']);
    }
  );

  it.each(['sid', 'sub'] as const)(
    'makes the sign-in of an existing account wait for a %s logout in progress, then refuses it',
    async kind => {
      const sub = `sub-flight-${randomUUID()}`;
      const sid = `sid-${randomUUID()}`;
      const email = `flight-${randomUUID()}@example.com`;
      const accountId = await seedOpenAiAccount(sub, email);
      const inFlight = await startOpenAiSignIn(sub, email, sid);
      const racer = await db.connect('uts_app_b');
      const { rows } = await racer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');

      const { completion } = await new IdentityStore(racer).transaction(async tx => {
        await applyBackchannelLogout(tx, environment, {
          issuer: ISSUER,
          clientId: CLIENT_ID,
          jti: `jti-flight-${randomUUID()}`,
          exp: Math.floor(Date.now() / 1000) + 120,
          ...(kind === 'sid' ? { sid } : { sub }),
        });
        const completion = inFlight.complete();
        await waitForLockWaiters(owner, rows[0].pid, 1);
        return { completion };
      });

      expect(await completion).toEqual({ outcome: 'invalid_state' });
      expect(await sessionStatuses(accountId)).toEqual([]);
    }
  );

  it.each(['sid', 'sub'] as const)(
    'makes a %s logout wait for a sign-in in progress, then revokes its session',
    async kind => {
      const sub = `sub-flight-${randomUUID()}`;
      const sid = `sid-${randomUUID()}`;
      const email = `flight-${randomUUID()}@example.com`;
      const accountId = await seedOpenAiAccount(sub, email);
      const inFlight = await startOpenAiSignIn(sub, email, sid);
      const racer = await db.connect('uts_app_b');
      const { rows } = await racer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');

      const { completed, logout } = await new IdentityStore(racer).transaction(async tx => {
        const sso = {
          checkedAccountId: accountId,
          checkedDomain: 'example.com',
          required: false,
          liveAuthority: async () => ({ outcome: 'not_found' as const }),
        };
        const completed = await completeFlow(tx, { ...inFlight.input, sso }, null);
        const logout = logOut(kind === 'sid' ? { sid } : { sub });
        await waitForLockWaiters(owner, rows[0].pid, 1);
        return { completed, logout };
      });

      expect(completed.outcome).toBe('signed_in');
      expect(await logout).toMatchObject({ outcome: 'applied', browserSessions: 1 });
      expect(await sessionStatuses(accountId)).toEqual(['revoked']);
    }
  );

  it('still links an OpenAI method whose upstream session was logged out', async () => {
    const accountId = await insertAccount(owner);
    const sub = `sub-link-${randomUUID()}`;
    const sid = `sid-${randomUUID()}`;
    const gatePassId = await insertGatePass(owner, accountId, 'method_add');
    const { rows } = await owner.query<{ token_hash: Buffer }>(
      `SELECT session.token_hash FROM uts.browser_sessions AS session
       JOIN uts.gate_passes AS pass ON pass.browser_session_id = session.id WHERE pass.id = $1`,
      [gatePassId]
    );
    const signIn = identityStoreProviderSignIn(store, authorityFixture.sso);
    const { input } = await startOpenAiSignIn(sub, `link-${randomUUID()}@example.com`, sid);
    const link = { ...input, stateHash: sha256(randomUUID()) };
    const started = await signIn.startFlow({
      environment,
      stateHash: link.stateHash,
      binderHash: link.binderHash,
      provider: 'openai',
      intent: { kind: 'link', sessionTokenHash: rows[0].token_hash, gatePassId },
      ssoDomain: null,
      ssoConnectionId: null,
      ssoConfirmed: null,
      returnTo: '/signin/done',
    });
    expect(started.outcome).toBe('started');
    await logOut({ sid });
    expect((await signIn.completeFlow(link)).outcome).toBe('linked');
  });

  it('protects backchannel_logout_tokens from early delete and UPDATE, and cleans expired rows in maintenance', async () => {
    const liveJti = `live-${randomUUID()}`;
    const expiredJti = `expired-${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.backchannel_logout_tokens (issuer, client_id, jti, expires_at)
       VALUES ($1, $2, $3, now() + interval '2 minutes'),
              ($1, $2, $4, now() - interval '1 second')`,
      [ISSUER, CLIENT_ID, liveJti, expiredJti]
    );

    // uts_app has no UPDATE privilege on backchannel_logout_tokens.
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.backchannel_logout_tokens SET feed_entries = '[]'::jsonb WHERE jti = $1`,
          [liveJti]
        )
      )
    ).toBe('42501');

    // uts_app cannot delete an unexpired receipt.
    expect(
      await sqlStateOf(() =>
        app.query(`DELETE FROM uts.backchannel_logout_tokens WHERE jti = $1`, [liveJti])
      )
    ).toBe('23514');

    // Maintenance deletes expired receipts and leaves live ones.
    const counts = await store.transaction(tx => maintainOAuthRows(tx));
    expect(
      counts.find(c => c.kind === 'backchannel_logout_tokens')?.deleted
    ).toBeGreaterThanOrEqual(1);

    const remaining = await owner.query<{ jti: string }>(
      `SELECT jti FROM uts.backchannel_logout_tokens WHERE jti = ANY($1::text[])`,
      [[liveJti, expiredJti]]
    );
    expect(remaining.rows.map(r => r.jti)).toEqual([liveJti]);
  });
});
