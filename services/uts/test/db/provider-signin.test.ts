import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { maintainRows } from '../../src/audit/outbox';
import { IdentityStore } from '../../src/db/client';
import { deviceRenewalReturnTo } from '../../src/signin/device/continuation';
import { sendLimitAddress } from '../../src/signin/email/address';
import {
  issueMailboxRecovery,
  openMailboxRecovery,
  readMailboxRecovery,
} from '../../src/signin/email/recovery';
import { openBrowserTierAGatePass, tierBChecks } from '../../src/signin/gates-store';
import { signInWithMethod } from '../../src/signin/identity-settlement';
import {
  ssoConnectionCard,
  ssoConnectionOf,
  ssoDispatchOf,
} from '../../src/signin/providers/flow-store';
import { maintainProviderSignInRows } from '../../src/signin/providers/maintenance';
import { countEmailStartPlayDecode } from '../../src/signin/rate-store';
import {
  type FlowIntent,
  type FlowProvider,
  type ProviderIdentity,
  type ProviderSignInStore,
  type StartEmailResult,
  type StartFlowResult,
  identityStoreProviderSignIn,
} from '../../src/signin/providers/store';
import { identityStoreSignIn, type NetworkContext } from '../../src/signin/store';
import { memoizeSsoAuthority, resetSsoAuthorityCache } from '../../src/sso-authority/cache';
import { localSsoActivation } from '../../src/subjects/selected-sso';
import {
  ssoAuthorityForConnection,
  type OrgsDirectory,
  type SsoAuthority,
} from '../../src/sso-authority/ports';
import {
  TestDatabase,
  insertAccount,
  insertGatePass,
  sqlStateOf,
  waitForLockWaiters,
  withPacificDayTransaction,
} from './harness';
import { AuthorityFixture, unavailableSsoAuthority } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The provider, SSO and email sign-in functions (migrations 0009 and 0018) through the Worker's
 * own statements (`src/signin/providers/store.ts`), run as the app login. The Worker checks the
 * provider's answer before these statements; here the identities are fixtures. Fixtures other
 * slices write (accounts, SSO connections and domains, sessions, gate passes) are inserted as the
 * owner.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let store: ProviderSignInStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  store = identityStoreProviderSignIn(new IdentityStore(app), authorityFixture.sso, {
    orgs: authorityFixture.orgs,
  });
});
afterAll(() => db.drop());

const environment = 'development';
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');
const hashKey = randomBytes(32);
const keyed = (label: string, value: string) =>
  createHmac('sha256', hashKey).update(`${label}:${value}`).digest();
const network: NetworkContext = {
  userAgent: 'test browser',
  clientIp: '192.0.2.10',
  asn: 64500,
  country: 'DE',
  city: 'Berlin',
};
const address = () => `${randomBytes(5).toString('hex')}@example.com`;
/** The send-limit hash of an address: its `+tag`-free mailbox under the address label. */
const limitKey = (email: string) => keyed('kilo-uts-email', sendLimitAddress(email));
/** Where a code typed without its start's binder returns in these cases. */
const UNBOUND_RETURN = '/unbound';

beforeEach(async () => {
  // Every case starts with its own per-network start window; the cap has a test of its own.
  await owner.query('DELETE FROM uts.network_email_sign_in_starts');
  await owner.query('DELETE FROM uts.network_email_start_attestations');
  await owner.query('DELETE FROM uts.email_start_play_decode_budget');
});

const AuditRowSchema = z.object({ event_type: z.string(), event: z.unknown() });

async function auditRows(accountId: string) {
  const result = await owner.query(
    'SELECT event_type, event FROM uts.audit_events WHERE account_id = $1 ORDER BY id',
    [accountId]
  );
  return result.rows.map(row => {
    const parsed = AuditRowSchema.parse(row);
    return { type: parsed.event_type, event: AuditEventSchema.parse(parsed.event) };
  });
}

async function auditTypes(accountId: string): Promise<string[]> {
  return (await auditRows(accountId)).map(row => row.type);
}

async function accountWithEmail(email: string, status: 'active' | 'blocked' = 'active') {
  const id = `oauth/test-${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.accounts (id, primary_email, status, blocked_at)
     VALUES ($1, $2, $3::uts.account_status, CASE WHEN $3::text = 'blocked' THEN now() END)`,
    [id, email, status]
  );
  return id;
}

async function seedMethod(
  accountId: string,
  provider: FlowProvider | 'email',
  subject: string,
  email?: string,
  connection?: string
) {
  await owner.query(
    `insert into uts.sign_in_methods (account_id, provider, provider_subject, verified_email,
       workos_connection_id)
    values ($1,$2,$3,$4,$5)`,
    [accountId, provider, subject, email ?? null, connection ?? null]
  );
}

async function accountWithEmailMethod(email: string) {
  const accountId = await accountWithEmail(email);
  await seedMethod(accountId, 'email', email, email);
  return accountId;
}

async function browserSession(accountId: string): Promise<{ id: string; token: string }> {
  const value = token();
  const result = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, proven_auth_time, amr,
       idle_expires_at, expires_at)
     VALUES ($1, $2, now(), now(), '{passkey}', now() + interval '14 days', now() + interval '30 days')
     RETURNING id`,
    [accountId, sha256(value)]
  );
  return { id: result.rows[0].id, token: value };
}

type Flow = { state: string; binder: string; provider: FlowProvider };
type StartAttempt = { flow: Flow; result: StartFlowResult };

async function startFlow(
  provider: FlowProvider,
  options: {
    intent?: FlowIntent;
    ssoDomain?: string;
    ssoConnectionId?: string;
    ssoConfirmed?: { organizationId: string; domains: readonly string[] };
    returnTo?: string;
  } = {}
): Promise<StartAttempt> {
  const flow: Flow = { state: token(), binder: token(), provider };
  const result = await store.startFlow({
    environment,
    stateHash: sha256(flow.state),
    binderHash: sha256(flow.binder),
    provider,
    intent: options.intent ?? { kind: 'sign_in' },
    ssoDomain: options.ssoDomain ?? null,
    ssoConnectionId: options.ssoConnectionId ?? null,
    ssoConfirmed: options.ssoConfirmed ?? null,
    returnTo: options.returnTo ?? '/authorize?client_id=kilo-cli',
  });
  return { flow, result };
}

async function complete(flow: Flow, identity: Partial<ProviderIdentity>, binder = flow.binder) {
  const sessionToken = token();
  const result = await store.completeFlow({
    environment,
    stateHash: sha256(flow.state),
    binderHash: sha256(binder),
    provider: flow.provider,
    identity: {
      subject: randomUUID(),
      email: null,
      emailProven: false,
      workosConnectionId: null,
      workosOrganizationId: null,
      ...identity,
    },
    sessionTokenHash: sha256(sessionToken),
    network,
  });
  return { result, sessionToken };
}

async function signIn(provider: FlowProvider, identity: Partial<ProviderIdentity>) {
  const { flow, result } = await startFlow(provider);
  expect(result).toEqual({ outcome: 'started', workosConnectionId: null });
  return (await complete(flow, identity)).result;
}

async function sessionRow(tokenValue: string) {
  const result = await owner.query(
    `SELECT account_id, amr::text[] AS amr, status, host(client_ip) AS client_ip, country
     FROM uts.browser_sessions WHERE token_hash = $1`,
    [sha256(tokenValue)]
  );
  return result.rows[0];
}

/** The WorkOS ids a session recorded from its verified profile (migration 0013). */
async function sessionSso(tokenValue: string) {
  const result = await owner.query(
    `SELECT amr::text[] AS amr, sso_connection_id, sso_organization_id, selected_sso_activation
     FROM uts.browser_sessions WHERE token_hash = $1`,
    [sha256(tokenValue)]
  );
  return result.rows[0];
}

it('transfers one OAuth flow and keeps its challenge separate from ordinary email', async () => {
  const { flow } = await startFlow('linkedin');
  const email = address();
  const links = [token(), token()];
  const binderHash = sha256(token());
  const codeHash = keyed('kilo-uts-email-code', `${email}:123456`);
  const emailHash = keyed('kilo-uts-email', email);
  const sendLimitHash = limitKey(email);
  const returnTo = '/authorize?client_id=kilo-cli';
  const expiresAt = new Date(Date.now() + 90_000);
  const recovery = {
    sealed: 'opaque-recovery-fixture',
    expiresAt,
    provider: 'linkedin' as const,
    stateHash: sha256(flow.state),
    binderHash: sha256(flow.binder),
  };
  const start = {
    environment,
    email,
    emailHash,
    sendLimitHash,
    codeHash,
    binderHash,
    returnTo,
    clientIp: network.clientIp,
    turnstilePassed: true,
    recovery,
  } as const;
  const clients = await Promise.all([db.connect('uts_app_a'), db.connect('uts_app_a')]);
  const [one, two] = clients.map(client =>
    identityStoreProviderSignIn(new IdentityStore(client), authorityFixture.sso, {
      orgs: authorityFixture.orgs,
    })
  );
  try {
    const results = await Promise.all(
      links.map((link, index) =>
        (index === 0 ? one : two).startEmail({ ...start, linkHash: sha256(link) })
      )
    );
    expect(results.map(x => x.outcome).sort()).toEqual(['invalid_recovery', 'stored']);
    const winner = results.findIndex(x => x.outcome === 'stored');
    expect(results[winner]).toMatchObject({ expiresAt });
    const link = links[winner];
    const row = await app.query(
      `SELECT purpose FROM uts.email_codes WHERE link_hash = $1 AND status = 'pending'`,
      [sha256(link)]
    );
    expect(row.rows).toEqual([{ purpose: 'mailbox_recovery' }]);
    const legacy = await app.query(
      `SELECT id FROM uts.email_codes WHERE purpose = 'sign_in' AND status = 'pending'
       AND (link_hash = $1 OR (email_hash = $2 AND code_hash = $3))`,
      [sha256(link), emailHash, codeHash]
    );
    expect(legacy.rowCount).toBe(0);
    const quota = await app.query(
      `SELECT sent_in_hour, links_in_hour, status FROM uts.email_code_limits
       WHERE purpose = 'sign_in' AND email_hash = $1`,
      [sendLimitHash]
    );
    expect(quota.rows).toEqual([{ sent_in_hour: 1, links_in_hour: 0, status: 'open' }]);
    const challenge = {
      environment,
      network,
      sessionTokenHash: sha256(token()),
      redeemOnly: true,
    } as const;
    const code = {
      ...challenge,
      emailHash,
      sendLimitHash,
      codeHash,
      purpose: 'mailbox_recovery' as const,
      unboundReturnTo: '/signin/done',
    };
    const follow = { ...challenge, linkHash: sha256(link), otherBrowser: true };
    expect(await store.readRecoveryDeadline({ emailHash, binderHashes: [binderHash] })).toEqual(
      expiresAt
    );
    expect(
      await store.readRecoveryDeadline({ emailHash, binderHashes: [sha256(token())] })
    ).toBeUndefined();
    expect(
      await store.verifyEmailCode({
        ...code,
        binderHashes: [binderHash],
        codeHash: keyed('kilo-uts-email-code', `${email}:987654`),
      })
    ).toMatchObject({
      outcome: 'invalid_code',
      entriesLeft: 4,
      bound: true,
      recoveryDeadline: expiresAt,
    });
    expect(await store.verifyEmailCode({ ...code, binderHashes: [] })).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 0,
      returnTo: null,
      bound: false,
    });
    expect(await store.completeEmailLink({ ...follow, binderHash: null })).toEqual({
      outcome: 'invalid_link',
    });
    const ordinaryHash = keyed('kilo-uts-email-code', `${email}:654321`);
    const ordinaryBinder = sha256(token());
    const ordinary = await store.startEmail({
      ...start,
      recovery: undefined,
      codeHash: ordinaryHash,
      binderHash: ordinaryBinder,
      linkHash: sha256(token()),
    });
    if (ordinary.outcome !== 'stored') throw new Error('ordinary challenge was not stored');
    await store.settleEmailStart({ emailHash, sendLimitHash, id: ordinary.id, delivered: true });

    const binderHashes = [binderHash, ordinaryBinder];
    expect(
      await store.verifyEmailCode({ ...code, binderHashes, codeHash: ordinaryHash })
    ).toMatchObject({ outcome: 'invalid_code', bound: true });
    expect(
      await store.verifyEmailCode({ ...code, binderHashes, purpose: 'sign_in' })
    ).toMatchObject({ outcome: 'invalid_code', bound: true });
    expect(
      await store.verifyEmailCode({
        ...code,
        binderHashes,
        purpose: 'sign_in',
        codeHash: ordinaryHash,
      })
    ).toEqual({ outcome: 'redeemed_email', email, returnTo, turnstilePassed: true, bound: true });
    const redeemed = await Promise.all([
      one.verifyEmailCode({ ...code, binderHashes: [binderHash] }),
      two.completeEmailLink({ ...follow, binderHash }),
    ]);
    expect(redeemed.filter(x => x.outcome === 'redeemed_email')).toEqual([
      {
        outcome: 'redeemed_email',
        email,
        returnTo,
        turnstilePassed: true,
        bound: true,
        mailboxRecovery: recovery.sealed,
      },
    ]);
    expect(
      await store.readRecoveryDeadline({ emailHash, binderHashes: [binderHash] })
    ).toBeUndefined();
    const { flow: secondFlow } = await startFlow('linkedin');
    const second = {
      ...start,
      recovery: {
        ...recovery,
        stateHash: sha256(secondFlow.state),
        binderHash: sha256(secondFlow.binder),
      },
    };
    await expect(one.startEmail({ ...second, linkHash: sha256(link) })).rejects.toThrow();
    const secondHash = sha256(token());
    expect(await two.startEmail({ ...second, linkHash: secondHash })).toMatchObject({
      outcome: 'stored',
    });
    await owner.query(
      `UPDATE uts.email_codes SET created_at = now() - interval '2 hours 5 minutes',
       expires_at = now() - interval '2 hours' WHERE link_hash = $1`,
      [secondHash]
    );
    await maintainProviderSignInRows(new IdentityStore(app));
    expect(
      await app.query('SELECT id FROM uts.email_codes WHERE link_hash = $1', [secondHash])
    ).toMatchObject({ rowCount: 0 });
  } finally {
    await Promise.all(clients.map(client => client.end()));
  }
});

it('refuses to settle a redeemed recovery proof when an account reset wins the account lock', async () => {
  const email = address();
  const accountId = await accountWithEmailMethod(email);
  const returnTo = '/signin/done';
  const { flow } = await startFlow('linkedin', { returnTo });
  const issued = await issueMailboxRecovery(hashKey, {
    accountId,
    provider: 'linkedin',
    subject: randomUUID(),
    observedAt: new Date().toISOString(),
    stateHash: sha256(flow.state),
    binderHash: sha256(flow.binder),
    returnTo,
  });
  if (!issued) throw new Error('test recovery did not seal');
  const transfer = await readMailboxRecovery(
    new Request('https://issuer.example/signin/email/recovery/start', {
      headers: { Cookie: issued.cookie.split(';')[0] },
    }),
    [issued.selector],
    hashKey,
    returnTo
  );
  if (transfer.kind !== 'bound') throw new Error('test recovery did not bind');
  const linkHash = sha256(token());
  const binderHash = sha256(token());
  expect(
    await store.startEmail({
      environment,
      email,
      emailHash: keyed('kilo-uts-email', email),
      sendLimitHash: limitKey(email),
      codeHash: keyed('kilo-uts-email-code', `${email}:123456`),
      linkHash,
      binderHash,
      returnTo,
      clientIp: network.clientIp,
      turnstilePassed: true,
      recovery: transfer.transfer,
    })
  ).toMatchObject({ outcome: 'stored' });
  const sessionToken = token();
  const session = { environment, network, sessionTokenHash: sha256(sessionToken) } as const;
  const proof = await store.completeEmailLink({
    ...session,
    linkHash,
    binderHash,
    otherBrowser: false,
    redeemOnly: true,
  });
  if (proof.outcome !== 'redeemed_email' || proof.mailboxRecovery === undefined)
    throw new Error('test recovery did not redeem');
  const recovery = await openMailboxRecovery(hashKey, proof.mailboxRecovery);
  if (!recovery) throw new Error('test recovery did not reopen');
  const settle = { ...session, proof, method: 'email_link', expectedAccount: accountId } as const;
  expect(await store.finishResolvedEmail(settle)).toEqual({ outcome: 'link_required', returnTo });

  const reset = await db.connectAsOwner();
  const {
    rows: [{ pid }],
  } = await reset.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  await reset.query('BEGIN');
  await reset.query('UPDATE uts.accounts SET revoked_before = clock_timestamp() WHERE id = $1', [
    accountId,
  ]);
  const pending = store.finishResolvedEmail({ ...settle, recoveryObservedAt: recovery.observedAt });
  try {
    await waitForLockWaiters(owner, pid, 1);
    await reset.query('COMMIT');
  } finally {
    await reset.query('ROLLBACK');
    await reset.end();
  }
  expect(await pending).toEqual({ outcome: 'link_required', returnTo });
  expect(await sessionRow(sessionToken)).toBeUndefined();
  const { mailboxRecovery: _, ...ordinary } = proof;
  expect(await store.finishResolvedEmail({ ...settle, proof: ordinary })).toMatchObject({
    outcome: 'signed_in',
    signedIn: { accountId },
  });
});

describe('provider sign-in', () => {
  it('allows only the exact imported method when account creation is off', async () => {
    const email = address();
    const accountId = await accountWithEmail(email);
    const subject = randomUUID();
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'linkedin', $2, $3)`,
      [accountId, subject, email]
    );
    const { flow } = await startFlow('linkedin');
    expect(
      (await complete(flow, { subject, email: address(), emailProven: true })).result
    ).toMatchObject({
      outcome: 'signed_in',
      signedIn: { accountId, accountCreated: false, methodLinked: false },
    });
    const freshEmail = address();
    for (const presentedEmail of [email, freshEmail, null]) {
      const { flow: unknown } = await startFlow('linkedin');
      const refusal = await complete(unknown, { email: presentedEmail, emailProven: true });
      expect(refusal.result.outcome).toBe('account_missing');
      expect(await sessionRow(refusal.sessionToken)).toBeUndefined();
    }
    expect(
      (
        await owner.query(
          'SELECT provider_subject FROM uts.sign_in_methods WHERE account_id = $1',
          [accountId]
        )
      ).rows
    ).toEqual([{ provider_subject: subject }]);
    expect(
      (await owner.query('SELECT id FROM uts.accounts WHERE primary_email = $1', [freshEmail])).rows
    ).toEqual([]);
  });

  it('records a proven authentication only where the sign-in had one, and Tier B needs it', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithEmail(email);
    await seedMethod(accountId, 'google', subject, email);
    const signedIn = async (provenAuthTime?: Date) => {
      const { flow } = await startFlow('google');
      const result = await store.completeFlow({
        environment,
        stateHash: sha256(flow.state),
        binderHash: sha256(flow.binder),
        provider: 'google',
        identity: {
          subject,
          email: null,
          emailProven: false,
          workosConnectionId: null,
          workosOrganizationId: null,
        },
        sessionTokenHash: randomBytes(32),
        network,
        ...(provenAuthTime === undefined ? {} : { provenAuthTime }),
      });
      if (result.outcome !== 'signed_in') throw new Error(result.outcome);
      const { sessionId } = result.signedIn;
      const { rows } = await owner.query<{ auth_time: Date; proven_auth_time: Date | null }>(
        'SELECT auth_time, proven_auth_time FROM uts.browser_sessions WHERE id = $1',
        [sessionId]
      );
      const checks = await new IdentityStore(app).transaction(tx =>
        tierBChecks(tx, accountId, sessionId, null)
      );
      return { ...rows[0], checks };
    };

    // The provider may have answered from its own old session.
    const silent = await signedIn();
    expect(silent.proven_auth_time).toBeNull();
    expect(silent.checks).toEqual([]);

    const upstream = new Date(Date.now() - 120_000);
    const proven = await signedIn(upstream);
    expect(proven.proven_auth_time).toEqual(upstream);
    expect(proven.auth_time.getTime()).toBeGreaterThan(upstream.getTime());
    expect(proven.checks).toEqual(['recent_sign_in']);

    // A provider's clock ahead of the database never dates an authentication in the future.
    const ahead = await signedIn(new Date(Date.now() + 3_600_000));
    expect(ahead.proven_auth_time).toEqual(ahead.auth_time);
  });

  it('waits for the subject lock of the session it replaces before it locks the account', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithEmail(email);
    const replacedAccountId = await accountWithEmail(address());
    await seedMethod(accountId, 'google', subject, email);
    const held = await browserSession(replacedAccountId);
    const { flow } = await startFlow('google');
    const ending = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await ending.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await ending.query('BEGIN');
    await ending.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))`,
      [replacedAccountId]
    );
    const sessionToken = token();
    const pending = store.completeFlow({
      environment,
      stateHash: sha256(flow.state),
      binderHash: sha256(flow.binder),
      provider: 'google',
      identity: {
        subject,
        email: null,
        emailProven: false,
        workosConnectionId: null,
        workosOrganizationId: null,
      },
      sessionTokenHash: sha256(sessionToken),
      replacedSessionTokenHash: sha256(held.token),
      network,
    });
    try {
      await waitForLockWaiters(owner, pid, 1);
      // The waiting sign-in holds no account row, so the session end can take it.
      await ending.query('SELECT id FROM uts.accounts WHERE id = $1 FOR UPDATE NOWAIT', [
        accountId,
      ]);
    } finally {
      try {
        await ending.query('COMMIT');
      } finally {
        await ending.end();
      }
    }
    expect((await pending).outcome).toBe('signed_in');
    expect(await sessionRow(held.token)).toMatchObject({ status: 'revoked' });
  });

  it('replaces the session the finishing browser held, and dates the flow from its start', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithEmail(email);
    await seedMethod(accountId, 'google', subject, email);
    const held = await browserSession(accountId);
    const { flow } = await startFlow('google');
    const {
      rows: [stored],
    } = await owner.query<{ created_at: Date }>(
      `UPDATE uts.sign_in_flows SET created_at = created_at - interval '2 minutes',
         expires_at = expires_at - interval '2 minutes'
       WHERE state_hash = $1 RETURNING created_at`,
      [sha256(flow.state)]
    );
    const read = await store.readFlow(sha256(flow.state), sha256(flow.binder), 'google');
    expect(read?.startedAt).toEqual(stored.created_at);

    const sessionToken = token();
    const result = await store.completeFlow({
      environment,
      stateHash: sha256(flow.state),
      binderHash: sha256(flow.binder),
      provider: 'google',
      identity: {
        subject,
        email: null,
        emailProven: false,
        workosConnectionId: null,
        workosOrganizationId: null,
      },
      sessionTokenHash: sha256(sessionToken),
      replacedSessionTokenHash: sha256(held.token),
      network,
    });
    expect(result.outcome).toBe('signed_in');
    expect(await sessionRow(held.token)).toMatchObject({ status: 'revoked' });
    expect(await sessionRow(sessionToken)).toMatchObject({ status: 'active' });
  });

  it('opens and audits a session for an exact method without creating another account', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithEmail(email);
    await seedMethod(accountId, 'google', subject, email);
    const { flow } = await startFlow('google');
    const { result, sessionToken } = await complete(flow, { subject, email: null });
    if (result.outcome !== 'signed_in') throw new Error(result.outcome);
    expect(result.returnTo).toBe('/authorize?client_id=kilo-cli');
    expect(result.signedIn).toMatchObject({
      accountId,
      accountCreated: false,
      methodLinked: false,
    });
    expect(await sessionRow(sessionToken)).toEqual({
      account_id: accountId,
      amr: ['oauth'],
      status: 'active',
      client_ip: '192.0.2.10',
      country: 'DE',
    });
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.session.created']);
    expect(rows[0].event.data.attributes).toMatchObject({
      method: 'oauth',
      provider: 'google',
      accountCreated: false,
      sessionId: result.signedIn.sessionId,
    });
    // No audit row names the address.
    expect(JSON.stringify(rows)).not.toContain(email);
  });

  it('does not attach a new provider method or open a session using a verified profile email', async () => {
    const email = address();
    const accountId = await accountWithEmail(email);
    const subject = randomUUID();
    expect(await signIn('discord', { subject, email, emailProven: true })).toMatchObject({
      outcome: 'account_missing',
    });
    expect(
      (
        await owner.query(
          'SELECT id FROM uts.sign_in_methods WHERE account_id=$1 AND provider_subject=$2',
          [accountId, subject]
        )
      ).rowCount
    ).toBe(0);
    expect(
      (await owner.query('SELECT id FROM uts.browser_sessions WHERE account_id=$1', [accountId]))
        .rowCount
    ).toBe(0);
  });

  it('refuses a blocked account', async () => {
    const email = address();
    const accountId = await accountWithEmail(email, 'blocked');
    const subject = randomUUID();
    await owner.query(
      `insert into uts.sign_in_methods (account_id, provider, provider_subject)
      values ($1, 'google', $2)`,
      [accountId, subject]
    );
    expect(await signIn('google', { subject, email, emailProven: true })).toMatchObject({
      outcome: 'account_blocked',
    });
    expect(await auditTypes(accountId)).toEqual(['ai.kilo.uts.sign_in.denied']);
  });

  it('accepts a flow once, for its own provider and binder only', async () => {
    const email = address();
    const subject = randomUUID();
    const accountId = await accountWithEmail(email);
    await seedMethod(accountId, 'google', subject, email);
    const { flow } = await startFlow('google');
    expect((await complete(flow, {}, token())).result).toEqual({ outcome: 'invalid_state' });
    expect((await complete({ ...flow, provider: 'github' }, { subject })).result).toEqual({
      outcome: 'invalid_state',
    });
    expect((await complete(flow, { subject })).result).toMatchObject({
      outcome: 'signed_in',
      signedIn: { accountId },
    });
    expect((await complete(flow, { subject })).result).toEqual({
      outcome: 'invalid_state',
    });

    const expired = await startFlow('google');
    await owner.query(
      `UPDATE uts.sign_in_flows SET created_at = now() - interval '11 minutes',
         expires_at = now() - interval '1 minute' WHERE state_hash = $1`,
      [sha256(expired.flow.state)]
    );
    expect((await complete(expired.flow, { email: address(), emailProven: true })).result).toEqual({
      outcome: 'invalid_state',
    });
  });
});

it('reads a renewal session without advancing its activity', async () => {
  const accountId = await accountWithEmail(address());
  const session = await browserSession(accountId);
  await owner.query(
    `UPDATE uts.browser_sessions
     SET last_seen_at = now() - interval '1 hour',
         idle_expires_at = now() + interval '13 days 23 hours'
     WHERE id = $1`,
    [session.id]
  );
  const activity = async () =>
    (
      await owner.query<{ last_seen_at: Date; idle_expires_at: Date }>(
        'SELECT last_seen_at, idle_expires_at FROM uts.browser_sessions WHERE id = $1',
        [session.id]
      )
    ).rows;
  const before = await activity();
  expect(await store.readRenewalSession?.(sha256(session.token))).toEqual({
    sessionId: session.id,
    accountId,
  });
  expect(await activity()).toEqual(before);
});

describe('a kilo-web link through a sealed handoff', () => {
  const RETURN_TO = '/.web-link/connected-accounts';

  async function webLink(
    accountId: string,
    sessionId: string,
    gatePassId: string,
    sessionToken: string
  ) {
    return await startFlow('github', {
      intent: {
        kind: 'web_link',
        sessionId,
        accountId,
        gatePassId,
        sessionTokenHash: sha256(sessionToken),
      },
      returnTo: RETURN_TO,
    });
  }

  async function importedAccount() {
    const accountId = await insertAccount(owner);
    await owner.query('UPDATE uts.accounts SET imported_at = now() WHERE id = $1', [accountId]);
    return accountId;
  }

  async function claim(flow: Flow, subject = randomUUID()) {
    return await store.claimWebLink?.({
      stateHash: sha256(flow.state),
      binderHash: sha256(flow.binder),
      provider: 'github',
      subject,
      verifiedEmail: null,
    });
  }

  const statusOf = async (table: 'gate_passes' | 'sign_in_flows', column: string, id: unknown) =>
    (await owner.query(`SELECT status FROM uts.${table} WHERE ${column} = $1`, [id])).rows;

  it('starts one flow per handoff: a copied start URL never starts a second link', async () => {
    const accountId = await importedAccount();
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    expect((await webLink(accountId, session.id, gatePassId, session.token)).result.outcome).toBe(
      'started'
    );
    expect((await webLink(accountId, session.id, gatePassId, session.token)).result).toEqual({
      outcome: 'gate_required',
    });
    const flows = await owner.query(
      'SELECT intent, link_session_id, return_to FROM uts.sign_in_flows WHERE gate_pass_id = $1',
      [gatePassId]
    );
    expect(flows.rows).toEqual([
      { intent: 'link', link_session_id: session.id, return_to: RETURN_TO },
    ]);
  });

  it('refuses a start for another browser session (link CSRF), another account, an ended session or a spent pass', async () => {
    const accountId = await importedAccount();
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const other = await importedAccount();
    const victimSession = await browserSession(other);
    // Victim opening attacker's leaked handoff URL with victim's own issuer cookie must be refused.
    expect((await webLink(accountId, session.id, gatePassId, victimSession.token)).result).toEqual({
      outcome: 'no_session',
    });
    expect((await webLink(other, session.id, gatePassId, session.token)).result).toEqual({
      outcome: 'no_session',
    });
    await owner.query(
      `UPDATE uts.gate_passes SET status = 'consumed', consumed_at = now() WHERE id = $1`,
      [gatePassId]
    );
    expect((await webLink(accountId, session.id, gatePassId, session.token)).result).toEqual({
      outcome: 'gate_required',
    });
    const ended = await browserSession(accountId);
    const endedPass = await insertGatePass(owner, accountId, 'method_add', ended.id);
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [ended.id]
    );
    expect((await webLink(accountId, ended.id, endedPass, ended.token)).result).toEqual({
      outcome: 'no_session',
    });
  });

  it('claims a Web-managed account’s flow once, spending the flow and the pass', async () => {
    const accountId = await importedAccount();
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const { flow } = await webLink(accountId, session.id, gatePassId, session.token);
    expect(await claim(flow)).toEqual({ outcome: 'claimed', accountId, returnTo: RETURN_TO });
    expect(await statusOf('gate_passes', 'id', gatePassId)).toEqual([{ status: 'consumed' }]);
    expect(await statusOf('sign_in_flows', 'gate_pass_id', gatePassId)).toEqual([
      { status: 'consumed' },
    ]);
    expect(await claim(flow)).toEqual({ outcome: 'invalid_state' });
    // UTS adds no method of its own for a Web-managed account: Web's copy brings it.
    const methods = await owner.query('SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1', [
      accountId,
    ]);
    expect(methods.rows).toEqual([]);
  });

  it('refuses the claim once the session ended, and never reports it claimed', async () => {
    const accountId = await importedAccount();
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const { flow } = await webLink(accountId, session.id, gatePassId, session.token);
    await owner.query('UPDATE uts.accounts SET revoked_before = clock_timestamp() WHERE id = $1', [
      accountId,
    ]);
    expect(await claim(flow)).toEqual({ outcome: 'no_session', returnTo: RETURN_TO });
    expect(await statusOf('gate_passes', 'id', gatePassId)).toEqual([{ status: 'open' }]);
  });

  it('leaves the flow of an account UTS manages for its own link statement', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const { flow } = await webLink(accountId, session.id, gatePassId, session.token);
    expect(await claim(flow)).toEqual({ outcome: 'local' });
    expect((await complete(flow, {})).result).toEqual({ outcome: 'linked', returnTo: RETURN_TO });
    expect(await statusOf('gate_passes', 'id', gatePassId)).toEqual([{ status: 'consumed' }]);
  });
});

describe('linking inside a session', () => {
  async function linkFlow(provider: FlowProvider, session: { token: string }, gatePassId: string) {
    return await startFlow(provider, {
      intent: { kind: 'link', sessionTokenHash: sha256(session.token), gatePassId },
      returnTo: '/signin/done',
    });
  }

  it('adds the method to the session account and consumes the tier A pass', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const { flow, result } = await linkFlow('gitlab', session, gatePassId);
    expect(result.outcome).toBe('started');
    // The provider's address belongs to nobody here and is not proven: a link needs neither.
    const linked = await complete(flow, { email: address(), emailProven: false });
    expect(linked.result).toEqual({ outcome: 'linked', returnTo: '/signin/done' });
    const pass = await owner.query('SELECT status FROM uts.gate_passes WHERE id = $1', [
      gatePassId,
    ]);
    expect(pass.rows).toEqual([{ status: 'consumed' }]);
    const methods = await owner.query(
      `SELECT provider, gate_pass_id, gate_pass_action, verified_email FROM uts.sign_in_methods
       WHERE account_id = $1`,
      [accountId]
    );
    expect(methods.rows).toEqual([
      {
        provider: 'gitlab',
        gate_pass_id: gatePassId,
        gate_pass_action: 'method_add',
        verified_email: null,
      },
    ]);
    // A link opens no session.
    expect(await sessionRow(linked.sessionToken)).toBeUndefined();
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.sign_in_method.linked']);
    expect(rows[0].event.data.attributes).toMatchObject({ linkedBy: 'gate_pass', gatePassId });
  });

  it('keeps one issued link flow per gate pass: a new start spends the earlier ones (B3-15)', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const flows = [];
    for (let start = 0; start < 5; start += 1) {
      const { flow, result } = await linkFlow('gitlab', session, gatePassId);
      expect(result.outcome).toBe('started');
      flows.push(flow);
    }
    const issued = await owner.query(
      `SELECT state_hash FROM uts.sign_in_flows WHERE gate_pass_id = $1 AND status = 'issued'`,
      [gatePassId]
    );
    expect(issued.rows).toEqual([{ state_hash: sha256(flows[4].state) }]);
    // A spent earlier flow no longer completes; the newest one still links.
    expect((await complete(flows[0], {})).result).toEqual({ outcome: 'invalid_state' });
    expect((await complete(flows[4], {})).result.outcome).toBe('linked');
  });

  it('never serves a session created before the subject revocation (B3-04)', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    expect(await store.readRenewalSession?.(sha256(session.token))).toMatchObject({
      sessionId: session.id,
    });
    await owner.query('UPDATE uts.accounts SET revoked_before = clock_timestamp() WHERE id = $1', [
      accountId,
    ]);
    expect(await store.readRenewalSession?.(sha256(session.token))).toBeNull();
  });

  it('refuses retryably to open a session born before a revocation that committed meanwhile (B3-04)', async () => {
    const email = address();
    const accountId = await accountWithEmailMethod(email);
    const holder = await db.connect('uts_app_b');
    const sessionToken = token();
    await holder.query('BEGIN');
    try {
      // The sign-in's transaction starts first, so its `now()` predates the revocation.
      await holder.query('SELECT now()');
      await owner.query(
        'UPDATE uts.accounts SET revoked_before = clock_timestamp() WHERE id = $1',
        [accountId]
      );
      await expect(
        new IdentityStore(holder).drizzle(tx =>
          signInWithMethod(
            tx,
            { environment, network, sessionTokenHash: sha256(sessionToken) },
            {
              provider: 'email',
              subject: email,
              email,
              connectionId: null,
              workosOrganizationId: null,
            },
            'email_code',
            undefined,
            { checkedAccountId: accountId, checkedDomain: 'example.com', required: false },
            null,
            null
          )
        )
      ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    expect(await sessionRow(sessionToken)).toBeUndefined();
  });

  it.each([
    ['a stale domain', (accountId: string) => ({ accountId, domain: 'moved.example' })],
    ['another account', (_accountId: string) => ({ accountId: randomUUID(), domain: null })],
  ])(
    'retries a WorkOS sign-in whose SSO decision named %s, even when it said not required',
    async (_name, decided) => {
      const accountId = await insertAccount(owner);
      const {
        rows: [{ email }],
      } = await owner.query<{ email: string }>(
        'SELECT primary_email AS email FROM uts.accounts WHERE id = $1',
        [accountId]
      );
      const subject = randomUUID();
      const connection = `conn_${randomUUID()}`;
      await owner.query(
        `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
         VALUES ($1, 'workos', $2, $3)`,
        [accountId, subject, connection]
      );
      const decision = decided(accountId);
      const sessionToken = token();
      await expect(
        new IdentityStore(app).drizzle(tx =>
          signInWithMethod(
            tx,
            { environment, network, sessionTokenHash: sha256(sessionToken) },
            {
              provider: 'workos',
              subject,
              email,
              connectionId: connection,
              workosOrganizationId: `org_${randomUUID()}`,
            },
            'sso',
            undefined,
            {
              checkedAccountId: decision.accountId,
              checkedDomain: decision.domain ?? email.slice(email.lastIndexOf('@') + 1),
              required: false,
            },
            null,
            null
          )
        )
      ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
      expect(await sessionRow(sessionToken)).toBeUndefined();
    }
  );

  it('keeps an ended session while a method row keeps its pass', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const { flow } = await linkFlow('gitlab', session, gatePassId);
    expect((await complete(flow, {})).result.outcome).toBe('linked');
    // An idle end two days ago, as in the 0008 maintenance test.
    await owner.query(
      `UPDATE uts.browser_sessions SET created_at = now() - interval '20 days',
              last_seen_at = now() - interval '16 days', idle_expires_at = now() - interval '2 days',
              expires_at = now() + interval '10 days' WHERE id = $1`,
      [session.id]
    );
    await maintainRows(new IdentityStore(app), 'sign_in_rows');
    const kept = await owner.query(
      'SELECT cleanup_kept_at IS NOT NULL AS stamped FROM uts.browser_sessions WHERE id = $1',
      [session.id]
    );
    expect(kept.rows).toEqual([{ stamped: true }]);
    const method = await owner.query(
      'SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1 AND gate_pass_id = $2',
      [accountId, gatePassId]
    );
    expect(method.rowCount).toBe(1);
  });

  it('refuses a link without a session or without an open tier A pass of that session', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    expect((await linkFlow('google', { token: token() }, randomUUID())).result).toEqual({
      outcome: 'no_session',
    });
    expect((await linkFlow('google', session, randomUUID())).result).toEqual({
      outcome: 'gate_required',
    });
    // A pass of another session of the same account does not serve this one.
    const otherPass = await insertGatePass(owner, accountId, 'method_add');
    expect((await linkFlow('google', session, otherPass)).result).toEqual({
      outcome: 'gate_required',
    });
    // A tier B pass does not serve a tier A action.
    const tierB = await insertGatePass(owner, accountId, 'pat_create', session.id);
    expect((await linkFlow('google', session, tierB)).result).toEqual({
      outcome: 'gate_required',
    });
    expect(await auditTypes(accountId)).toEqual(['ai.kilo.uts.gate.refused']);
  });

  it('refuses a pass consumed between start and callback', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const { flow } = await linkFlow('google', session, gatePassId);
    await owner.query(
      `UPDATE uts.gate_passes SET status = 'consumed', consumed_at = now() WHERE id = $1`,
      [gatePassId]
    );
    expect((await complete(flow, { email: address(), emailProven: true })).result).toMatchObject({
      outcome: 'gate_required',
    });
  });

  it('refuses a link completion once the session ended or the subject was revoked after start', async () => {
    const endedAccount = await insertAccount(owner);
    const endedSession = await browserSession(endedAccount);
    const endedPass = await insertGatePass(owner, endedAccount, 'method_add', endedSession.id);
    const ended = await linkFlow('gitlab', endedSession, endedPass);
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [endedSession.id]
    );
    expect((await complete(ended.flow, {})).result).toEqual({
      outcome: 'no_session',
      returnTo: '/signin/done',
    });
    expect(
      (await owner.query('SELECT status FROM uts.gate_passes WHERE id = $1', [endedPass])).rows
    ).toEqual([{ status: 'open' }]);

    const revokedAccount = await insertAccount(owner);
    const revokedSession = await browserSession(revokedAccount);
    const revokedPass = await insertGatePass(
      owner,
      revokedAccount,
      'method_add',
      revokedSession.id
    );
    const revoked = await linkFlow('gitlab', revokedSession, revokedPass);
    await owner.query('UPDATE uts.accounts SET revoked_before = clock_timestamp() WHERE id = $1', [
      revokedAccount,
    ]);
    expect((await complete(revoked.flow, {})).result).toEqual({
      outcome: 'no_session',
      returnTo: '/signin/done',
    });
    expect(
      (await owner.query('SELECT status FROM uts.gate_passes WHERE id = $1', [revokedPass])).rows
    ).toEqual([{ status: 'open' }]);
  });

  it('refuses a method that belongs to another account', async () => {
    const subject = randomUUID();
    await seedMethod(await accountWithEmail(address()), 'google', subject);
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const { flow } = await linkFlow('google', session, gatePassId);
    expect((await complete(flow, { subject })).result).toMatchObject({ outcome: 'method_in_use' });
    const pass = await owner.query('SELECT status FROM uts.gate_passes WHERE id = $1', [
      gatePassId,
    ]);
    expect(pass.rows).toEqual([{ status: 'open' }]);
  });
});

describe('WorkOS SSO', () => {
  const orgId = randomUUID();
  const workosOrg = `org_${randomUUID()}`;
  const domain = `${randomBytes(4).toString('hex')}.example.org`;
  const connection = `conn_${randomBytes(6).toString('hex')}`;
  const optionalOrg = randomUUID();
  const optionalWorkosOrg = `org_${randomUUID()}`;
  const optionalDomain = `${randomBytes(4).toString('hex')}.example.org`;
  const optionalConnection = `conn_${randomBytes(6).toString('hex')}`;
  const offOrg = randomUUID();
  const offWorkosOrg = `org_${randomUUID()}`;
  const offDomain = `${randomBytes(4).toString('hex')}.example.org`;
  const offConnection = `conn_${randomBytes(6).toString('hex')}`;

  beforeAll(async () => {
    for (const [org, workosOrganization, orgDomain, orgConnection, enforcement] of [
      [orgId, workosOrg, domain, connection, 'required'],
      [optionalOrg, optionalWorkosOrg, optionalDomain, optionalConnection, 'optional'],
      [offOrg, offWorkosOrg, offDomain, offConnection, 'off'],
    ] as const) {
      authorityFixture.connection(org, {
        workosConnectionId: orgConnection,
        workosOrganizationId: workosOrganization,
      });
      authorityFixture.domain(org, orgDomain);
      authorityFixture.policy(org, enforcement);
    }
  });

  async function ssoFlow(flowDomain = domain, flowConnection = connection) {
    const started = await startFlow('workos', { ssoDomain: flowDomain });
    expect(started.result).toEqual({ outcome: 'started', workosConnectionId: flowConnection });
    return started.flow;
  }

  it('requires the existing browser account, exact WorkOS method, target membership and activation for CLI SSO', async () => {
    const accountId = await accountWithEmail(`cli-expected-${randomUUID()}@${domain}`);
    const otherAccountId = await accountWithEmail(`cli-other-${randomUUID()}@${domain}`);
    const browser = await browserSession(accountId);
    const otherBrowser = await browserSession(otherAccountId);
    const [subject, otherSubject] = [randomUUID(), randomUUID()];
    await seedMethod(accountId, 'workos', subject, undefined, connection);
    await seedMethod(otherAccountId, 'workos', otherSubject, undefined, connection);
    const signIn = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso, {
      freshOrgs: authorityFixture.orgs,
    });
    expect(await signIn.cliOrgPreflight(sha256(browser.token), orgId)).toMatchObject({
      kind: 'not_member',
    });
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.member(otherAccountId, orgId, 'member');
    const result = await signIn.cliOrgPreflight(sha256(browser.token), orgId);
    if (result.kind !== 'needs_sso') throw new Error(`expected SSO, got ${result.kind}`);
    const cliOrgSso = {
      sessionId: browser.id,
      sessionTokenHash: sha256(browser.token),
      orgId,
      activation: result.activation,
    };
    let signedInToken: string | null = null;
    for (const attempt of [
      { profile: otherSubject, browserToken: browser.token, expected: 'link_required' },
      { profile: subject, browserToken: otherBrowser.token, expected: 'sso_refused' },
      { profile: subject, browserToken: browser.token, expected: 'signed_in' },
    ]) {
      const started = await startFlow('workos', { intent: { kind: 'sign_in', cliOrgSso } });
      expect(started.result).toEqual({ outcome: 'started', workosConnectionId: connection });
      const sessionToken = token();
      const complete = await store.completeFlow({
        environment,
        provider: 'workos',
        stateHash: sha256(started.flow.state),
        binderHash: sha256(started.flow.binder),
        identity: {
          subject: attempt.profile,
          email: `verified@${domain}`,
          emailProven: false,
          workosConnectionId: connection,
          workosOrganizationId: workosOrg,
        },
        cliOrgSso: { ...cliOrgSso, sessionTokenHash: sha256(attempt.browserToken) },
        sessionTokenHash: sha256(sessionToken),
        network,
      });
      expect(complete.outcome).toBe(attempt.expected);
      if (attempt.expected === 'signed_in') {
        signedInToken = sessionToken;
        expect(await signIn.cliOrgPreflight(sha256(sessionToken), orgId)).toMatchObject({
          kind: 'eligible',
          hasSelectedProof: true,
          session: { accountId },
        });
      } else {
        expect(await sessionRow(sessionToken)).toBeUndefined();
      }
    }
    // The starting browser has no proof yet, so the start trusts the marker its signed continuation
    // carries (a PR 2b local marker or a PR 2a mirror marker) and records none of its own.
    expect(
      (
        await startFlow('workos', {
          intent: { kind: 'sign_in', cliOrgSso: { ...cliOrgSso, activation: randomUUID() } },
        })
      ).result
    ).toEqual({ outcome: 'started', workosConnectionId: connection });
    // A session that already proved the organization answers only the marker that proof carries.
    if (signedInToken === null) throw new Error('expected a signed-in session');
    const proved = await signIn.cliOrgPreflight(sha256(signedInToken), orgId);
    if (proved.kind !== 'eligible') throw new Error(`expected proof, got ${proved.kind}`);
    expect(
      (
        await startFlow('workos', {
          intent: {
            kind: 'sign_in',
            cliOrgSso: {
              sessionId: proved.session.sessionId,
              sessionTokenHash: sha256(signedInToken),
              orgId,
              activation: randomUUID(),
            },
          },
        })
      ).result
    ).toEqual({ outcome: 'sso_changed' });
  });

  it('binds a device renewal to its stored return path and its live initiating session', async () => {
    const boundId = await accountWithEmail(`bound-${randomUUID()}@${domain}`);
    const otherId = await accountWithEmail(`other-${randomUUID()}@${domain}`);
    const [boundSubject, otherSubject] = [randomUUID(), randomUUID()];
    await seedMethod(boundId, 'workos', boundSubject, undefined, connection);
    await seedMethod(otherId, 'workos', otherSubject, undefined, connection);
    const initiating = await browserSession(boundId);
    const identity = (subject: string) => ({
      subject,
      email: `verified-${randomUUID()}@${domain}`,
      emailProven: false,
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });

    // Every attempt starts its own flow, whose return path names the initiating session.
    const renewalFlow = async () => {
      const marked = deviceRenewalReturnTo('/device', {
        accountId: boundId,
        sessionId: initiating.id,
      });
      return (await startFlow('workos', { ssoDomain: domain, returnTo: marked })).flow;
    };
    const complete = async (subject: string, currentSessionTokenHash?: Buffer) => {
      const flow = await renewalFlow();
      const sessionToken = token();
      const result = await store.completeFlow({
        environment,
        provider: 'workos',
        stateHash: sha256(flow.state),
        binderHash: sha256(flow.binder),
        identity: identity(subject),
        ...(currentSessionTokenHash === undefined ? {} : { currentSessionTokenHash }),
        sessionTokenHash: sha256(sessionToken),
        network,
      });
      return { result, sessionToken };
    };

    // The callback without the initiating session refuses, and opens no session.
    const omitted = await complete(boundSubject);
    expect(omitted.result).toEqual({ outcome: 'invalid_state' });
    expect(await sessionRow(omitted.sessionToken)).toBeUndefined();
    // A replaced session (another account) refuses too.
    const replacement = await browserSession(otherId);
    const replaced = await complete(boundSubject, sha256(replacement.token));
    expect(replaced.result).toMatchObject({ outcome: 'invalid_state' });
    expect(await sessionRow(replaced.sessionToken)).toBeUndefined();
    // Another account of the same connection with the live initiating session is refused.
    const other = await complete(otherSubject, sha256(initiating.token));
    expect(other.result).toMatchObject({ outcome: 'link_required', returnTo: '/device' });
    expect(await sessionRow(other.sessionToken)).toBeUndefined();

    // The bound account with its live initiating session signs in, to the plain device page.
    const flow = await renewalFlow();
    const sessionToken = token();
    const signedIn = await store.completeFlow({
      environment,
      provider: 'workos',
      stateHash: sha256(flow.state),
      binderHash: sha256(flow.binder),
      identity: identity(boundSubject),
      currentSessionTokenHash: sha256(initiating.token),
      sessionTokenHash: sha256(sessionToken),
      network,
    });
    expect(signedIn).toMatchObject({
      outcome: 'signed_in',
      returnTo: '/device',
      signedIn: { accountId: boundId },
    });
    const entry = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso, {
      freshOrgs: authorityFixture.orgs,
    });
    expect(await entry.readDeviceEntrySession(sha256(sessionToken), 'localhost')).toMatchObject({
      accountId: boundId,
      recent: true,
    });

    // A signed-out initiating session cancels the renewal without undoing the sign-out.
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out' WHERE id = $1`,
      [initiating.id]
    );
    const revoked = await complete(boundSubject, sha256(initiating.token));
    expect(revoked.result).toMatchObject({ outcome: 'invalid_state' });
    expect(await sessionRow(revoked.sessionToken)).toBeUndefined();
    expect(
      (await owner.query('SELECT status FROM uts.browser_sessions WHERE id = $1', [initiating.id]))
        .rows
    ).toEqual([{ status: 'revoked' }]);
  });

  it('refuses a bound device renewal when the initiating session predates a subject revocation', async () => {
    for (const cutoff of ['account', 'revocation'] as const) {
      const accountId = await accountWithEmail(`revoked-${cutoff}-${randomUUID()}@${domain}`);
      const subject = randomUUID();
      await seedMethod(accountId, 'workos', subject, undefined, connection);
      const initiating = await browserSession(accountId);
      if (cutoff === 'account') {
        await owner.query(
          'UPDATE uts.accounts SET revoked_before = clock_timestamp() WHERE id = $1',
          [accountId]
        );
      } else {
        await owner.query(
          `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
           VALUES ('subject', $1, clock_timestamp(), now() + interval '20 minutes')`,
          [accountId]
        );
      }
      const flow = (
        await startFlow('workos', {
          ssoDomain: domain,
          returnTo: deviceRenewalReturnTo('/device', {
            accountId,
            sessionId: initiating.id,
          }),
        })
      ).flow;
      const sessionToken = token();
      const result = await store.completeFlow({
        environment,
        provider: 'workos',
        stateHash: sha256(flow.state),
        binderHash: sha256(flow.binder),
        identity: {
          subject,
          email: `verified-${randomUUID()}@${domain}`,
          emailProven: false,
          workosConnectionId: connection,
          workosOrganizationId: workosOrg,
        },
        currentSessionTokenHash: sha256(initiating.token),
        sessionTokenHash: sha256(sessionToken),
        network,
      });
      expect(result).toEqual({ outcome: 'invalid_state' });
      expect(await sessionRow(sessionToken)).toBeUndefined();
      const source = await owner.query('SELECT status FROM uts.browser_sessions WHERE id = $1', [
        initiating.id,
      ]);
      expect(source.rows).toEqual([{ status: 'active' }]);
    }
  });

  it('answers a failed live authority read retryably and leaves the flow issued', async () => {
    const down = identityStoreProviderSignIn(new IdentityStore(app), unavailableSsoAuthority, {
      orgs: authorityFixture.orgs,
    });
    expect(
      await down.startFlow({
        environment,
        stateHash: sha256(token()),
        binderHash: sha256(token()),
        provider: 'workos',
        intent: { kind: 'sign_in' },
        ssoDomain: domain,
        ssoConnectionId: null,
        ssoConfirmed: null,
        returnTo: '/authorize?client_id=kilo-cli',
      })
    ).toEqual({ outcome: 'sso_unavailable' });

    const flow = await ssoFlow();
    expect(
      await down.completeFlow({
        environment,
        stateHash: sha256(flow.state),
        binderHash: sha256(flow.binder),
        provider: 'workos',
        identity: {
          subject: randomUUID(),
          email: `member@${domain}`,
          emailProven: false,
          workosConnectionId: connection,
          workosOrganizationId: workosOrg,
        },
        sessionTokenHash: sha256(token()),
        network,
      })
    ).toEqual({ outcome: 'authority_unavailable' });
    // A transient read failure must not consume the flow: a retry can complete it.
    const stored = await owner.query('SELECT status FROM uts.sign_in_flows WHERE state_hash = $1', [
      sha256(flow.state),
    ]);
    expect(stored.rows).toEqual([{ status: 'issued' }]);
    // The callback's pre-exchange check reads that same live authority first.
    expect(await ssoAuthorityForConnection(unavailableSsoAuthority, connection)).toEqual({
      kind: 'unavailable',
    });
    expect(await ssoAuthorityForConnection(authorityFixture.sso, connection)).toMatchObject({
      kind: 'ok',
    });
  });

  it('starts only for a verified domain with one active connection', async () => {
    expect((await startFlow('workos', { ssoDomain: 'unverified.example.org' })).result).toEqual({
      outcome: 'no_sso_connection',
    });
    await ssoFlow();
  });

  it('starts the connection an IdP tile named, and only one its policy still serves', async () => {
    // A required org's connection: the exact connection starts without any address.
    expect((await startFlow('workos', { ssoConnectionId: connection })).result).toEqual({
      outcome: 'started',
      workosConnectionId: connection,
    });
    // An optional org's connection is served too; the policy decides what the page offers, not
    // whether the IdP-initiated sign-in may start.
    expect((await startFlow('workos', { ssoConnectionId: optionalConnection })).result).toEqual({
      outcome: 'started',
      workosConnectionId: optionalConnection,
    });
    // An `off` policy still names a live connection with an organization and a verified domain,
    // so the provider-tile entry serves it; only the address dispatch refuses its domain, which no
    // policy requires. An unknown connection answers exactly like a domain that names none.
    expect((await startFlow('workos', { ssoConnectionId: offConnection })).result).toEqual({
      outcome: 'started',
      workosConnectionId: offConnection,
    });
    expect((await startFlow('workos', { ssoConnectionId: `conn_${randomUUID()}` })).result).toEqual(
      {
        outcome: 'no_sso_connection',
      }
    );
    // Inactive connections and active connections without a verified domain are not served either.
    const pendingOrg = randomUUID();
    const pendingConnection = `conn_${randomBytes(6).toString('hex')}`;
    authorityFixture.connection(pendingOrg, { workosConnectionId: pendingConnection });
    authorityFixture.domain(pendingOrg, `${randomBytes(4).toString('hex')}.example.org`, 'pending');
    authorityFixture.policy(pendingOrg, 'required');
    expect((await startFlow('workos', { ssoConnectionId: pendingConnection })).result).toEqual({
      outcome: 'no_sso_connection',
    });
    const inactiveConnection = `conn_${randomBytes(6).toString('hex')}`;
    const inactiveOrg = randomUUID();
    authorityFixture.connection(inactiveOrg, {
      workosConnectionId: inactiveConnection,
      status: 'inactive',
    });
    authorityFixture.domain(inactiveOrg, `${randomBytes(4).toString('hex')}.example.org`);
    authorityFixture.policy(inactiveOrg, 'required');
    expect((await startFlow('workos', { ssoConnectionId: inactiveConnection })).result).toEqual({
      outcome: 'no_sso_connection',
    });
  });

  it('shows only the cards of connections the start would serve', async () => {
    expect(await ssoConnectionCard(authorityFixture.sso, connection)).toEqual({
      connectionId: connection,
      organizationId: workosOrg,
      domains: [domain],
      appOrganizationId: orgId,
    });
    expect(await ssoConnectionCard(authorityFixture.sso, optionalConnection)).toEqual({
      connectionId: optionalConnection,
      organizationId: optionalWorkosOrg,
      domains: [optionalDomain],
      appOrganizationId: optionalOrg,
    });
    // An `off` policy still has a live connection with an organization and a verified domain, so
    // the provider's own tile serves it; the address dispatch is the path that refuses its domain.
    expect(await ssoConnectionCard(authorityFixture.sso, offConnection)).toEqual({
      connectionId: offConnection,
      organizationId: offWorkosOrg,
      domains: [offDomain],
      appOrganizationId: offOrg,
    });
    for (const named of [`conn_${randomUUID()}`, 'conn_not_a_connection']) {
      expect(await ssoConnectionCard(authorityFixture.sso, named)).toBeUndefined();
    }
  });

  it('never offers or starts a connection without a WorkOS organization', async () => {
    const plainOrg = randomUUID();
    const plainDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const plainConnection = `conn_${randomBytes(6).toString('hex')}`;
    authorityFixture.connection(plainOrg, { workosConnectionId: plainConnection });
    authorityFixture.domain(plainOrg, plainDomain);
    authorityFixture.policy(plainOrg, 'required');
    // The card would offer a flow whose return can never name the authority it showed, so it is
    // never shown, and the named start answers exactly like an unknown connection.
    expect(await ssoConnectionCard(authorityFixture.sso, plainConnection)).toBeUndefined();
    expect((await startFlow('workos', { ssoConnectionId: plainConnection })).result).toEqual({
      outcome: 'no_sso_connection',
    });
    expect(
      (
        await startFlow('workos', {
          ssoConnectionId: plainConnection,
          ssoConfirmed: { organizationId: 'org_any', domains: [plainDomain] },
        })
      ).result
    ).toEqual({ outcome: 'no_sso_connection' });
    // A connection without a WorkOS organization is a policy state the live authority refuses, so
    // the address start refuses it too: nothing may name the authority the employee would confirm.
    expect((await startFlow('workos', { ssoDomain: plainDomain })).result).toEqual({
      outcome: 'no_sso_connection',
    });
  });

  it('starts only a confirmed authority that the connection still has', async () => {
    const confirmed = { organizationId: workosOrg, domains: [domain] };
    expect(
      (await startFlow('workos', { ssoConnectionId: connection, ssoConfirmed: confirmed })).result
    ).toEqual({ outcome: 'started', workosConnectionId: connection });
    // Authority sync changed the organization, and then the verified domains: neither may start
    // WorkOS for the authority the employee never confirmed.
    for (const changed of [
      { ...confirmed, organizationId: `org_${randomUUID()}` },
      { ...confirmed, domains: [`${randomBytes(4).toString('hex')}.example.org`] },
      { ...confirmed, domains: [] },
    ]) {
      expect(
        (await startFlow('workos', { ssoConnectionId: connection, ssoConfirmed: changed })).result
      ).toEqual({ outcome: 'sso_changed' });
    }
    // A start that shows no card carries no snapshot and is unaffected.
    expect((await startFlow('workos', { ssoConnectionId: connection })).result).toEqual({
      outcome: 'started',
      workosConnectionId: connection,
    });
  });

  it('tells the address dispatch how each domain takes SSO', async () => {
    // A required org starts SSO for its addresses; an optional org offers the choice instead; an
    // org whose enforcement is off keeps its connection and domain but signs in with the email.
    expect(await ssoDispatchOf(authorityFixture.sso, domain)).toBe('sso');
    // The address dispatch starts only a domain whose policy requires SSO; an optional or off
    // organization reaches its identity provider through its own tile (`connection_id`).
    expect(await ssoDispatchOf(authorityFixture.sso, optionalDomain)).toBe('none');
    expect(await ssoDispatchOf(authorityFixture.sso, offDomain)).toBe('none');
    expect(await ssoDispatchOf(authorityFixture.sso, 'unverified.example.org')).toBe('none');
    const pendingOrg = randomUUID();
    const pendingDomain = `${randomBytes(4).toString('hex')}.example.org`;
    authorityFixture.connection(pendingOrg, {
      workosConnectionId: `conn_${randomBytes(6).toString('hex')}`,
    });
    authorityFixture.domain(pendingOrg, pendingDomain, 'pending');
    expect(await ssoDispatchOf(authorityFixture.sso, pendingDomain)).toBe('none');
  });

  it('answers unavailable, not none, when the SSO authority cannot be read', async () => {
    expect(await ssoDispatchOf(unavailableSsoAuthority, domain)).toBe('unavailable');
  });

  it('resolves a domain SSO start only where exactly one connection serves it', async () => {
    const sso = authorityFixture.sso;
    // A required organization with one connection starts a domain SSO sign-in: the recovery the
    // device page offers for an address its session cannot approve again.
    expect(await ssoConnectionOf(sso, domain)).toBeDefined();
    // An optional or off policy, an unverified domain and an unknown domain answer nothing, so
    // the page offers a new sign-in instead.
    expect(await ssoConnectionOf(sso, optionalDomain)).toBeUndefined();
    expect(await ssoConnectionOf(sso, offDomain)).toBeUndefined();
    expect(await ssoConnectionOf(sso, 'unverified.example.org')).toBeUndefined();
    // Two active connections leave the domain ambiguous, which a start refuses.
    const multiOrg = randomUUID();
    const multiDomain = `${randomBytes(4).toString('hex')}.example.org`;
    authorityFixture.policy(multiOrg, 'required');
    authorityFixture.domain(multiOrg, multiDomain);
    for (let index = 0; index < 2; index++) {
      authorityFixture.connection(multiOrg, {
        workosConnectionId: `conn_${randomBytes(6).toString('hex')}`,
        workosOrganizationId: `org_${randomUUID()}`,
      });
    }
    expect(await ssoConnectionOf(sso, multiDomain)).toBeUndefined();
  });

  it('does not attach a new WorkOS subject even to an existing required-SSO mailbox', async () => {
    const email = `unknown-${randomUUID()}@${domain}`;
    const accountId = await accountWithEmail(email);
    const flow = await ssoFlow();
    const refusal = await complete(flow, { email, workosConnectionId: connection });
    expect(refusal.result.outcome).toBe('account_missing');
    expect(await sessionRow(refusal.sessionToken)).toBeUndefined();
    expect(
      (await owner.query('SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1', [accountId]))
        .rows
    ).toEqual([]);
  });

  it('records the proved WorkOS connection and organization on a session for an exact method', async () => {
    const email = `member-${randomUUID()}@${domain}`;
    const accountId = await accountWithEmail(email);
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, email, connection);
    const { result, sessionToken } = await complete(await ssoFlow(), {
      subject,
      email,
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    expect(result).toMatchObject({
      outcome: 'signed_in',
      signedIn: { accountId, accountCreated: false },
    });
    // The web BFF reads the WorkOS ids from the verified profile only (migration 0013).
    expect(await sessionSso(sessionToken)).toMatchObject({
      amr: ['sso'],
      sso_connection_id: connection,
      sso_organization_id: workosOrg,
    });
  });

  it('pins selected organization proof at callback and refuses changes to existing sessions', async () => {
    const orgId = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const workosConnection = `conn_${randomUUID()}`;
    const verifiedDomain = `${randomBytes(4).toString('hex')}.example.org`;
    authorityFixture.connection(orgId, {
      workosConnectionId: workosConnection,
      workosOrganizationId: workosOrg,
    });
    authorityFixture.domain(orgId, verifiedDomain);
    authorityFixture.policy(orgId, 'required');
    const email = `member@${verifiedDomain}`;
    const subject = randomUUID();
    await seedMethod(await accountWithEmail(email), 'workos', subject, email, workosConnection);
    const flow = await ssoFlow(verifiedDomain, workosConnection);
    const signedIn = await complete(flow, {
      subject,
      email,
      workosConnectionId: workosConnection,
      workosOrganizationId: workosOrg,
    });
    expect(signedIn.result).toMatchObject({ outcome: 'signed_in' });
    const {
      rows: [{ selected_sso_activation: pinned }],
    } = await owner.query<{ selected_sso_activation: string | null }>(
      'SELECT selected_sso_activation FROM uts.sign_in_flows WHERE state_hash = $1',
      [sha256(flow.state)]
    );
    expect(await sessionSso(signedIn.sessionToken)).toMatchObject({
      amr: ['sso'],
      sso_connection_id: workosConnection,
      sso_organization_id: workosOrg,
      selected_sso_activation: pinned,
    });
    const {
      rows: [{ id }],
    } = await owner.query<{ id: string }>(
      'SELECT id FROM uts.browser_sessions WHERE token_hash = $1',
      [sha256(signedIn.sessionToken)]
    );
    await expect(
      app.query('UPDATE uts.browser_sessions SET sso_connection_id = $2 WHERE id = $1', [
        id,
        `conn_${randomUUID()}`,
      ])
    ).rejects.toMatchObject({ code: '23514', constraint: 'browser_selected_sso_proof' });
  });

  it('accepts a session proof only from the flow that proved it in the same transaction', async () => {
    const otherOrg = randomUUID();
    const otherWorkosOrg = `org_${randomUUID()}`;
    const otherConnection = `conn_${randomUUID()}`;
    authorityFixture.connection(otherOrg, {
      workosConnectionId: otherConnection,
      workosOrganizationId: otherWorkosOrg,
    });
    const accountId = await insertAccount(owner);
    const stateHash = sha256(token());
    const client = await db.connect('uts_app_a');
    let sessionId: string;
    try {
      await client.query('BEGIN');
      const session = await client.query<{ id: string }>(
        `INSERT INTO uts.browser_sessions
           (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
         VALUES ($1, $2, now(), '{sso}', now() + interval '1 day',
           now() + interval '2 days') RETURNING id`,
        [accountId, sha256(token())]
      );
      sessionId = session.rows[0].id;
      const flowActivation = authorityFixture.connectionOf(orgId).selectedSsoActivation;
      await client.query(
        `INSERT INTO uts.sign_in_flows
           (state_hash, provider, binder_hash, intent, workos_connection_id, workos_organization_id,
             app_organization_id, selected_sso_activation, return_to, expires_at)
         VALUES ($1, 'workos', $2, 'sign_in', $3, $4, $5, $6, '/', now() + interval '9 minutes')`,
        [stateHash, sha256(token()), connection, workosOrg, orgId, flowActivation]
      );
      await client.query(
        `UPDATE uts.sign_in_flows SET status = 'consumed', consumed_at = now() WHERE state_hash = $1`,
        [stateHash]
      );
      // Another organization's live connection, organization and activation: no flow in this
      // transaction proved them for this session.
      await client.query('SAVEPOINT provenance');
      await expect(
        client.query(
          `UPDATE uts.browser_sessions
           SET sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4
           WHERE id = $1`,
          [
            sessionId,
            otherConnection,
            otherWorkosOrg,
            authorityFixture.connectionOf(otherOrg).selectedSsoActivation,
          ]
        )
      ).rejects.toMatchObject({ code: '23514', constraint: 'browser_selected_sso_proof' });
      await client.query('ROLLBACK TO SAVEPOINT provenance');
      const proved = await client.query(
        `UPDATE uts.browser_sessions
         SET sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4
         WHERE id = $1`,
        [sessionId, connection, workosOrg, flowActivation]
      );
      expect(proved.rowCount).toBe(1);
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
    const stored = await owner.query(
      `SELECT sso_connection_id, sso_organization_id FROM uts.browser_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(stored.rows).toEqual([
      { sso_connection_id: connection, sso_organization_id: workosOrg },
    ]);
  });

  it('refuses a connection without a WorkOS organization, and records none for another provider', async () => {
    const plainOrg = randomUUID();
    const plainDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const plainConnection = `conn_${randomBytes(6).toString('hex')}`;
    authorityFixture.connection(plainOrg, { workosConnectionId: plainConnection });
    authorityFixture.domain(plainOrg, plainDomain);
    authorityFixture.policy(plainOrg, 'required');
    // The live authority refuses a connection with no WorkOS organization (`misconfigured`), so
    // neither the address nor the provider tile starts a flow that could never name it.
    for (const start of [{ ssoDomain: plainDomain }, { ssoConnectionId: plainConnection }]) {
      expect((await startFlow('workos', start)).result).toEqual({
        outcome: 'no_sso_connection',
      });
    }
    const { flow } = await startFlow('github');
    const subject = randomUUID();
    await seedMethod(await accountWithEmail(address()), 'github', subject);
    const github = await complete(flow, { subject, workosOrganizationId: 'org_ignored' });
    expect(await sessionSso(github.sessionToken)).toMatchObject({
      amr: ['oauth'],
      sso_connection_id: null,
      sso_organization_id: null,
    });
  });

  it('refuses a profile of another connection or another domain', async () => {
    expect(
      (await complete(await ssoFlow(), { email: `a@${domain}`, workosConnectionId: 'conn_other' }))
        .result
    ).toMatchObject({ outcome: 'sso_refused' });
    expect(
      (
        await complete(await ssoFlow(), {
          email: 'a@elsewhere.example.com',
          workosConnectionId: connection,
        })
      ).result
    ).toMatchObject({ outcome: 'sso_refused' });
  });

  it('does not link a new WorkOS subject by email even when SSO is required', async () => {
    const email = `member-${randomUUID()}@${domain}`;
    const accountId = await accountWithEmail(email);
    expect(
      (await complete(await ssoFlow(), { email, workosConnectionId: connection })).result
    ).toMatchObject({ outcome: 'account_missing' });
    expect(await auditTypes(accountId)).toEqual([]);
  });
  it('never links SSO to an existing account by email where the domain does not require SSO', async () => {
    const email = `existing-${randomBytes(3).toString('hex')}@${optionalDomain}`;
    const accountId = await accountWithEmail(email);
    const started = await startFlow('workos', { ssoConnectionId: optionalConnection });
    expect(started.result).toEqual({ outcome: 'started', workosConnectionId: optionalConnection });
    expect(
      (await complete(started.flow, { email, workosConnectionId: optionalConnection })).result
    ).toMatchObject({ outcome: 'account_missing' });
    expect(await auditTypes(accountId)).toEqual([]);
  });

  it('refuses a local account on an SSO-required domain through another org linked WorkOS identity (B3-16)', async () => {
    const accountId = await accountWithEmail(`local-${randomBytes(3).toString('hex')}@${domain}`);
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, optionalConnection);
    const started = await startFlow('workos', { ssoConnectionId: optionalConnection });
    expect(started.result).toEqual({ outcome: 'started', workosConnectionId: optionalConnection });
    const { result, sessionToken } = await complete(started.flow, {
      subject,
      email: `local@${optionalDomain}`,
      workosConnectionId: optionalConnection,
      workosOrganizationId: optionalWorkosOrg,
    });
    expect(result).toMatchObject({ outcome: 'sso_required' });
    expect(await sessionRow(sessionToken)).toBeUndefined();
  });

  it('sends an address of a domain that requires SSO to SSO', async () => {
    const email = `someone-${randomBytes(3).toString('hex')}@${domain}`;
    const subject = randomUUID();
    await seedMethod(await accountWithEmail(email), 'google', subject);
    expect(await signIn('google', { subject, email, emailProven: true })).toMatchObject({
      outcome: 'sso_required',
    });
    expect(
      await store.startEmail({
        environment,
        email,
        emailHash: keyed('kilo-uts-email', email),
        sendLimitHash: limitKey(email),
        linkHash: sha256(token()),
        codeHash: keyed('kilo-uts-email-code', `${email}:123456`),
        binderHash: sha256(token()),
        returnTo: '/signin/done',
        clientIp: network.clientIp,
        turnstilePassed: true,
      })
    ).toEqual({ outcome: 'sso_required' });
  });

  it('records the WorkOS text ids on a started flow and a linked method', async () => {
    const flow = await ssoFlow();
    const flowRow = await owner.query<{
      workos_connection_id: string | null;
      workos_organization_id: string | null;
      app_organization_id: string | null;
    }>(
      `SELECT workos_connection_id, workos_organization_id, app_organization_id
       FROM uts.sign_in_flows WHERE state_hash = $1`,
      [sha256(flow.state)]
    );
    // The flow names its connection by the WorkOS ids alone: it reads no mirror row.
    expect(flowRow.rows[0]).toEqual({
      workos_connection_id: connection,
      workos_organization_id: workosOrg,
      app_organization_id: orgId,
    });

    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const linked = await startFlow('workos', {
      intent: { kind: 'link', sessionTokenHash: sha256(session.token), gatePassId },
      ssoDomain: domain,
    });
    expect(linked.result).toEqual({ outcome: 'started', workosConnectionId: connection });
    const subject = randomUUID();
    const email = `linked-${randomUUID()}@${domain}`;
    expect(
      (
        await complete(linked.flow, {
          subject,
          email,
          emailProven: true,
          workosConnectionId: connection,
          workosOrganizationId: workosOrg,
        })
      ).result
    ).toEqual({ outcome: 'linked', returnTo: '/authorize?client_id=kilo-cli' });
    const methodRow = await owner.query<{ workos_connection_id: string | null }>(
      `SELECT workos_connection_id FROM uts.sign_in_methods
       WHERE account_id = $1 AND provider_subject = $2`,
      [accountId, subject]
    );
    expect(methodRow.rows[0]).toEqual({ workos_connection_id: connection });
  });

  it('starts and links a flow whose connection UTS never mirrored', async () => {
    const organization = randomUUID();
    const workosOrganization = `org_${randomUUID()}`;
    const unmirroredConnection = `conn_${randomBytes(6).toString('hex')}`;
    const unmirroredDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const authorityResponse = {
      outcome: 'ok' as const,
      appOrganizationId: organization,
      orgName: 'Unmirrored',
      workosOrganizationId: workosOrganization,
      workosConnectionIds: [unmirroredConnection],
      workosConnectionId: unmirroredConnection,
      verifiedDomains: [unmirroredDomain],
      enforcement: 'required' as const,
    };
    const authority: SsoAuthority = async () => authorityResponse;
    const unmirrored = identityStoreProviderSignIn(new IdentityStore(app), authority, {
      orgs: authorityFixture.orgs,
    });
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const gatePassId = await insertGatePass(owner, accountId, 'method_add', session.id);
    const stateHash = sha256(token());
    const binderHash = sha256(token());
    expect(
      await unmirrored.startFlow({
        environment,
        provider: 'workos',
        stateHash,
        binderHash,
        intent: { kind: 'link', sessionTokenHash: sha256(session.token), gatePassId },
        ssoDomain: unmirroredDomain,
        ssoConnectionId: null,
        ssoConfirmed: null,
        returnTo: '/signin/done',
      })
    ).toEqual({ outcome: 'started', workosConnectionId: unmirroredConnection });
    expect(
      (
        await owner.query(
          'SELECT workos_connection_id FROM uts.sign_in_flows WHERE state_hash = $1',
          [stateHash]
        )
      ).rows
    ).toEqual([{ workos_connection_id: unmirroredConnection }]);
    const subject = randomUUID();
    expect(
      await unmirrored.completeFlow({
        environment,
        provider: 'workos',
        stateHash,
        binderHash,
        identity: {
          subject,
          email: `member@${unmirroredDomain}`,
          emailProven: true,
          workosConnectionId: unmirroredConnection,
          workosOrganizationId: workosOrganization,
        },
        sessionTokenHash: sha256(token()),
        network,
      })
    ).toEqual({ outcome: 'linked', returnTo: '/signin/done' });
    expect(
      (
        await owner.query(
          `SELECT workos_connection_id FROM uts.sign_in_methods
           WHERE account_id = $1 AND provider_subject = $2`,
          [accountId, subject]
        )
      ).rows
    ).toEqual([{ workos_connection_id: unmirroredConnection }]);
  });

  it('requires the verified profile organization and a live membership on an imported account', async () => {
    const organization = randomUUID();
    const workosOrganization = `org_${randomUUID()}`;
    const importedConnection = `conn_${randomBytes(6).toString('hex')}`;
    const importedDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const email = `imported-${randomUUID()}@${importedDomain}`;
    authorityFixture.connection(organization, {
      workosConnectionId: importedConnection,
      workosOrganizationId: workosOrganization,
    });
    authorityFixture.domain(organization, importedDomain);
    authorityFixture.policy(organization, 'required');
    const accountId = `oauth/imported-${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, now())`,
      [accountId, email]
    );
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, importedConnection);
    authorityFixture.member(accountId, organization, 'member');
    const identity = {
      subject,
      email,
      emailProven: true,
      workosConnectionId: importedConnection,
    };
    const flow = async () => await startFlow('workos', { ssoDomain: importedDomain });
    // The flow names the organization, but an imported account signs in only when the verified
    // profile proves that organization too: another one, or none, is refused.
    for (const profileOrganization of [`org_${randomUUID()}`, null]) {
      const refused = await complete((await flow()).flow, {
        ...identity,
        workosOrganizationId: profileOrganization,
      });
      expect(refused.result.outcome).toBe('sso_required');
      expect(await sessionSso(refused.sessionToken)).toBeUndefined();
    }
    const signedIn = await complete((await flow()).flow, {
      ...identity,
      workosOrganizationId: workosOrganization,
    });
    expect(signedIn.result).toMatchObject({ outcome: 'signed_in', signedIn: { accountId } });
    // The identity provider still signs this person in after Web removed them.
    authorityFixture.removeMember(accountId, organization);
    const removed = await complete((await flow()).flow, {
      ...identity,
      workosOrganizationId: workosOrganization,
    });
    expect(removed.result.outcome).toBe('sso_required');
    expect(await sessionSso(removed.sessionToken)).toBeUndefined();
  });

  it('admits a removed imported WorkOS account only when Web attests a pending restoration invite', async () => {
    const organization = randomUUID();
    const workosOrganization = `org_${randomUUID()}`;
    const importedConnection = `conn_${randomBytes(6).toString('hex')}`;
    const importedDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const email = `restore-${randomUUID()}@${importedDomain}`;
    authorityFixture.connection(organization, {
      workosConnectionId: importedConnection,
      workosOrganizationId: workosOrganization,
    });
    authorityFixture.domain(organization, importedDomain);
    authorityFixture.policy(organization, 'required');
    const accountId = `oauth/imported-restore-${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, now())`,
      [accountId, email]
    );
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, importedConnection);

    let admission: 'member' | 'invited' | 'denied' | 'unavailable' = 'denied';
    const restoreStore = identityStoreProviderSignIn(new IdentityStore(app), authorityFixture.sso, {
      freshSso: authorityFixture.sso,
      orgs: authorityFixture.orgs,
      signInOrgAdmission: async () => {
        if (admission === 'unavailable') return { kind: 'unavailable' };
        return { kind: admission };
      },
    });
    const runAttempt = async () => {
      const state = token();
      const binder = token();
      const started = await restoreStore.startFlow({
        environment,
        provider: 'workos',
        stateHash: sha256(state),
        binderHash: sha256(binder),
        returnTo: '/authorize?client_id=kilo-web',
        intent: { kind: 'sign_in' },
        ssoDomain: importedDomain,
        ssoConnectionId: null,
        ssoConfirmed: null,
      });
      expect(started.outcome).toBe('started');
      const sessionToken = token();
      const result = await restoreStore.completeFlow({
        environment,
        provider: 'workos',
        stateHash: sha256(state),
        binderHash: sha256(binder),
        identity: {
          subject,
          email,
          emailProven: true,
          workosConnectionId: importedConnection,
          workosOrganizationId: workosOrganization,
        },
        sessionTokenHash: sha256(sessionToken),
        network,
      });
      return { result, sessionToken };
    };

    const refused = await runAttempt();
    expect(refused.result.outcome).toBe('sso_required');
    expect(await sessionSso(refused.sessionToken)).toBeUndefined();

    admission = 'invited';
    const admitted = await runAttempt();
    expect(admitted.result).toMatchObject({ outcome: 'signed_in', signedIn: { accountId } });
    const rows = await auditRows(accountId);
    const created = rows.find(row => row.type === 'ai.kilo.uts.session.created');
    expect(created?.event.data.attributes).toMatchObject({ restorationInvite: true });
  });

  it('fences an imported WorkOS sign-in when a newer subject operation supersedes the prefetched authorityVersion', async () => {
    const organization = randomUUID();
    const workosOrganization = `org_${randomUUID()}`;
    const importedConnection = `conn_${randomBytes(6).toString('hex')}`;
    const importedDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const email = `fenced-${randomUUID()}@${importedDomain}`;
    authorityFixture.connection(organization, {
      workosConnectionId: importedConnection,
      workosOrganizationId: workosOrganization,
    });
    authorityFixture.domain(organization, importedDomain);
    authorityFixture.policy(organization, 'required');
    const accountId = `oauth/imported-fenced-${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, now())`,
      [accountId, email]
    );
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, importedConnection);

    // Record a newer membership_sync operation at source_version 10 after a prefetched read at version 9.
    await owner.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version, expires_at)
       VALUES ($1, 'membership_sync', $2, 10, now() + interval '7 days')`,
      [randomUUID(), accountId]
    );

    const fencedStore = identityStoreProviderSignIn(new IdentityStore(app), authorityFixture.sso, {
      freshSso: authorityFixture.sso,
      orgs: async () => ({
        outcome: 'ok',
        authority_version: 9,
        organizations: [
          { id: organization, name: 'Acme', role: 'member', ssoEnforcement: 'required' },
        ],
      }),
    });
    const state = token();
    const binder = token();
    const started = await fencedStore.startFlow({
      environment,
      provider: 'workos',
      stateHash: sha256(state),
      binderHash: sha256(binder),
      returnTo: '/authorize?client_id=kilo-web',
      intent: { kind: 'sign_in' },
      ssoDomain: importedDomain,
      ssoConnectionId: null,
      ssoConfirmed: null,
    });
    expect(started.outcome).toBe('started');
    const sessionToken = token();
    await expect(
      fencedStore.completeFlow({
        environment,
        provider: 'workos',
        stateHash: sha256(state),
        binderHash: sha256(binder),
        identity: {
          subject,
          email,
          emailProven: true,
          workosConnectionId: importedConnection,
          workosOrganizationId: workosOrganization,
        },
        sessionTokenHash: sha256(sessionToken),
        network,
      })
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(await sessionSso(sessionToken)).toBeUndefined();
  });

  it('reads the live authority between a card and its POST, never the memoized answer', async () => {
    resetSsoAuthorityCache();
    const organization = randomUUID();
    const workosOrganization = `org_${randomUUID()}`;
    const liveConnection = `conn_${randomBytes(6).toString('hex')}`;
    const firstDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const secondDomain = `${randomBytes(4).toString('hex')}.example.org`;
    authorityFixture.connection(organization, {
      workosConnectionId: liveConnection,
      workosOrganizationId: workosOrganization,
    });
    authorityFixture.domain(organization, firstDomain);
    authorityFixture.policy(organization, 'required');
    const cached = memoizeSsoAuthority(authorityFixture.sso);
    const live = identityStoreProviderSignIn(new IdentityStore(app), cached, {
      freshSso: authorityFixture.sso,
      orgs: authorityFixture.orgs,
    });
    expect(await ssoConnectionCard(authorityFixture.sso, liveConnection)).toMatchObject({
      organizationId: workosOrganization,
      domains: [firstDomain],
    });
    authorityFixture.domain(organization, secondDomain);
    // A sync added a verified domain. The confirmation POST re-renders the card for what Web
    // answers now, and the start refuses the stale confirmation instead of starting WorkOS.
    expect(await ssoConnectionCard(authorityFixture.sso, liveConnection)).toMatchObject({
      domains: [firstDomain, secondDomain].sort(),
    });
    const stateHash = sha256(token());
    expect(
      await live.startFlow({
        environment,
        provider: 'workos',
        stateHash,
        binderHash: sha256(token()),
        intent: { kind: 'sign_in' },
        ssoDomain: null,
        ssoConnectionId: liveConnection,
        ssoConfirmed: { organizationId: workosOrganization, domains: [firstDomain] },
        returnTo: '/signin/done',
      })
    ).toEqual({ outcome: 'sso_changed' });
  });

  it('starts a CLI SSO flow for a required organization when the session proves another one', async () => {
    const firstOrg = randomUUID();
    const firstWorkosOrg = `org_${randomUUID()}`;
    const firstConnection = `conn_${randomBytes(6).toString('hex')}`;
    const firstDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const secondOrg = randomUUID();
    const secondWorkosOrg = `org_${randomUUID()}`;
    const secondConnection = `conn_${randomBytes(6).toString('hex')}`;
    const secondDomain = `${randomBytes(4).toString('hex')}.example.org`;
    for (const [org, workosOrganization, orgDomain, orgConnection] of [
      [firstOrg, firstWorkosOrg, firstDomain, firstConnection],
      [secondOrg, secondWorkosOrg, secondDomain, secondConnection],
    ] as const) {
      authorityFixture.connection(org, {
        workosConnectionId: orgConnection,
        workosOrganizationId: workosOrganization,
      });
      authorityFixture.domain(org, orgDomain);
      authorityFixture.policy(org, 'required');
    }
    const accountId = await insertAccount(owner);
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, firstConnection);
    authorityFixture.member(accountId, firstOrg, 'member');
    authorityFixture.member(accountId, secondOrg, 'member');
    // The browser signs in through the first organization's connection, so the session carries
    // that organization's WorkOS proof and activation marker.
    const signedInFlow = await startFlow('workos', { ssoConnectionId: firstConnection });
    expect(signedInFlow.result).toEqual({
      outcome: 'started',
      workosConnectionId: firstConnection,
    });
    const signedIn = await complete(signedInFlow.flow, {
      subject,
      email: `member@${firstDomain}`,
      workosConnectionId: firstConnection,
      workosOrganizationId: firstWorkosOrg,
    });
    expect(signedIn.result.outcome).toBe('signed_in');
    expect(await sessionSso(signedIn.sessionToken)).toMatchObject({
      sso_connection_id: firstConnection,
      sso_organization_id: firstWorkosOrg,
      selected_sso_activation: null,
    });
    // The second organization requires SSO, and the session's proof for the first organization
    // is not one: the preflight asks for SSO and the start accepts the marker it answered.
    const preflight = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso, {
      freshOrgs: authorityFixture.orgs,
    });
    const answer = await preflight.cliOrgPreflight(sha256(signedIn.sessionToken), secondOrg);
    if (answer.kind !== 'needs_sso') throw new Error(`expected SSO, got ${answer.kind}`);
    const started = await startFlow('workos', {
      intent: {
        kind: 'sign_in',
        cliOrgSso: {
          sessionId: answer.session.sessionId,
          sessionTokenHash: sha256(signedIn.sessionToken),
          orgId: secondOrg,
          activation: answer.activation,
        },
      },
    });
    expect(started.result).toEqual({ outcome: 'started', workosConnectionId: secondConnection });
  });

  it('records the policy source organization a CLI flow inherits from its parent', async () => {
    const parentOrg = randomUUID();
    const childOrg = randomUUID();
    const parentWorkosOrg = `org_${randomUUID()}`;
    const parentConnection = `conn_${randomBytes(6).toString('hex')}`;
    const parentDomain = `${randomBytes(4).toString('hex')}.example.org`;
    // Web answers the child organization's required policy with the parent organization that owns
    // the connection, and the child appears in the account's list with that effective policy.
    const parentAuthority = {
      outcome: 'ok' as const,
      appOrganizationId: parentOrg,
      orgName: 'Parent organization',
      workosOrganizationId: parentWorkosOrg,
      workosConnectionIds: [parentConnection],
      workosConnectionId: parentConnection,
      verifiedDomains: [parentDomain],
      enforcement: 'required' as const,
    };
    const sso: SsoAuthority = async input =>
      (input.kind === 'organization' && input.appOrganizationId === childOrg) ||
      (input.kind === 'connection' && input.workosConnectionId === parentConnection)
        ? parentAuthority
        : { outcome: 'not_found' };
    const orgs: OrgsDirectory = async input => ({
      outcome: 'ok',
      organizations:
        input.appOrganizationId === childOrg
          ? [
              {
                id: childOrg,
                name: 'Child organization',
                role: 'member',
                ssoEnforcement: 'required',
              },
            ]
          : [],
    });
    const accountId = await insertAccount(owner);
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, parentConnection);
    const session = await browserSession(accountId);
    const signIn = identityStoreSignIn(new IdentityStore(app), sso, { freshOrgs: orgs });
    const answer = await signIn.cliOrgPreflight(sha256(session.token), childOrg);
    if (answer.kind !== 'needs_sso') throw new Error(`expected SSO, got ${answer.kind}`);
    const flowStore = identityStoreProviderSignIn(new IdentityStore(app), sso, { orgs });
    const stateHash = sha256(token());
    const binderHash = sha256(token());
    expect(
      await flowStore.startFlow({
        environment,
        provider: 'workos',
        stateHash,
        binderHash,
        intent: {
          kind: 'sign_in',
          cliOrgSso: {
            sessionId: session.id,
            sessionTokenHash: sha256(session.token),
            orgId: childOrg,
            activation: answer.activation,
          },
        },
        ssoDomain: null,
        ssoConnectionId: null,
        ssoConfirmed: null,
        returnTo: '/authorize?client_id=kilo-cli',
      })
    ).toEqual({ outcome: 'started', workosConnectionId: parentConnection });
    // The flow names the organization whose policy owns the connection, not the child that
    // inherits it: the callback compares both ids against that live authority.
    expect(
      (
        await owner.query(
          `SELECT app_organization_id, workos_connection_id, workos_organization_id
           FROM uts.sign_in_flows WHERE state_hash = $1`,
          [stateHash]
        )
      ).rows
    ).toEqual([
      {
        app_organization_id: parentOrg,
        workos_connection_id: parentConnection,
        workos_organization_id: parentWorkosOrg,
      },
    ]);
    const sessionToken = token();
    expect(
      await flowStore.completeFlow({
        environment,
        provider: 'workos',
        stateHash,
        binderHash,
        identity: {
          subject,
          email: `member@${parentDomain}`,
          emailProven: false,
          workosConnectionId: parentConnection,
          workosOrganizationId: parentWorkosOrg,
        },
        sessionTokenHash: sha256(sessionToken),
        network,
        cliOrgSso: {
          sessionId: session.id,
          sessionTokenHash: sha256(session.token),
          orgId: childOrg,
          activation: answer.activation,
        },
      })
    ).toMatchObject({ outcome: 'signed_in' });
    expect(await sessionSso(sessionToken)).toMatchObject({
      sso_connection_id: parentConnection,
      sso_organization_id: parentWorkosOrg,
    });
  });

  it('leaves a WorkOS flow and session activation null and accepts the marker its session derives', async () => {
    // A non-CLI WorkOS flow writes no marker of its own, and the session it signs in copies that
    // null: the start check then accepts the local marker a preflight derives from the session and
    // the organization.
    const flow = await ssoFlow();
    const flowRow = await owner.query<{ selected_sso_activation: string | null }>(
      'SELECT selected_sso_activation FROM uts.sign_in_flows WHERE state_hash = $1',
      [sha256(flow.state)]
    );
    expect(flowRow.rows[0]).toEqual({ selected_sso_activation: null });
    // The session that flow signs in carries no marker either.
    const accountId = await insertAccount(owner);
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, connection);
    authorityFixture.member(accountId, orgId, 'member');
    const signedIn = await complete(flow, {
      subject,
      email: `member@${domain}`,
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    expect(signedIn.result.outcome).toBe('signed_in');
    const session = await sessionSso(signedIn.sessionToken);
    expect(session).toMatchObject({
      sso_connection_id: connection,
      sso_organization_id: workosOrg,
      selected_sso_activation: null,
    });
    const sessionId = (
      await owner.query<{ id: string }>(
        'SELECT id FROM uts.browser_sessions WHERE token_hash = $1',
        [sha256(signedIn.sessionToken)]
      )
    ).rows[0].id;
    // The preflight derives that marker from the session and the organization. While the
    // organization still requires SSO, the start accepts it for the session that proved it.
    expect(
      (
        await startFlow('workos', {
          intent: {
            kind: 'sign_in',
            cliOrgSso: {
              sessionId,
              sessionTokenHash: sha256(signedIn.sessionToken),
              orgId,
              activation: localSsoActivation(sessionId, orgId),
            },
          },
        })
      ).result
    ).toEqual({ outcome: 'started', workosConnectionId: connection });

    const unmirroredOrg = randomUUID();
    const unmirroredWorkosOrg = `org_${randomUUID()}`;
    const unmirroredConnection = `conn_${randomBytes(6).toString('hex')}`;
    const unmirroredDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const authority: SsoAuthority = async () => ({
      outcome: 'ok',
      appOrganizationId: unmirroredOrg,
      orgName: 'Unmirrored',
      workosOrganizationId: unmirroredWorkosOrg,
      workosConnectionIds: [unmirroredConnection],
      workosConnectionId: unmirroredConnection,
      verifiedDomains: [unmirroredDomain],
      enforcement: 'required',
    });
    const unmirrored = identityStoreProviderSignIn(new IdentityStore(app), authority, {
      orgs: authorityFixture.orgs,
    });
    const unmirroredState = sha256(token());
    expect(
      await unmirrored.startFlow({
        environment,
        provider: 'workos',
        stateHash: unmirroredState,
        binderHash: sha256(token()),
        intent: { kind: 'sign_in' },
        ssoDomain: null,
        ssoConnectionId: unmirroredConnection,
        ssoConfirmed: null,
        returnTo: '/authorize?client_id=kilo-cli',
      })
    ).toEqual({ outcome: 'started', workosConnectionId: unmirroredConnection });
    expect(
      (
        await owner.query(
          'SELECT selected_sso_activation FROM uts.sign_in_flows WHERE state_hash = $1',
          [unmirroredState]
        )
      ).rows
    ).toEqual([{ selected_sso_activation: null }]);
  });

  it('starts a CLI flow from the activation marker a preflight answered', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    authorityFixture.member(accountId, orgId, 'member');
    // The preflight derived the marker from the session and the organization before the session
    // held any proof; the signed continuation carries it to this start.
    const marker = localSsoActivation(session.id, orgId);
    expect(
      (
        await startFlow('workos', {
          intent: {
            kind: 'sign_in',
            cliOrgSso: {
              sessionId: session.id,
              sessionTokenHash: sha256(session.token),
              orgId,
              activation: marker,
            },
          },
        })
      ).result
    ).toEqual({ outcome: 'started', workosConnectionId: connection });
  });
});

describe('email sign-in', () => {
  /** The binder each sent email's browser holds, by link. */
  const binders = new Map<string, string>();

  // Every case enters codes from the same client network; each starts with a fresh network count.
  beforeEach(async () => {
    await owner.query('DELETE FROM uts.network_email_code_failures');
  });

  async function sendEmail(email: string, code = '123456') {
    return await sendEmailFrom(network.clientIp, email, code);
  }

  async function sendEmailFrom(
    clientIp: string | null,
    email: string,
    code = '123456',
    turnstilePassed = true,
    returnTo = '/signin/done'
  ) {
    const link = token();
    const binder = token();
    binders.set(link, binder);
    const result = await store.startEmail({
      environment,
      email,
      emailHash: keyed('kilo-uts-email', email),
      sendLimitHash: limitKey(email),
      linkHash: sha256(link),
      codeHash: keyed('kilo-uts-email-code', `${email}:${code}`),
      binderHash: sha256(binder),
      returnTo,
      clientIp,
      turnstilePassed,
    });
    return { link, result };
  }

  /**
   * Enters a code in the browser that started every email so far (`binders`), or in another
   * browser that holds none of their binder cookies.
   */
  async function enter(
    email: string,
    code: string,
    from: NetworkContext = network,
    browser: 'same' | 'other' = 'same'
  ) {
    const sessionToken = token();
    const result = await store.verifyEmailCode({
      environment,
      emailHash: keyed('kilo-uts-email', email),
      sendLimitHash: limitKey(email),
      codeHash: keyed('kilo-uts-email-code', `${email}:${code}`),
      sessionTokenHash: sha256(sessionToken),
      network: from,
      binderHashes: browser === 'same' ? [...binders.values()].map(binder => sha256(binder)) : [],
      unboundReturnTo: UNBOUND_RETURN,
    });
    return { result, sessionToken };
  }

  /** Opens the link in the browser that asked for it, or in another one. */
  async function follow(link: string, browser: 'same' | 'other' | 'other_confirmed' = 'same') {
    const binder = binders.get(link);
    return await store.completeEmailLink({
      environment,
      linkHash: sha256(link),
      binderHash: browser === 'same' && binder !== undefined ? sha256(binder) : null,
      otherBrowser: browser === 'other_confirmed',
      sessionTokenHash: sha256(token()),
      network,
    });
  }

  it('locks the mailbox limit row before the code, so a wrong entry cannot deadlock a concurrent start', async () => {
    const email = address();
    const isolated = { ...network, clientIp: '198.51.100.60' };
    await sendEmailFrom(isolated.clientIp, email);
    const emailHash = keyed('kilo-uts-email', email);
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM uts.email_code_limits WHERE email_hash = $1 FOR UPDATE', [
      emailHash,
    ]);
    const pending = store.verifyEmailCode({
      environment,
      emailHash,
      sendLimitHash: emailHash,
      codeHash: keyed('kilo-uts-email-code', `${email}:654321`),
      sessionTokenHash: sha256(token()),
      network: isolated,
      binderHashes: [],
      unboundReturnTo: UNBOUND_RETURN,
    });
    try {
      await waitForLockWaiters(owner, pid, 1);
      // The entry waits on the mailbox limit, the row a start holds first. The code row it will
      // judge is still free, so a start holding the limit can reach and update the codes.
      const aside = await db.connectAsOwner();
      try {
        await expect(
          aside.query('SELECT 1 FROM uts.email_codes WHERE email_hash = $1 FOR UPDATE NOWAIT', [
            emailHash,
          ])
        ).resolves.toBeDefined();
      } finally {
        await aside.end();
      }
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    expect((await pending).outcome).toBe('invalid_code');
  });

  it('preserves active email failure windows and mailbox stops until expiry', async () => {
    const email = address();
    const hash = keyed('kilo-uts-email', email);
    await sendEmail(email);
    await enter(email, '654321');
    await enter(email, '654321');
    await expect(
      app.query(`UPDATE uts.network_email_code_failures SET failures = 1`)
    ).rejects.toMatchObject({ code: '23514', constraint: 'sign_in_failure_window' });
    await expect(
      app.query(`UPDATE uts.email_code_limits SET failures_in_day = 0 WHERE email_hash = $1`, [
        hash,
      ])
    ).rejects.toMatchObject({ code: '23514', constraint: 'mailbox_code_windows' });
    await expect(
      app.query(`UPDATE uts.email_code_limits SET sent_in_hour = 0 WHERE email_hash = $1`, [hash])
    ).rejects.toMatchObject({ code: '23514', constraint: 'mailbox_code_windows' });
    await owner.query(
      `UPDATE uts.email_code_limits SET status = 'stopped', stopped_until = now() + interval '1 hour'
       WHERE email_hash = $1`,
      [hash]
    );
    await expect(
      app.query(
        `UPDATE uts.email_code_limits SET status = 'open', stopped_until = NULL WHERE email_hash = $1`,
        [hash]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'mailbox_code_stop' });
    await expect(
      app.query(`UPDATE uts.email_code_limits SET stopped_until = now() WHERE email_hash = $1`, [
        hash,
      ])
    ).rejects.toMatchObject({ code: '23514', constraint: 'mailbox_code_stop' });
    expect((await sendEmail(email)).result).toMatchObject({ outcome: 'stored', withCode: false });

    await owner.query(
      `UPDATE uts.email_code_limits SET hour_started_at = now() - interval '2 hours',
         day_started_at = now() - interval '2 days', stopped_until = now() - interval '1 second'
       WHERE email_hash = $1`,
      [hash]
    );
    await owner.query(
      `UPDATE uts.network_email_code_failures SET window_started_at = now() - interval '2 hours'`
    );
    expect((await sendEmail(email)).result).toMatchObject({ outcome: 'stored', withCode: true });
    expect((await enter(email, '654321')).result).toMatchObject({ outcome: 'invalid_code' });
    expect(
      (
        await owner.query(
          `SELECT failures_in_day, sent_in_hour, status FROM uts.email_code_limits WHERE email_hash = $1`,
          [hash]
        )
      ).rows
    ).toEqual([{ failures_in_day: 1, sent_in_hour: 1, status: 'open' }]);
    expect(
      (await owner.query('SELECT failures FROM uts.network_email_code_failures')).rows
    ).toEqual([{ failures: 1 }]);
  });

  it('refuses an email settlement from the live authority when the domain becomes required inside the absence window', async () => {
    resetSsoAuthorityCache();
    const organization = randomUUID();
    const domain = `${randomBytes(4).toString('hex')}.example.org`;
    authorityFixture.connection(organization, {
      workosConnectionId: `conn_${randomBytes(6).toString('hex')}`,
      workosOrganizationId: `org_${randomBytes(6).toString('hex')}`,
    });
    const cached = memoizeSsoAuthority(authorityFixture.sso);
    const live = identityStoreProviderSignIn(new IdentityStore(app), cached, {
      freshSso: authorityFixture.sso,
      orgs: authorityFixture.orgs,
    });
    const email = `member-${randomBytes(3).toString('hex')}@${domain}`;
    await accountWithEmailMethod(email);
    // The start reads the absence from the memoized authority and memoizes it for 15 seconds.
    expect(
      await live.startEmail({
        environment,
        email,
        emailHash: keyed('kilo-uts-email', email),
        sendLimitHash: limitKey(email),
        linkHash: sha256(token()),
        codeHash: keyed('kilo-uts-email-code', `${email}:123456`),
        binderHash: sha256(token()),
        returnTo: '/signin/done',
        clientIp: network.clientIp,
        turnstilePassed: true,
      })
    ).toMatchObject({ outcome: 'stored', withCode: true });
    authorityFixture.domain(organization, domain);
    authorityFixture.policy(organization, 'required');
    expect(
      await live.verifyEmailCode({
        environment,
        emailHash: keyed('kilo-uts-email', email),
        sendLimitHash: limitKey(email),
        codeHash: keyed('kilo-uts-email-code', `${email}:123456`),
        sessionTokenHash: sha256(token()),
        network,
        binderHashes: [],
        unboundReturnTo: UNBOUND_RETURN,
      })
    ).toMatchObject({ outcome: 'sso_required' });
  });

  it('consumes valid codes and links without attaching an email method or creating a session', async () => {
    const email = address();
    const accountId = await accountWithEmail(email);
    const { link: codeLink } = await sendEmail(email);
    const verified = await enter(email, '123456');
    expect(verified.result.outcome).toBe('account_missing');
    expect(await sessionRow(verified.sessionToken)).toBeUndefined();
    expect((await follow(codeLink)).outcome).toBe('invalid_link');
    const { link } = await sendEmail(email);
    expect((await follow(link)).outcome).toBe('account_missing');
    expect((await follow(link)).outcome).toBe('invalid_link');
    expect(
      (await owner.query('SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1', [accountId]))
        .rows
    ).toEqual([]);

    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [accountId, email, email]
    );
    await sendEmail(email);
    expect((await enter(email, '123456')).result).toMatchObject({
      outcome: 'signed_in',
      signedIn: { accountId, accountCreated: false },
    });
  });

  it('keeps the delivered code valid across an undelivered resend and supersedes it only on delivery', async () => {
    const settle = async (email: string, result: StartEmailResult, delivered: boolean) => {
      expect(result.outcome).toBe('stored');
      if (result.outcome !== 'stored') return;
      await store.settleEmailStart({
        emailHash: keyed('kilo-uts-email', email),
        sendLimitHash: limitKey(email),
        id: result.id,
        delivered,
      });
    };

    // A resend whose mail failed exhausts only itself: the code already in the inbox signs in.
    const undelivered = address();
    const undeliveredAccount = await accountWithEmail(undelivered);
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [undeliveredAccount, undelivered, undelivered]
    );
    await settle(undelivered, (await sendEmail(undelivered, '111111')).result, true);
    await settle(undelivered, (await sendEmail(undelivered, '222222')).result, false);
    expect((await enter(undelivered, '222222')).result).toMatchObject({
      outcome: 'invalid_code',
    });
    expect((await enter(undelivered, '111111')).result).toMatchObject({ outcome: 'signed_in' });

    // A delivered resend supersedes the earlier code, which no longer signs in.
    const delivered = address();
    const deliveredAccount = await accountWithEmail(delivered);
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [deliveredAccount, delivered, delivered]
    );
    await settle(delivered, (await sendEmail(delivered, '333333')).result, true);
    await settle(delivered, (await sendEmail(delivered, '444444')).result, true);
    expect((await enter(delivered, '333333')).result).toMatchObject({ outcome: 'invalid_code' });
    expect((await enter(delivered, '444444')).result).toMatchObject({ outcome: 'signed_in' });
  });

  it('never exhausts a newer delivered start when an older settlement lands after it', async () => {
    const email = address();
    const accountId = await accountWithEmail(email);
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [accountId, email, email]
    );
    const first = await sendEmail(email, '111111');
    const second = await sendEmail(email, '222222');
    if (first.result.outcome !== 'stored' || second.result.outcome !== 'stored') {
      throw new Error('expected both starts stored');
    }
    const settle = (id: string) =>
      store.settleEmailStart({
        emailHash: keyed('kilo-uts-email', email),
        sendLimitHash: limitKey(email),
        id,
        delivered: true,
      });
    // The newer start settles first, then the older start's late settlement lands: the newer
    // code must survive, because a settlement supersedes only starts older than itself.
    await settle(second.result.id);
    await settle(first.result.id);
    expect((await enter(email, '222222')).result).toMatchObject({ outcome: 'signed_in' });
  });

  it('counts a wrong entry against every pending code it was compared with', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    await sendEmail(email, '111111');
    await sendEmail(email, '222222');
    expect((await enter(email, '000000')).result).toMatchObject({ outcome: 'invalid_code' });
    const hash = keyed('kilo-uts-email', email);
    const { rows } = await owner.query<{ attempts: number }>(
      `SELECT attempts FROM uts.email_codes
       WHERE purpose = 'sign_in' AND email_hash = $1 AND status = 'pending' ORDER BY created_at`,
      [hash]
    );
    expect(rows.map(row => row.attempts)).toEqual([1, 1]);
    // Four more wrong entries exhaust both codes: the older one kept no uncounted guesses.
    for (let entry = 0; entry < 4; entry += 1) await enter(email, '000000');
    expect((await enter(email, '111111')).result).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 0,
      returnTo: null,
      bound: false,
    });
  });

  it('carries the start Turnstile proof of the redeemed challenge, not the mail transport', async () => {
    for (const turnstilePassed of [true, false]) {
      const email = address();
      await accountWithEmail(email);
      await sendEmailFrom(network.clientIp, email, '123456', turnstilePassed);
      expect(
        await store.verifyEmailCode({
          environment,
          emailHash: keyed('kilo-uts-email', email),
          sendLimitHash: limitKey(email),
          codeHash: keyed('kilo-uts-email-code', `${email}:123456`),
          sessionTokenHash: sha256(token()),
          network,
          binderHashes: [],
          unboundReturnTo: UNBOUND_RETURN,
          redeemOnly: true,
        })
      ).toMatchObject({ outcome: 'redeemed_email', turnstilePassed, bound: false });
    }
  });

  it('refuses a code entry without a code hash, and leaves the code pending (migration 0022)', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    await sendEmail(email);
    await expect(
      store.verifyEmailCode({
        environment,
        emailHash: keyed('kilo-uts-email', email),
        sendLimitHash: limitKey(email),
        codeHash: null as unknown as Uint8Array,
        sessionTokenHash: sha256(token()),
        network,
        binderHashes: [...binders.values()].map(binder => sha256(binder)),
        unboundReturnTo: UNBOUND_RETURN,
      })
    ).rejects.toMatchObject({ failure: 'permanent', sqlState: '22004' });
    const stored = await owner.query(
      'SELECT status, attempts FROM uts.email_codes WHERE email = $1',
      [email]
    );
    expect(stored.rows).toEqual([{ status: 'pending', attempts: 0 }]);
  });

  it('refuses guesses across older codes: a delivered new email exhausts every earlier code', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    const first = await sendEmail(email, '111111');
    const second = await sendEmail(email, '222222');
    if (second.result.outcome !== 'stored') throw new Error('expected a stored start');
    await store.settleEmailStart({
      emailHash: keyed('kilo-uts-email', email),
      sendLimitHash: limitKey(email),
      id: second.result.id,
      delivered: true,
    });
    expect((await enter(email, '111111')).result).toMatchObject({ outcome: 'invalid_code' });
    // Five wrong entries exhaust the newest code; no older code takes over.
    for (let entry = 0; entry < 5; entry += 1) await enter(email, '000000');
    expect((await enter(email, '111111')).result).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 0,
      returnTo: null,
      bound: false,
    });
    // The older email's link still works.
    expect(await follow(first.link)).toMatchObject({ outcome: 'signed_in' });
  });

  it('asks for a confirmation when a link is opened in another browser', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    const { link } = await sendEmailFrom(
      network.clientIp,
      email,
      '123456',
      true,
      '/device?user_code=STARTER'
    );
    expect(await follow(link, 'other')).toEqual({
      outcome: 'confirm_other_browser',
      email,
      returnTo: '/device?user_code=STARTER',
    });
    // B3-C8: confirming in another browser never follows the starter's stored return path.
    expect(await follow(link, 'other_confirmed')).toMatchObject({
      outcome: 'signed_in',
      returnTo: '/signin/done',
    });
    expect(await store.readEmailLink(sha256(link))).toBeNull();
    // The starting browser still follows its stored return path.
    const own = await sendEmailFrom(
      network.clientIp,
      email,
      '654321',
      true,
      '/device?user_code=STARTER'
    );
    expect(await follow(own.link)).toMatchObject({
      outcome: 'signed_in',
      returnTo: '/device?user_code=STARTER',
    });
  });

  it('follows the stored return only for the browser that started the email (B3-01)', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    await sendEmail(email);
    // Another browser's right code proves the mailbox, but returns to its own form's path.
    expect((await enter(email, '123456', network, 'other')).result).toMatchObject({
      outcome: 'signed_in',
      returnTo: UNBOUND_RETURN,
    });
    await sendEmail(email, '654321');
    expect((await enter(email, '000000', network, 'other')).result).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 4,
      returnTo: UNBOUND_RETURN,
      bound: false,
    });
    // The starting browser follows the stored request.
    expect((await enter(email, '654321')).result).toMatchObject({
      outcome: 'signed_in',
      returnTo: '/signin/done',
    });
  });

  it('charges a miss to the network like a wrong guess, and a right code nothing (B3-03)', async () => {
    expect((await enter(address(), '123456')).result).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 0,
      returnTo: null,
      bound: false,
    });
    const failures = () => owner.query('SELECT failures FROM uts.network_email_code_failures');
    expect((await failures()).rows).toEqual([{ failures: 1 }]);
    const email = address();
    await accountWithEmailMethod(email);
    await sendEmail(email);
    expect((await enter(email, '123456')).result).toMatchObject({ outcome: 'signed_in' });
    expect((await failures()).rows).toEqual([{ failures: 1 }]);
  });

  it('never compares a right guess past the cap while a wrong one holds the last slot (B3-02)', async () => {
    await owner.query(
      `INSERT INTO uts.network_email_code_failures (client_network, failures, window_started_at)
       VALUES ('192.0.2.0/24', 29, now())`
    );
    const email = address();
    const accountId = await accountWithEmailMethod(email);
    await sendEmail(email);
    const storeOn = (client: pg.Client) =>
      identityStoreProviderSignIn(new IdentityStore(client), authorityFixture.sso, {
        orgs: authorityFixture.orgs,
      });
    const entry = (entryStore: ProviderSignInStore, code: string, sessionToken: string) =>
      entryStore.verifyEmailCode({
        environment,
        emailHash: keyed('kilo-uts-email', email),
        sendLimitHash: limitKey(email),
        codeHash: keyed('kilo-uts-email-code', `${email}:${code}`),
        sessionTokenHash: sha256(sessionToken),
        network,
        binderHashes: [...binders.values()].map(binder => sha256(binder)),
        unboundReturnTo: UNBOUND_RETURN,
      });
    let wrongClient: pg.Client | undefined;
    let rightClient: pg.Client | undefined;
    let blocker: pg.Client | undefined;
    try {
      wrongClient = await db.connect('uts_app_a');
      rightClient = await db.connect('uts_app_a');
      const [wrongStore, rightStore] = [storeOn(wrongClient), storeOn(rightClient)];
      const rightToken = token();
      let wrong;
      let right;
      blocker = await db.connectAsOwner();
      const {
        rows: [{ pid }],
      } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM uts.email_code_limits WHERE email_hash = $1 FOR UPDATE', [
        limitKey(email),
      ]);
      try {
        wrong = entry(wrongStore, '000000', token());
        await waitForLockWaiters(owner, pid, 1);
        right = entry(rightStore, '123456', rightToken);
        await waitForLockWaiters(owner, pid, 2);
      } finally {
        await blocker.query('ROLLBACK');
      }
      expect(await wrong).toMatchObject({ outcome: 'invalid_code' });
      expect(await right).toEqual({ outcome: 'network_limited' });
      expect(await sessionRow(rightToken)).toBeUndefined();
      const sessions = await owner.query(
        'SELECT 1 FROM uts.browser_sessions WHERE account_id = $1',
        [accountId]
      );
      expect(sessions.rowCount).toBe(0);
      expect(
        (await owner.query('SELECT failures FROM uts.network_email_code_failures')).rows
      ).toEqual([{ failures: 30 }]);
    } finally {
      await Promise.allSettled([
        ...(wrongClient ? [wrongClient.end()] : []),
        ...(rightClient ? [rightClient.end()] : []),
        ...(blocker ? [blocker.end()] : []),
      ]);
    }
  });

  it('counts every +tag spelling of a mailbox against one send limit (B3-27)', async () => {
    const local = randomBytes(5).toString('hex');
    const sent = [];
    for (let tag = 1; tag <= 6; tag += 1) {
      sent.push((await sendEmail(`${local}+${tag}@example.com`)).result);
    }
    expect(sent.map(result => result.outcome === 'stored' && result.withCode)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    const limits = await owner.query<{ sent_in_hour: number; status: string }>(
      `SELECT sent_in_hour, status FROM uts.email_code_limits WHERE email_hash = $1`,
      [keyed('kilo-uts-email', `${local}@example.com`)]
    );
    expect(limits.rows).toEqual([{ sent_in_hour: 5, status: 'stopped' }]);
    // Each spelling keeps its own code: the first tag's code still names its own address.
    expect(sendLimitAddress(`${local}+1@example.com`)).toBe(`${local}@example.com`);
    expect(sendLimitAddress(`+${local}@example.com`)).toBe(`+${local}@example.com`);
  });

  it('counts dotted and googlemail spellings of one Gmail mailbox against one send limit', async () => {
    expect(sendLimitAddress('a.b+1@gmail.com')).toBe('ab@gmail.com');
    expect(sendLimitAddress('ab+2@googlemail.com')).toBe('ab@gmail.com');
    expect(sendLimitAddress('a.b@example.com')).toBe('a.b@example.com');
    const local = randomBytes(5).toString('hex');
    const spellings = [
      `${local.slice(0, 2)}.${local.slice(2)}+1@gmail.com`,
      `${local}+2@googlemail.com`,
      `${local.slice(0, 4)}.${local.slice(4)}@gmail.com`,
      `${local}@googlemail.com`,
      `${local}@gmail.com`,
      `${local.slice(0, 1)}.${local.slice(1)}+3@googlemail.com`,
    ];
    const sent = [];
    for (const spelling of spellings) sent.push((await sendEmail(spelling)).result);
    expect(sent.map(result => result.outcome === 'stored' && result.withCode)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    const limits = await owner.query<{ sent_in_hour: number }>(
      `SELECT sent_in_hour FROM uts.email_code_limits WHERE email_hash = $1`,
      [keyed('kilo-uts-email', `${local}@gmail.com`)]
    );
    expect(limits.rows).toEqual([{ sent_in_hour: 5 }]);
  });

  it('reuses the already enrolled email method after code or link redemption', async () => {
    const email = address();
    const accountId = await accountWithEmailMethod(email);
    expect((await sendEmail(email)).result).toMatchObject({ outcome: 'stored', withCode: true });
    const { result, sessionToken } = await enter(email, '123456');
    if (result.outcome !== 'signed_in') throw new Error(result.outcome);
    expect(result).toMatchObject({
      returnTo: '/signin/done',
      signedIn: { accountId, accountCreated: false },
    });
    expect((await sessionRow(sessionToken)).amr).toEqual(['email_code']);
    // The same code does not work twice, and its link died with it.
    expect((await enter(email, '123456')).result).toMatchObject({ outcome: 'invalid_code' });

    const again = await sendEmail(email, '654321');
    const second = await follow(again.link);
    expect(second).toMatchObject({
      outcome: 'signed_in',
      signedIn: { accountId: result.signedIn.accountId, accountCreated: false },
    });
    expect(await follow(again.link)).toEqual({ outcome: 'invalid_link' });
    const methods = await owner.query(
      'SELECT provider, provider_subject FROM uts.sign_in_methods WHERE account_id = $1',
      [result.signedIn.accountId]
    );
    expect(methods.rows).toEqual([{ provider: 'email', provider_subject: email }]);
  });

  it('locks the code after 5 wrong entries, audits each entry, and keeps the link', async () => {
    const email = address();
    const accountId = await accountWithEmailMethod(email);
    const { link } = await sendEmail(email);
    const outcomes = [];
    for (let entry = 0; entry < 5; entry += 1) outcomes.push((await enter(email, '000000')).result);
    expect(outcomes).toEqual([
      { outcome: 'invalid_code', entriesLeft: 4, returnTo: '/signin/done', bound: true },
      { outcome: 'invalid_code', entriesLeft: 3, returnTo: '/signin/done', bound: true },
      { outcome: 'invalid_code', entriesLeft: 2, returnTo: '/signin/done', bound: true },
      { outcome: 'invalid_code', entriesLeft: 1, returnTo: '/signin/done', bound: true },
      { outcome: 'code_locked', returnTo: '/signin/done', bound: true },
    ]);
    // The right code no longer works.
    expect((await enter(email, '123456')).result).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 0,
      returnTo: null,
      bound: false,
    });
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.event.data.outcomeDetail)).toEqual([
      'wrong_code',
      'wrong_code',
      'wrong_code',
      'wrong_code',
      'code_locked',
    ]);
    const stored = await owner.query(
      'SELECT status, attempts FROM uts.email_codes WHERE email = $1',
      [email]
    );
    expect(stored.rows).toEqual([{ status: 'exhausted', attempts: 5 }]);
    // Wrong entries by someone else do not lock the owner out: the email's link still signs in,
    // once.
    expect(await follow(link)).toMatchObject({ outcome: 'signed_in', signedIn: { accountId } });
    expect(await follow(link)).toEqual({ outcome: 'invalid_link' });
  });

  it('B3-C10: a link-only newest row never swallows wrong-guess accounting for an older live code', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    await sendEmail(email, '123456');
    await sendEmail(email, '654321');
    // The newest row becomes link-only (as a stopped-period start stores it).
    await owner.query(
      `UPDATE uts.email_codes SET code_hash = NULL
       WHERE id = (SELECT id FROM uts.email_codes WHERE email = $1 ORDER BY created_at DESC LIMIT 1)`,
      [email]
    );
    expect((await enter(email, '000000')).result).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 4,
      returnTo: '/signin/done',
      bound: true,
    });
    expect(
      (
        await owner.query<{ attempts: number }>(
          `SELECT attempts FROM uts.email_codes WHERE email = $1 AND code_hash IS NOT NULL`,
          [email]
        )
      ).rows
    ).toEqual([{ attempts: 1 }]);
  });

  it('B3-C9: an entry against a stopped mailbox still charges its network', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    await sendEmail(email);
    await owner.query(
      `UPDATE uts.email_code_limits SET status = 'stopped', stopped_until = now() + interval '1 day'
       WHERE email_hash = $1`,
      [limitKey(email)]
    );
    expect(
      (await enter(email, '123456', { ...network, clientIp: '198.51.100.77' })).result
    ).toEqual({
      outcome: 'codes_stopped',
      bound: false,
    });
    expect(
      (
        await owner.query<{ failures: number }>(
          `SELECT failures FROM uts.network_email_code_failures
           WHERE client_network = '198.51.100.0/24'`
        )
      ).rows
    ).toEqual([{ failures: 1 }]);
  });

  it('refuses an expired code and an expired link', async () => {
    const email = address();
    const { link } = await sendEmail(email);
    await owner.query(
      `UPDATE uts.email_codes SET created_at = now() - interval '11 minutes',
         expires_at = now() - interval '1 minute' WHERE email = $1`,
      [email]
    );
    expect((await enter(email, '123456')).result).toMatchObject({ outcome: 'invalid_code' });
    expect(await follow(link)).toEqual({ outcome: 'invalid_link' });
  });

  it('stops codes after 5 an hour, sends the link alone, and notifies the account', async () => {
    const email = address();
    const accountId = await accountWithEmailMethod(email);
    const sent = [];
    for (let request = 0; request < 7; request += 1) sent.push((await sendEmail(email)).result);
    expect(sent.map(result => result.outcome === 'stored' && result.withCode)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
    const notices = await owner.query('SELECT kind FROM uts.notices WHERE account_id = $1', [
      accountId,
    ]);
    expect(notices.rows).toEqual([{ kind: 'sign_in_code_stopped' }]);
    // The link of a link-only email still signs in.
    const linkOnly = await sendEmail(email);
    expect(await follow(linkOnly.link)).toMatchObject({ outcome: 'signed_in' });
  });

  it('sends at most 5 link-only emails an hour while codes are stopped, and never caps the code emails (migration 0020)', async () => {
    const email = address();
    const sent = [];
    for (let request = 0; request < 11; request += 1) sent.push((await sendEmail(email)).result);
    expect(
      sent.map(result => {
        if (result.outcome !== 'stored') return result.outcome;
        return result.withCode ? 'code' : 'link';
      })
    ).toEqual([...Array(5).fill('code'), ...Array(5).fill('link'), 'send_limited']);
    const rows = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.email_codes WHERE email_hash = $1',
      [keyed('kilo-uts-email', email)]
    );
    expect(rows.rows).toEqual([{ count: 10 }]);
    // Once the hour and the stop are over, emails carry codes again.
    await owner.query(
      `UPDATE uts.email_code_limits SET hour_started_at = now() - interval '61 minutes',
         day_started_at = now() - interval '61 minutes', stopped_until = now() - interval '1 minute'
       WHERE email_hash = $1`,
      [keyed('kilo-uts-email', email)]
    );
    expect((await sendEmail(email)).result).toMatchObject({ outcome: 'stored', withCode: true });
  });

  it('starts at most 30 emails an hour from one network, whatever addresses it names', async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 30; round += 1) {
      outcomes.push((await sendEmailFrom('192.0.2.10', address())).result.outcome);
    }
    expect(outcomes.every(outcome => outcome === 'stored')).toBe(true);
    expect((await owner.query('SELECT starts FROM uts.network_email_sign_in_starts')).rows).toEqual(
      [{ starts: 30 }]
    );
    // The 31st start of the /24, from another address of it, stores and sends nothing.
    const refusedAddress = address();
    const refused = await sendEmailFrom('192.0.2.200', refusedAddress);
    expect(refused.result).toMatchObject({ outcome: 'rate_limited' });
    if (refused.result.outcome === 'rate_limited') {
      expect(refused.result.retryAfterSeconds).toBeGreaterThan(0);
      expect(refused.result.retryAfterSeconds).toBeLessThanOrEqual(3600);
    }
    expect(
      (await owner.query('SELECT 1 FROM uts.email_codes WHERE email = $1', [refusedAddress]))
        .rowCount
    ).toBe(0);
    // The app login cannot reset the window; only the hour ending does.
    await expect(
      app.query('UPDATE uts.network_email_sign_in_starts SET starts = 1')
    ).rejects.toMatchObject({ code: '23514', constraint: 'sign_in_start_window' });
    const elsewhere = await sendEmailFrom('198.51.100.10', address());
    expect(elsewhere.result).toMatchObject({ outcome: 'stored' });
    await owner.query(
      `UPDATE uts.network_email_sign_in_starts SET window_started_at = now() - interval '61 minutes'
       WHERE client_network = '192.0.2.0/24'`
    );
    expect((await sendEmailFrom('192.0.2.10', address())).result).toMatchObject({
      outcome: 'stored',
    });
    expect(
      (
        await owner.query(
          `SELECT starts FROM uts.network_email_sign_in_starts WHERE client_network = '192.0.2.0/24'`
        )
      ).rows
    ).toEqual([{ starts: 1 }]);
  });

  it('limits each network to a small share of the project-wide decodes without spending a send', async () => {
    const signIn = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso);
    // The fixed day window allows 3 decode-spending attempts per network, inside its 6 an hour.
    for (let round = 0; round < 3; round += 1) {
      expect(await signIn.countEmailStartAttestationAttempt('203.0.113.9')).toEqual({
        allowed: true,
      });
    }
    const capped = await signIn.countEmailStartAttestationAttempt('203.0.113.200');
    expect(capped.allowed).toBe(false);
    if (!capped.allowed) {
      expect(capped.retryAfterSeconds).toBeGreaterThan(3600);
      expect(capped.retryAfterSeconds).toBeLessThanOrEqual(86400);
    }
    // The send window is untouched: a browser email from the same /24 still stores and mails.
    expect((await sendEmailFrom('203.0.113.9', address())).result).toMatchObject({
      outcome: 'stored',
    });
    expect(
      (await owner.query('SELECT attempts FROM uts.network_email_start_attestations')).rows
    ).toEqual([{ attempts: 3 }]);
    await expect(
      app.query('UPDATE uts.network_email_start_attestations SET attempts = 1')
    ).rejects.toMatchObject({ code: '23514', constraint: 'sign_in_start_window' });
    expect(await signIn.countEmailStartAttestationAttempt('198.51.100.10')).toEqual({
      allowed: true,
    });
  });

  it('B3-30: also caps a network at 3 device proofs per fixed 24-hour day window, counting both windows or neither', async () => {
    const signIn = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso);
    const row = async () =>
      (
        await owner.query<{ attempts: number; day_attempts: number; day_live: boolean }>(
          `SELECT attempts, day_attempts, day_started_at > now() - interval '1 minute' AS day_live
           FROM uts.network_email_start_attestations WHERE client_network = '203.0.113.0/24'`
        )
      ).rows;
    expect(await signIn.countEmailStartAttestationAttempt('203.0.113.9')).toEqual({
      allowed: true,
    });
    expect(await row()).toEqual([{ attempts: 1, day_attempts: 1, day_live: true }]);
    // The hour has room, the day has none: nothing counts, and the day's end is the wait.
    await owner.query(
      `UPDATE uts.network_email_start_attestations
         SET window_started_at = now() - interval '61 minutes',
           day_started_at = now() - interval '23 hours', day_attempts = 3
       WHERE client_network = '203.0.113.0/24'`
    );
    const daily = await signIn.countEmailStartAttestationAttempt('203.0.113.9');
    expect(daily.allowed).toBe(false);
    if (!daily.allowed) {
      expect(daily.retryAfterSeconds).toBeGreaterThan(3500);
      expect(daily.retryAfterSeconds).toBeLessThanOrEqual(3600);
    }
    expect(await row()).toEqual([{ attempts: 1, day_attempts: 3, day_live: false }]);
    // Both windows are full: the longer one decides the wait.
    await owner.query(
      `UPDATE uts.network_email_start_attestations
         SET window_started_at = now() - interval '10 minutes', attempts = 6,
           day_started_at = now() - interval '1 hour'
       WHERE client_network = '203.0.113.0/24'`
    );
    const both = await signIn.countEmailStartAttestationAttempt('203.0.113.9');
    expect(both.allowed).toBe(false);
    if (!both.allowed) expect(both.retryAfterSeconds).toBeGreaterThan(22 * 3600);
    await expect(
      app.query(
        `UPDATE uts.network_email_start_attestations SET day_attempts = 0
         WHERE client_network = '203.0.113.0/24'`
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'sign_in_start_window' });
    // Once 24 hours passed, the day starts again at one with the hour.
    await owner.query(
      `UPDATE uts.network_email_start_attestations
         SET window_started_at = now() - interval '61 minutes',
           day_started_at = now() - interval '24 hours 1 minute'
       WHERE client_network = '203.0.113.0/24'`
    );
    expect(await signIn.countEmailStartAttestationAttempt('203.0.113.9')).toEqual({
      allowed: true,
    });
    expect(await row()).toEqual([{ attempts: 1, day_attempts: 1, day_live: true }]);
  });

  it('B3-C4: one charged attempt (a single refused verdict) leaves the rest of the network day usable', async () => {
    const signIn = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso);
    // The one attempt a refused Play Integrity verdict spends: day_attempts rises by one only.
    expect(await signIn.countEmailStartAttestationAttempt('198.51.100.20')).toEqual({
      allowed: true,
    });
    expect(
      (
        await owner.query<{ day_attempts: number }>(
          `SELECT day_attempts FROM uts.network_email_start_attestations
           WHERE client_network = '198.51.100.0/24'`
        )
      ).rows
    ).toEqual([{ day_attempts: 1 }]);
    // The remaining daily attempts on the same /24 still go through; only the fourth is capped.
    expect(await signIn.countEmailStartAttestationAttempt('198.51.100.21')).toEqual({
      allowed: true,
    });
    expect(await signIn.countEmailStartAttestationAttempt('198.51.100.22')).toEqual({
      allowed: true,
    });
    const capped = await signIn.countEmailStartAttestationAttempt('198.51.100.23');
    expect(capped.allowed).toBe(false);
  });

  it('B3-30: starts the day of a row written before the daily window', async () => {
    const signIn = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso);
    await owner.query(
      `INSERT INTO uts.network_email_start_attestations (client_network, attempts, window_started_at)
       VALUES ('198.51.100.0/24', 2, now() - interval '10 minutes')`
    );
    expect(await signIn.countEmailStartAttestationAttempt('198.51.100.7')).toEqual({
      allowed: true,
    });
    expect(
      (
        await owner.query(
          `SELECT attempts, day_attempts, day_started_at > now() - interval '1 minute' AS day_live
           FROM uts.network_email_start_attestations WHERE client_network = '198.51.100.0/24'`
        )
      ).rows
    ).toEqual([{ attempts: 3, day_attempts: 1, day_live: true }]);
  });

  it('B3-30: caps the project-wide daily Play Integrity budget on the Pacific day and keeps its count one-way', async () => {
    const countDecode = () => new IdentityStore(app).drizzle(tx => countEmailStartPlayDecode(tx));
    await withPacificDayTransaction(app, async day => {
      await owner.query(
        `INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
         VALUES ($1::date, 4999)`,
        [day]
      );
      expect(await countDecode()).toBe(true);
      expect(await countDecode()).toBe(false);
      expect(
        (await app.query('SELECT decodes FROM uts.email_start_play_decode_budget')).rows
      ).toEqual([{ decodes: 5000 }]);
    });
    await expect(
      app.query('UPDATE uts.email_start_play_decode_budget SET decodes = 1')
    ).rejects.toMatchObject({ code: '23514', constraint: 'email_start_play_budget' });
    // A new Pacific day begins its own row at one.
    await withPacificDayTransaction(app, async day => {
      await owner.query(`UPDATE uts.email_start_play_decode_budget SET budget_day = $1::date - 8`, [
        day,
      ]);
      expect(await countDecode()).toBe(true);
      expect(
        (
          await app.query(
            `SELECT decodes FROM uts.email_start_play_decode_budget WHERE budget_day = $1::date`,
            [day]
          )
        ).rows
      ).toEqual([{ decodes: 1 }]);
    });
  });

  it('answers a capped network before it touches the address, so no limit row or code stop is written', async () => {
    const cappedEmail = address();
    const accountId = await accountWithEmail(cappedEmail);
    // The address's own hour is spent: a start that ran past the cap would stop its codes and
    // write the notice. The network's cap must answer first and leave every one of these as is.
    await owner.query(
      `INSERT INTO uts.email_code_limits (purpose, email_hash, hour_started_at, day_started_at, sent_in_hour)
       VALUES ('sign_in', $1, now(), now(), 5)`,
      [keyed('kilo-uts-email', cappedEmail)]
    );
    for (let round = 0; round < 30; round += 1) {
      expect((await sendEmailFrom('192.0.2.10', address())).result.outcome).toBe('stored');
    }
    expect((await sendEmailFrom('192.0.2.200', cappedEmail)).result).toMatchObject({
      outcome: 'rate_limited',
    });
    const limits = await owner.query<{
      sent_in_hour: number;
      status: string;
      stopped: boolean;
    }>(
      `SELECT sent_in_hour, status, stopped_until IS NOT NULL AS stopped
       FROM uts.email_code_limits WHERE purpose = 'sign_in' AND email_hash = $1`,
      [keyed('kilo-uts-email', cappedEmail)]
    );
    expect(limits.rows).toEqual([{ sent_in_hour: 5, status: 'open', stopped: false }]);
    const notices = await owner.query('SELECT 1 FROM uts.notices WHERE account_id = $1', [
      accountId,
    ]);
    expect(notices.rowCount).toBe(0);
    const codes = await owner.query('SELECT 1 FROM uts.email_codes WHERE email = $1', [
      cappedEmail,
    ]);
    expect(codes.rowCount).toBe(0);
  });

  it('stops codes after 20 wrong entries in a day, answering the stop on the entry that activates it', async () => {
    const email = address();
    const outcomes: string[] = [];
    for (let round = 0; round < 4; round += 1) {
      await sendEmail(email);
      for (let entry = 0; entry < 5; entry += 1) {
        outcomes.push((await enter(email, '000000')).result.outcome);
      }
    }
    // Each code takes five wrong entries, so its fifth locks it; the 20th failure of the day
    // activates the mailbox stop, and that entry answers the stop itself.
    expect(outcomes).toEqual([
      'invalid_code',
      'invalid_code',
      'invalid_code',
      'invalid_code',
      'code_locked',
      'invalid_code',
      'invalid_code',
      'invalid_code',
      'invalid_code',
      'code_locked',
      'invalid_code',
      'invalid_code',
      'invalid_code',
      'invalid_code',
      'code_locked',
      'invalid_code',
      'invalid_code',
      'invalid_code',
      'invalid_code',
      'codes_stopped',
    ]);
    const limits = await owner.query(
      `SELECT failures_in_day, status FROM uts.email_code_limits WHERE email_hash = $1`,
      [keyed('kilo-uts-email', email)]
    );
    expect(limits.rows).toEqual([{ failures_in_day: 20, status: 'stopped' }]);
    expect((await sendEmail(email)).result).toMatchObject({ outcome: 'stored', withCode: false });
    // A stop refuses every code until the day window ends, even a right one.
    expect((await enter(email, '123456')).result).toEqual({
      outcome: 'codes_stopped',
      bound: false,
    });
    const stop = await owner.query<{ stopped_for_hours: number }>(
      `SELECT round(extract(epoch FROM stopped_until - day_started_at) / 3600)::int AS stopped_for_hours
       FROM uts.email_code_limits WHERE email_hash = $1`,
      [keyed('kilo-uts-email', email)]
    );
    expect(stop.rows).toEqual([{ stopped_for_hours: 24 }]);
  });

  it('refuses a blocked account by code and by link', async () => {
    const email = address();
    await seedMethod(await accountWithEmail(email, 'blocked'), 'email', email, email);
    await sendEmail(email);
    expect((await enter(email, '123456')).result).toMatchObject({ outcome: 'account_blocked' });
    const { link } = await sendEmail(email);
    expect(await follow(link)).toMatchObject({ outcome: 'account_blocked' });
  });

  it('refuses every code entry of a network past 30 wrong codes an hour, and keeps links working', async () => {
    // Six addresses, five wrong codes each: the network's 30, though no address hit its own stop.
    for (let round = 0; round < 6; round += 1) {
      const email = address();
      await sendEmail(email);
      for (let entry = 0; entry < 5; entry += 1) await enter(email, '000000');
    }
    const counted = await owner.query(
      'SELECT client_network::text AS network, failures FROM uts.network_email_code_failures'
    );
    expect(counted.rows).toEqual([{ network: '192.0.2.0/24', failures: 30 }]);

    const email = address();
    const accountId = await accountWithEmailMethod(email);
    const { link } = await sendEmail(email);
    // Another address of the /24: refused before any code is read, even the right one.
    const nearby = { ...network, clientIp: '192.0.2.200' };
    expect((await enter(email, '123456', nearby)).result).toEqual({ outcome: 'network_limited' });
    const stored = await owner.query(
      'SELECT status, attempts FROM uts.email_codes WHERE email = $1',
      [email]
    );
    expect(stored.rows).toEqual([{ status: 'pending', attempts: 0 }]);
    // A rate-limited refusal writes no audit row (decision Q56), and counts nothing more.
    expect(await auditRows(accountId)).toEqual([]);
    expect(
      (await owner.query('SELECT failures FROM uts.network_email_code_failures')).rows
    ).toEqual([{ failures: 30 }]);
    // Another network still enters codes, and the owner's link still signs in.
    const elsewhere = { ...network, clientIp: '2001:db8:7:1::5' };
    expect((await enter(email, '000000', elsewhere)).result).toMatchObject({
      outcome: 'invalid_code',
      entriesLeft: 4,
      bound: true,
    });
    expect(await follow(link)).toMatchObject({ outcome: 'signed_in', signedIn: { accountId } });

    // Once the hour has passed, the network enters codes again and its count starts over.
    await owner.query(
      `UPDATE uts.network_email_code_failures SET window_started_at = now() - interval '61 minutes'
       WHERE client_network = '192.0.2.0/24'`
    );
    const later = address();
    await sendEmail(later);
    expect((await enter(later, '000000')).result).toMatchObject({ outcome: 'invalid_code' });
    const restarted = await owner.query(
      `SELECT failures FROM uts.network_email_code_failures WHERE client_network = '192.0.2.0/24'`
    );
    expect(restarted.rows).toEqual([{ failures: 1 }]);
  });

  it('refuses a wrong code that would pass 30 while another entry of the network holds the count', async () => {
    await owner.query(
      `INSERT INTO uts.network_email_code_failures (client_network, failures, window_started_at)
       VALUES ('192.0.2.0/24', 29, now())`
    );
    const first = address();
    const second = address();
    await sendEmail(first);
    await sendEmail(second);
    // One entry counts the 30th wrong code in a transaction that stays open, so it holds the row.
    const holding = await db.connect('uts_app_b');
    try {
      const holdingStore = identityStoreProviderSignIn(
        new IdentityStore(holding),
        authorityFixture.sso
      );
      await holding.query('BEGIN');
      const held = await holdingStore.verifyEmailCode({
        environment,
        emailHash: keyed('kilo-uts-email', first),
        sendLimitHash: limitKey(first),
        codeHash: keyed('kilo-uts-email-code', `${first}:000000`),
        sessionTokenHash: sha256(token()),
        network,
        binderHashes: [],
        unboundReturnTo: UNBOUND_RETURN,
      });
      expect(held).toMatchObject({ outcome: 'invalid_code' });
      // The other entry passed the probe (it saw 29) and waits on the row in the upsert.
      const waiting = enter(second, '000000');
      await sleep(300);
      await holding.query('COMMIT');
      expect((await waiting).result).toEqual({ outcome: 'network_limited' });
      const counted = await owner.query(
        `SELECT failures FROM uts.network_email_code_failures WHERE client_network = '192.0.2.0/24'`
      );
      expect(counted.rows).toEqual([{ failures: 30 }]);
      const untouched = await owner.query('SELECT attempts FROM uts.email_codes WHERE email = $1', [
        second,
      ]);
      expect(untouched.rows).toEqual([{ attempts: 0 }]);
    } finally {
      await holding.query('ROLLBACK').catch(() => undefined);
      await holding.end();
    }
  });

  it('counts a wrong code without a client address against the shared unknown network bucket', async () => {
    const email = address();
    await sendEmail(email);
    const unknown = { ...network, clientIp: null };
    expect((await enter(email, '000000', unknown)).result).toMatchObject({
      outcome: 'invalid_code',
    });
    const counted = await owner.query<{ client_network: string; failures: number }>(
      'SELECT client_network::text, failures FROM uts.network_email_code_failures'
    );
    expect(counted.rows).toEqual([{ client_network: '0.0.0.0/32', failures: 1 }]);
  });
});

describe('privileges and maintenance', () => {
  it('does not let the app login change identity keys, reset limits or delete codes', async () => {
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.sign_in_methods SET provider_subject = provider_subject WHERE false')
      )
    ).toBe('42501');
    const email = `retained-${randomUUID()}@example.test`;
    const hash = sha256(email);
    await store.startEmail({
      environment,
      email,
      emailHash: hash,
      sendLimitHash: hash,
      codeHash: sha256(token()),
      linkHash: sha256(token()),
      binderHash: sha256(token()),
      returnTo: '/',
      clientIp: network.clientIp,
      turnstilePassed: false,
    });
    expect(
      await sqlStateOf(() => app.query('DELETE FROM uts.email_codes WHERE email_hash = $1', [hash]))
    ).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.email_code_limits SET purpose = purpose WHERE false')
      )
    ).toBe('42501');
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.sign_in_flows SET binder_hash = binder_hash WHERE false')
      )
    ).toBe('42501');
  });

  it('refuses a return path to another origin in the stored flow', async () => {
    const state = token();
    expect(
      await sqlStateOf(() =>
        owner.query(
          `INSERT INTO uts.sign_in_flows (state_hash, provider, binder_hash, intent, return_to, expires_at)
           VALUES ($1, 'google', $2, 'sign_in', '//evil.example.com/', now() + interval '1 minute')`,
          [sha256(state), sha256(token())]
        )
      )
    ).toBe('23514');
  });

  it('deletes flows and sign-in emails an hour after they expired', async () => {
    const { flow } = await startFlow('google');
    await owner.query(
      `UPDATE uts.sign_in_flows SET created_at = now() - interval '2 hours',
         expires_at = now() - interval '110 minutes' WHERE state_hash = $1`,
      [sha256(flow.state)]
    );
    const rows = await maintainProviderSignInRows(new IdentityStore(app));
    const deleted = Object.fromEntries(rows.map(row => [row.kind, row.deleted]));
    expect(deleted.sign_in_flows).toBeGreaterThanOrEqual(1);
    const left = await owner.query('SELECT 1 FROM uts.sign_in_flows WHERE state_hash = $1', [
      sha256(flow.state),
    ]);
    expect(left.rowCount).toBe(0);
  });

  it('deletes only expired Web sign-up JA4 rows', async () => {
    const expired = randomBytes(32);
    const live = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.sign_in_signup_ja4 (tx_hash, ja4, created_at, expires_at)
       VALUES ($1, 'expired', now() - interval '11 minutes', now() - interval '1 minute'),
              ($2, 'live', now(), now() + interval '10 minutes')`,
      [expired, live]
    );
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.sign_in_signup_ja4 WHERE tx_hash = $1', [live])
      )
    ).toBe('23514');

    const rows = await maintainProviderSignInRows(new IdentityStore(app));
    expect(rows.find(row => row.kind === 'sign_in_signup_ja4')?.deleted).toBe(1);
    const left = await owner.query(
      'SELECT ja4 FROM uts.sign_in_signup_ja4 WHERE tx_hash IN ($1, $2)',
      [expired, live]
    );
    expect(left.rows).toEqual([{ ja4: 'live' }]);
  });

  it('skips a mailbox limit renewed between its batch read and its delete, and deletes the rest (B3-20)', async () => {
    const [renewed, stale] = [randomBytes(32), randomBytes(32)];
    await owner.query(
      `INSERT INTO uts.email_code_limits (purpose, email_hash, hour_started_at, day_started_at)
       VALUES ('sign_in', $1, now() - interval '2 hours', now() - interval '2 days'),
              ('sign_in', $2, now() - interval '2 hours', now() - interval '2 days')`,
      [renewed, stale]
    );
    let blocker: pg.Client | undefined;
    let maintenance: pg.Client | undefined;
    try {
      blocker = await db.connectAsOwner();
      maintenance = await db.connect('uts_app_b');
      await blocker.query('BEGIN');
      // A start renews the row and still holds it when the batch reaches it.
      await blocker.query(
        `UPDATE uts.email_code_limits SET hour_started_at = now(), day_started_at = now()
         WHERE purpose = 'sign_in' AND email_hash = $1`,
        [renewed]
      );
      await expect(
        maintainProviderSignInRows(new IdentityStore(maintenance))
      ).resolves.toBeDefined();
      await blocker.query('COMMIT');
    } finally {
      await Promise.allSettled([
        ...(blocker ? [blocker.end()] : []),
        ...(maintenance ? [maintenance.end()] : []),
      ]);
    }
    const left = await owner.query<{ email_hash: Buffer }>(
      `SELECT email_hash FROM uts.email_code_limits WHERE email_hash IN ($1, $2)`,
      [renewed, stale]
    );
    expect(left.rows).toEqual([{ email_hash: renewed }]);
  });

  it('deletes network counts of wrong email codes whose hour has passed', async () => {
    await owner.query(
      `INSERT INTO uts.network_email_code_failures (client_network, failures, window_started_at)
       VALUES ('198.51.100.0/24', 3, now() - interval '2 hours'),
              ('203.0.113.0/24', 3, now() - interval '10 minutes')`
    );
    await owner.query(
      `INSERT INTO uts.network_email_sign_in_starts (client_network, starts, window_started_at)
       VALUES ('198.51.100.0/24', 3, now() - interval '2 hours'),
              ('203.0.113.0/24', 3, now() - interval '10 minutes')`
    );
    await owner.query(
      `INSERT INTO uts.network_email_start_attestations (client_network, attempts, window_started_at)
       VALUES ('198.51.100.0/24', 3, now() - interval '2 hours'),
              ('203.0.113.0/24', 3, now() - interval '10 minutes')`
    );
    const seeded = await owner.query<{ today: string }>(
      `WITH days AS (SELECT (now() AT TIME ZONE 'utc')::date AS today),
            inserted AS (
              INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
              SELECT days.today - 8, 5 FROM days
              UNION ALL
              SELECT days.today, 5 FROM days
            )
       SELECT days.today::text AS today FROM days`
    );
    const today = seeded.rows[0]?.today;
    if (today === undefined) throw new Error('expected the seeded budget day');
    const rows = await maintainProviderSignInRows(new IdentityStore(app));
    expect(rows.map(row => row.kind)).toEqual([
      'sign_in_flows',
      'sign_in_emails',
      'email_code_limits',
      'network_email_code_failures',
      'network_email_sign_in_starts',
      'network_email_start_attestations',
      'email_start_play_decode_budget',
      'play_decode_budget',
      'sign_in_pending_signups',
      'sign_in_signup_ja4',
    ]);
    const left = await owner.query(
      `SELECT client_network::text AS network FROM uts.network_email_code_failures
       WHERE client_network IN ('198.51.100.0/24', '203.0.113.0/24')`
    );
    expect(left.rows).toEqual([{ network: '203.0.113.0/24' }]);
    const starts = await owner.query(
      `SELECT client_network::text AS network FROM uts.network_email_sign_in_starts
       WHERE client_network IN ('198.51.100.0/24', '203.0.113.0/24')`
    );
    expect(starts.rows).toEqual([{ network: '203.0.113.0/24' }]);
    const attestations = await owner.query(
      `SELECT client_network::text AS network FROM uts.network_email_start_attestations
       WHERE client_network IN ('198.51.100.0/24', '203.0.113.0/24')`
    );
    expect(attestations.rows).toEqual([{ network: '203.0.113.0/24' }]);
    const budget = await owner.query(
      `SELECT budget_day::text AS day FROM uts.email_start_play_decode_budget`
    );
    expect(budget.rows).toEqual([{ day: today }]);
  });

  it('B3-29 and B3-30: keeps a device-proof row while its day is live and a Play decode day for a week', async () => {
    const accountId = await insertAccount(owner);
    const pacificDay = async (): Promise<string> => {
      const result = await owner.query<{ day: string }>(
        `SELECT (now() AT TIME ZONE 'America/Los_Angeles')::date::text AS day`
      );
      const day = result.rows[0]?.day;
      if (day === undefined) throw new Error('expected the Pacific day');
      return day;
    };
    const before = await pacificDay();
    await owner.query(
      `INSERT INTO uts.network_email_start_attestations
         (client_network, attempts, window_started_at, day_started_at, day_attempts)
       VALUES ('192.0.2.0/24', 3, now() - interval '2 hours', now() - interval '2 hours', 3),
              ('198.51.100.0/24', 3, now() - interval '2 hours', now() - interval '25 hours', 9)`
    );
    await owner.query(
      `INSERT INTO uts.play_decode_budget (scope, key, day, decodes)
       VALUES ('account', $1, $2::date - 8, 4),
              ('account', $1, $2::date - 7, 4),
              ('account', $1, $2::date, 4)`,
      [accountId, before]
    );
    const rows = await maintainProviderSignInRows(new IdentityStore(app));
    const deleted = rows.find(row => row.kind === 'play_decode_budget')?.deleted;
    const after = await pacificDay();
    const attestations = await owner.query(
      `SELECT client_network::text AS network FROM uts.network_email_start_attestations
       WHERE client_network IN ('192.0.2.0/24', '198.51.100.0/24')`
    );
    expect(attestations.rows).toEqual([{ network: '192.0.2.0/24' }]);
    const days = await owner.query<{ age: number; decodes: number }>(
      `SELECT $2::date - day AS age, decodes
       FROM uts.play_decode_budget WHERE scope = 'account' AND key = $1 ORDER BY day`,
      [accountId, before]
    );
    const outcome = { deleted, rows: days.rows };
    const samePacificDay = {
      deleted: 1,
      rows: [
        { age: 7, decodes: 4 },
        { age: 0, decodes: 4 },
      ],
    };
    if (after === before) {
      expect(outcome).toEqual(samePacificDay);
    } else {
      expect([samePacificDay, { deleted: 2, rows: [{ age: 0, decodes: 4 }] }]).toContainEqual(
        outcome
      );
    }
  });
});

describe('provider code exchange attempts (B3-31)', () => {
  const attempt = (flow: Flow, binder = flow.binder, provider = flow.provider) =>
    store.reserveExchangeAttempt(sha256(flow.state), sha256(binder), provider);
  const counted = async (flow: Flow) =>
    (
      await owner.query<{ exchange_attempts: number }>(
        'SELECT exchange_attempts FROM uts.sign_in_flows WHERE state_hash = $1',
        [sha256(flow.state)]
      )
    ).rows;

  it('B3-31: counts two exchanges of a live flow, refuses the third, and never counts a read', async () => {
    const { flow } = await startFlow('google');
    expect(await store.readFlow(sha256(flow.state), sha256(flow.binder), 'google')).not.toBeNull();
    expect(await counted(flow)).toEqual([{ exchange_attempts: 0 }]);
    expect(await attempt(flow)).toBe(true);
    expect(await attempt(flow)).toBe(true);
    expect(await attempt(flow)).toBe(false);
    expect(await counted(flow)).toEqual([{ exchange_attempts: 2 }]);
    // The flow stays issued and readable for the completion of a counted exchange.
    expect(await store.readFlow(sha256(flow.state), sha256(flow.binder), 'google')).not.toBeNull();
  });

  it('B3-31: counts nothing for another binder or provider, or for a spent or expired flow', async () => {
    const { flow } = await startFlow('google');
    expect(await attempt(flow, token())).toBe(false);
    expect(await attempt(flow, flow.binder, 'linkedin')).toBe(false);
    expect(await counted(flow)).toEqual([{ exchange_attempts: 0 }]);
    await store.consumeFlow(sha256(flow.state), sha256(flow.binder), 'google');
    expect(await attempt(flow)).toBe(false);
    const { flow: expired } = await startFlow('google');
    await owner.query(
      `UPDATE uts.sign_in_flows SET created_at = now() - interval '2 hours',
         expires_at = now() - interval '110 minutes' WHERE state_hash = $1`,
      [sha256(expired.state)]
    );
    expect(await attempt(expired)).toBe(false);
    expect(await counted(expired)).toEqual([{ exchange_attempts: 0 }]);
  });

  it('B3-31: lets the app login raise the count only by one, up to two', async () => {
    const { flow } = await startFlow('google');
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.sign_in_flows SET exchange_attempts = 2 WHERE state_hash = $1', [
          sha256(flow.state),
        ])
      )
    ).toBe('23514');
  });
});

describe('linking with a tier A pass the session opened (migration 0020)', () => {
  it('adds the method with a pass the session opened and consumes it', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const [email, code] = [randomBytes(32), randomBytes(32)];
    await owner.query(
      `INSERT INTO uts.email_codes (purpose, email_hash, account_id, code_hash, expires_at, address)
       VALUES ('tier_a', $1, $2, $3, now() + interval '10 minutes', 'current')`,
      [email, accountId, code]
    );
    const opened = await new IdentityStore(app).transaction(tx =>
      openBrowserTierAGatePass(tx, {
        environment,
        sessionTokenHash: sha256(session.token),
        action: 'method_add',
        emailHash: email,
        codeHash: code,
        newEmailHash: null,
        newCodeHash: null,
      })
    );
    if (opened.outcome !== 'opened') throw new Error(`expected a pass, got ${opened.outcome}`);
    const gatePassId = opened.gatePassId;
    const { flow, result } = await startFlow('gitlab', {
      intent: { kind: 'link', sessionTokenHash: sha256(session.token), gatePassId },
      returnTo: '/signin/done',
    });
    expect(result.outcome).toBe('started');
    const linked = await complete(flow, { email: address(), emailProven: false });
    expect(linked.result).toEqual({ outcome: 'linked', returnTo: '/signin/done' });
    const methods = await owner.query(
      `SELECT method.provider, pass.status FROM uts.sign_in_methods AS method
       JOIN uts.gate_passes AS pass ON pass.id = method.gate_pass_id
       WHERE method.account_id = $1`,
      [accountId]
    );
    expect(methods.rows).toEqual([{ provider: 'gitlab', status: 'consumed' }]);
  });
});
