import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { maintainRows } from '../../src/audit/outbox';
import { IdentityStore } from '../../src/db/client';
import { openBrowserTierAGatePass } from '../../src/signin/gates-store';
import { maintainProviderSignInRows } from '../../src/signin/providers/maintenance';
import { countEmailStartPlayDecode } from '../../src/signin/rate-store';
import {
  type FlowIntent,
  type FlowProvider,
  type ProviderIdentity,
  type ProviderSignInStore,
  type StartFlowResult,
  identityStoreProviderSignIn,
} from '../../src/signin/providers/store';
import { identityStoreSignIn, type NetworkContext } from '../../src/signin/store';
import { memoizeSsoAuthority, resetSsoAuthorityCache } from '../../src/sso-authority/cache';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import { TestDatabase, insertAccount, insertGatePass, sqlStateOf } from './harness';
import { mirrorOrgsDirectory, mirrorSsoAuthority } from './sso-stub';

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
  store = identityStoreProviderSignIn(new IdentityStore(app), mirrorSsoAuthority(owner), {
    orgs: mirrorOrgsDirectory(owner),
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
       sso_connection_id, workos_connection_id)
    values ($1,$2,$3,$4,(select id from uts.sso_connections where workos_connection_id=$5),$5)`,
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
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now(), '{passkey}', now() + interval '14 days', now() + interval '30 days')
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
    const app = await db.connect('uts_app_a');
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
    ]) {
      await owner.query(
        `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
         VALUES ($1, $2, $3)`,
        [org, orgConnection, workosOrganization]
      );
      await owner.query(
        `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
         VALUES ($1, $2, 'verified', $3, now())`,
        [org, orgDomain, randomBytes(32)]
      );
      await owner.query(
        `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, $2, 1)`,
        [org, enforcement]
      );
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
    const signIn = identityStoreSignIn(new IdentityStore(app), mirrorSsoAuthority(owner), {
      freshOrgs: mirrorOrgsDirectory(owner),
    });
    expect(await signIn.cliOrgPreflight(sha256(browser.token), orgId)).toMatchObject({
      kind: 'not_member',
    });
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1), ($1, $3, 'member', 1)`,
      [orgId, accountId, otherAccountId]
    );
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
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id) VALUES ($1, $2)`,
      [pendingOrg, pendingConnection]
    );
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash)
       VALUES ($1, $2, 'pending', $3)`,
      [pendingOrg, `${randomBytes(4).toString('hex')}.example.org`, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)`,
      [pendingOrg]
    );
    expect((await startFlow('workos', { ssoConnectionId: pendingConnection })).result).toEqual({
      outcome: 'no_sso_connection',
    });
    const inactiveConnection = `conn_${randomBytes(6).toString('hex')}`;
    const inactiveOrg = randomUUID();
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id, status)
       VALUES ($1, $2, 'inactive')`,
      [inactiveOrg, inactiveConnection]
    );
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
       VALUES ($1, $2, 'verified', $3, now())`,
      [inactiveOrg, `${randomBytes(4).toString('hex')}.example.org`, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)`,
      [inactiveOrg]
    );
    expect((await startFlow('workos', { ssoConnectionId: inactiveConnection })).result).toEqual({
      outcome: 'no_sso_connection',
    });
  });

  it('shows only the cards of connections the start would serve', async () => {
    expect(await store.ssoConnectionCard(connection)).toEqual({
      connectionId: connection,
      organizationId: workosOrg,
      domains: [domain],
      appOrganizationId: orgId,
    });
    expect(await store.ssoConnectionCard(optionalConnection)).toEqual({
      connectionId: optionalConnection,
      organizationId: optionalWorkosOrg,
      domains: [optionalDomain],
      appOrganizationId: optionalOrg,
    });
    // An `off` policy still has a live connection with an organization and a verified domain, so
    // the provider's own tile serves it; the address dispatch is the path that refuses its domain.
    expect(await store.ssoConnectionCard(offConnection)).toEqual({
      connectionId: offConnection,
      organizationId: offWorkosOrg,
      domains: [offDomain],
      appOrganizationId: offOrg,
    });
    for (const named of [`conn_${randomUUID()}`, 'conn_not_a_connection']) {
      expect(await store.ssoConnectionCard(named)).toBeUndefined();
    }
  });

  it('never offers or starts a connection without a WorkOS organization', async () => {
    const plainOrg = randomUUID();
    const plainDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const plainConnection = `conn_${randomBytes(6).toString('hex')}`;
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id) VALUES ($1, $2)`,
      [plainOrg, plainConnection]
    );
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
       VALUES ($1, $2, 'verified', $3, now())`,
      [plainOrg, plainDomain, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)`,
      [plainOrg]
    );
    // The card would offer a flow whose return can never name the authority it showed, so it is
    // never shown, and the named start answers exactly like an unknown connection.
    expect(await store.ssoConnectionCard(plainConnection)).toBeUndefined();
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
    expect(await store.ssoDispatchOf(domain)).toBe('sso');
    // The address dispatch starts only a domain whose policy requires SSO; an optional or off
    // organization reaches its identity provider through its own tile (`connection_id`).
    expect(await store.ssoDispatchOf(optionalDomain)).toBe('none');
    expect(await store.ssoDispatchOf(offDomain)).toBe('none');
    expect(await store.ssoDispatchOf('unverified.example.org')).toBe('none');
    const pendingOrg = randomUUID();
    const pendingDomain = `${randomBytes(4).toString('hex')}.example.org`;
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id) VALUES ($1, $2)`,
      [pendingOrg, `conn_${randomBytes(6).toString('hex')}`]
    );
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash) VALUES ($1, $2, 'pending', $3)`,
      [pendingOrg, pendingDomain, randomBytes(32)]
    );
    expect(await store.ssoDispatchOf(pendingDomain)).toBe('none');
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
      workosOrganizationId: 'org_profile',
    });
    expect(result).toMatchObject({
      outcome: 'signed_in',
      signedIn: { accountId, accountCreated: false },
    });
    // The web BFF reads the WorkOS ids from the verified profile only (migration 0013).
    expect(await sessionSso(sessionToken)).toMatchObject({
      amr: ['sso'],
      sso_connection_id: connection,
      sso_organization_id: 'org_profile',
    });
  });

  it('pins selected organization proof at callback and refuses changes to existing sessions', async () => {
    const orgId = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const workosConnection = `conn_${randomUUID()}`;
    const verifiedDomain = `${randomBytes(4).toString('hex')}.example.org`;
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       VALUES ($1, $2, $3)`,
      [orgId, workosConnection, workosOrg]
    );
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, dns_challenge_hash, status, verified_at)
       VALUES ($1, $2, $3, 'verified', now())`,
      [orgId, verifiedDomain, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)`,
      [orgId]
    );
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
    } = await owner.query<{ selected_sso_activation: string }>(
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

  it('fills the WorkOS text ids of a legacy-shaped flow and proves its method', async () => {
    const orgId = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const workosConnection = `conn_${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       VALUES ($1, $2, $3)`,
      [orgId, workosConnection, workosOrg]
    );
    const accountId = await insertAccount(owner);
    const stateHash = sha256(token());
    const subject = randomUUID();
    const email = `legacy-${randomUUID()}@example.org`;
    const client = await db.connect('uts_app_a');
    let sessionId: string;
    try {
      await client.query('BEGIN');
      const session = await client.query<{ id: string }>(
        `INSERT INTO uts.browser_sessions
           (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
         VALUES ($1, $2, now(), '{passkey}', now() + interval '1 day',
           now() + interval '2 days') RETURNING id`,
        [accountId, sha256(token())]
      );
      sessionId = session.rows[0].id;
      const pass = await client.query<{ id: string }>(
        `INSERT INTO uts.gate_passes
           (account_id, browser_session_id, tier, action, satisfied_by, expires_at, status,
             consumed_at)
         VALUES ($1, $2, 'a', 'method_add', '{recent_sign_in,email_code}',
           now() + interval '10 minutes', 'consumed', now()) RETURNING id`,
        [accountId, sessionId]
      );
      const passId = pass.rows[0].id;
      // What the old worker wrote: the uuid only, with the text ids left to the fill trigger.
      const flow = await client.query<{
        workos_connection_id: string | null;
        workos_organization_id: string | null;
        app_organization_id: string | null;
        selected_sso_activation: string | null;
      }>(
        `INSERT INTO uts.sign_in_flows
           (state_hash, provider, binder_hash, intent, link_session_id, gate_pass_id,
             sso_connection_id, return_to, expires_at)
         VALUES ($1, 'workos', $2, 'link', $3, $4,
           (SELECT id FROM uts.sso_connections WHERE workos_connection_id = $5), '/', now() + interval '9 minutes')
         RETURNING workos_connection_id, workos_organization_id, app_organization_id,
           selected_sso_activation`,
        [stateHash, sha256(token()), sessionId, passId, workosConnection]
      );
      expect(flow.rows[0]).toEqual({
        workos_connection_id: workosConnection,
        workos_organization_id: workosOrg,
        app_organization_id: orgId,
        selected_sso_activation: expect.any(String),
      });
      await client.query(
        `UPDATE uts.sign_in_flows SET status = 'consumed', consumed_at = now(),
           method_proof_hash = sha256(convert_to(jsonb_build_array($2::text, $3::text)::text, 'UTF8'))
         WHERE state_hash = $1`,
        [stateHash, subject, email]
      );
      const method = await client.query<{ workos_connection_id: string | null }>(
        `INSERT INTO uts.sign_in_methods
           (account_id, provider, provider_subject, verified_email, sso_connection_id,
             gate_pass_id, provider_flow_hash)
         VALUES ($1, 'workos', $2, $3,
           (SELECT id FROM uts.sso_connections WHERE workos_connection_id = $4), $5, $6)
         RETURNING workos_connection_id`,
        [accountId, subject, email, workosConnection, passId, stateHash]
      );
      expect(method.rows[0]).toEqual({ workos_connection_id: workosConnection });
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });

  it('accepts a session proof only from the flow that proved it in the same transaction', async () => {
    const otherOrg = randomUUID();
    const otherWorkosOrg = `org_${randomUUID()}`;
    const otherConnection = `conn_${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       VALUES ($1, $2, $3)`,
      [otherOrg, otherConnection, otherWorkosOrg]
    );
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
      await client.query(
        `INSERT INTO uts.sign_in_flows
           (state_hash, provider, binder_hash, intent, workos_connection_id, workos_organization_id,
             app_organization_id, selected_sso_activation, return_to, expires_at)
         VALUES ($1, 'workos', $2, 'sign_in', $3, $4, $5,
           (SELECT selected_sso_activation FROM uts.sso_connections
             WHERE workos_connection_id = $3), '/', now() + interval '9 minutes')`,
        [stateHash, sha256(token()), connection, workosOrg, orgId]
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
           SET sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation =
             (SELECT selected_sso_activation FROM uts.sso_connections WHERE workos_connection_id = $2)
           WHERE id = $1`,
          [sessionId, otherConnection, otherWorkosOrg]
        )
      ).rejects.toMatchObject({ code: '23514', constraint: 'browser_selected_sso_proof' });
      await client.query('ROLLBACK TO SAVEPOINT provenance');
      const proved = await client.query(
        `UPDATE uts.browser_sessions
         SET sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation =
           (SELECT selected_sso_activation FROM uts.sso_connections WHERE workos_connection_id = $2)
         WHERE id = $1`,
        [sessionId, connection, workosOrg]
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
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id) VALUES ($1, $2)`,
      [plainOrg, plainConnection]
    );
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
       VALUES ($1, $2, 'verified', $3, now())`,
      [plainOrg, plainDomain, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)`,
      [plainOrg]
    );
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
        linkHash: sha256(token()),
        codeHash: keyed('kilo-uts-email-code', `${email}:123456`),
        binderHash: sha256(token()),
        returnTo: '/signin/done',
        clientIp: network.clientIp,
      })
    ).toEqual({ outcome: 'sso_required' });
  });

  it('records the WorkOS text ids on a started flow and a linked method', async () => {
    const flow = await ssoFlow();
    const flowRow = await owner.query<{
      sso_connection_id: string | null;
      workos_connection_id: string | null;
      workos_organization_id: string | null;
      app_organization_id: string | null;
    }>(
      `SELECT sso_connection_id, workos_connection_id, workos_organization_id, app_organization_id
       FROM uts.sign_in_flows WHERE state_hash = $1`,
      [sha256(flow.state)]
    );
    // The flow names its connection by the WorkOS ids alone: it reads no mirror row.
    expect(flowRow.rows[0]).toEqual({
      sso_connection_id: null,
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
    const methodRow = await owner.query<{
      sso_connection_id: string | null;
      workos_connection_id: string | null;
    }>(
      `SELECT sso_connection_id, workos_connection_id FROM uts.sign_in_methods
       WHERE account_id = $1 AND provider_subject = $2`,
      [accountId, subject]
    );
    expect(methodRow.rows[0]).toEqual({
      sso_connection_id: null,
      workos_connection_id: connection,
    });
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
      orgs: mirrorOrgsDirectory(owner),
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
        await owner.query('SELECT sso_connection_id FROM uts.sign_in_flows WHERE state_hash = $1', [
          stateHash,
        ])
      ).rows
    ).toEqual([{ sso_connection_id: null }]);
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
          `SELECT sso_connection_id, workos_connection_id FROM uts.sign_in_methods
           WHERE account_id = $1 AND provider_subject = $2`,
          [accountId, subject]
        )
      ).rows
    ).toEqual([{ sso_connection_id: null, workos_connection_id: unmirroredConnection }]);
  });

  it('refreshes a method text id when the mirror rebinds its connection', async () => {
    const accountId = await insertAccount(owner);
    const subject = randomUUID();
    const organization = randomUUID();
    const [first, second] = [
      `conn_${randomBytes(6).toString('hex')}`,
      `conn_${randomBytes(6).toString('hex')}`,
    ];
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id) VALUES ($1, $2), ($1, $3)`,
      [organization, first, second]
    );
    await owner.query(
      `INSERT INTO uts.sign_in_methods
         (account_id, provider, provider_subject, sso_connection_id, workos_connection_id)
       VALUES ($1, 'workos', $2,
         (SELECT id FROM uts.sso_connections WHERE workos_connection_id = $3), $3)`,
      [accountId, subject, first]
    );
    const importer = await db.connect('uts_import');
    try {
      await importer.query('BEGIN');
      await importer.query(
        `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
         VALUES ($1, 'workos', $2, pg_current_xact_id())
         ON CONFLICT (account_id, provider, provider_subject)
         DO UPDATE SET xid = pg_current_xact_id()`,
        [accountId, subject]
      );
      await importer.query(
        `UPDATE uts.sign_in_methods
         SET sso_connection_id = (SELECT id FROM uts.sso_connections WHERE workos_connection_id = $3)
         WHERE account_id = $1 AND provider_subject = $2`,
        [accountId, subject, second]
      );
      await importer.query('COMMIT');
    } finally {
      await importer.query('ROLLBACK').catch(() => undefined);
      await importer.end();
    }
    expect(
      (
        await owner.query(
          'SELECT workos_connection_id FROM uts.sign_in_methods WHERE account_id = $1 AND provider_subject = $2',
          [accountId, subject]
        )
      ).rows
    ).toEqual([{ workos_connection_id: second }]);
  });

  it('requires the verified profile organization and a live membership on an imported account', async () => {
    const organization = randomUUID();
    const workosOrganization = `org_${randomUUID()}`;
    const importedConnection = `conn_${randomBytes(6).toString('hex')}`;
    const importedDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const email = `imported-${randomUUID()}@${importedDomain}`;
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       VALUES ($1, $2, $3)`,
      [organization, importedConnection, workosOrganization]
    );
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
       VALUES ($1, $2, 'verified', $3, now())`,
      [organization, importedDomain, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)`,
      [organization]
    );
    const accountId = `oauth/imported-${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, now())`,
      [accountId, email]
    );
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, importedConnection);
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [organization, accountId]
    );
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
    await owner.query(
      `UPDATE uts.org_memberships SET status = 'removed', removed_at = now()
       WHERE org_id = $1 AND account_id = $2`,
      [organization, accountId]
    );
    const removed = await complete((await flow()).flow, {
      ...identity,
      workosOrganizationId: workosOrganization,
    });
    expect(removed.result.outcome).toBe('sso_required');
    expect(await sessionSso(removed.sessionToken)).toBeUndefined();
  });

  it('reads the live authority between a card and its POST, never the memoized answer', async () => {
    resetSsoAuthorityCache();
    const organization = randomUUID();
    const workosOrganization = `org_${randomUUID()}`;
    const liveConnection = `conn_${randomBytes(6).toString('hex')}`;
    const firstDomain = `${randomBytes(4).toString('hex')}.example.org`;
    const secondDomain = `${randomBytes(4).toString('hex')}.example.org`;
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       VALUES ($1, $2, $3)`,
      [organization, liveConnection, workosOrganization]
    );
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
       VALUES ($1, $2, 'verified', $3, now())`,
      [organization, firstDomain, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)`,
      [organization]
    );
    const cached = memoizeSsoAuthority(mirrorSsoAuthority(owner));
    const live = identityStoreProviderSignIn(new IdentityStore(app), cached, {
      freshSso: mirrorSsoAuthority(owner),
      orgs: mirrorOrgsDirectory(owner),
    });
    expect(await live.ssoConnectionCard(liveConnection)).toMatchObject({
      organizationId: workosOrganization,
      domains: [firstDomain],
    });
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
       VALUES ($1, $2, 'verified', $3, now())`,
      [organization, secondDomain, randomBytes(32)]
    );
    // A sync added a verified domain. The confirmation POST re-renders the card for what Web
    // answers now, and the start refuses the stale confirmation instead of starting WorkOS.
    expect(await live.ssoConnectionCard(liveConnection)).toMatchObject({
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

  it('refuses a flow whose connection belongs to another organization than the one it names', async () => {
    const state = sha256(token());
    await owner.query(
      `INSERT INTO uts.sign_in_flows
         (state_hash, provider, binder_hash, intent, sso_connection_id, app_organization_id,
          return_to, expires_at)
       VALUES ($1, 'workos', $2, 'sign_in',
         (SELECT id FROM uts.sso_connections WHERE workos_connection_id = $3), $4,
         '/signin/done', now() + interval '5 minutes')`,
      [state, sha256(token()), connection, optionalOrg]
    );
    await expect(
      owner.query(
        `UPDATE uts.sign_in_flows SET status = 'consumed', consumed_at = now()
         WHERE state_hash = $1`,
        [state]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'sign_in_flows_workos_shape' });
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
      await owner.query(
        `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
         VALUES ($1, $2, $3)`,
        [org, orgConnection, workosOrganization]
      );
      await owner.query(
        `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
         VALUES ($1, $2, 'verified', $3, now())`,
        [org, orgDomain, randomBytes(32)]
      );
      await owner.query(
        `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version)
         VALUES ($1, 'required', 1)`,
        [org]
      );
    }
    const accountId = await insertAccount(owner);
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, firstConnection);
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1), ($3, $2, 'member', 1)`,
      [firstOrg, accountId, secondOrg]
    );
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
      selected_sso_activation: expect.any(String),
    });
    // The second organization requires SSO, and the session's proof for the first organization
    // is not one: the preflight asks for SSO and the start accepts the marker it answered.
    const preflight = identityStoreSignIn(new IdentityStore(app), mirrorSsoAuthority(owner), {
      freshOrgs: mirrorOrgsDirectory(owner),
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

  it('leaves an unmirrored activation null and accepts the mirror marker a preflight answered', async () => {
    // A non-CLI WorkOS flow writes no marker of its own: the mirror's pin trigger fills the
    // connection's marker where a mirror row serves it (an old worker still reads that), and an
    // unmirrored connection stays null, which the session guard permits.
    const flow = await ssoFlow();
    const flowRow = await owner.query<{ selected_sso_activation: string | null }>(
      'SELECT selected_sso_activation FROM uts.sign_in_flows WHERE state_hash = $1',
      [sha256(flow.state)]
    );
    const connectionRow = await owner.query<{ selected_sso_activation: string }>(
      'SELECT selected_sso_activation FROM uts.sso_connections WHERE workos_connection_id = $1',
      [connection]
    );
    expect(flowRow.rows[0]).toEqual({
      selected_sso_activation: connectionRow.rows[0].selected_sso_activation,
    });
    // The session that flow signs in then carries exactly that mirror marker.
    const accountId = await insertAccount(owner);
    const subject = randomUUID();
    await seedMethod(accountId, 'workos', subject, undefined, connection);
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [orgId, accountId]
    );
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
      selected_sso_activation: connectionRow.rows[0].selected_sso_activation,
    });
    const sessionId = (
      await owner.query<{ id: string }>(
        'SELECT id FROM uts.browser_sessions WHERE token_hash = $1',
        [sha256(signedIn.sessionToken)]
      )
    ).rows[0].id;
    // A preflight answered by a worker that still read the mirror names that marker. While the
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
              activation: connectionRow.rows[0].selected_sso_activation,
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
      orgs: mirrorOrgsDirectory(owner),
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

  it('starts a CLI flow from a PR 2a preflight’s mirror activation without a session proof', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [orgId, accountId]
    );
    // A worker that still read the mirror answered the connection's own marker before the
    // session had any proof; the signed continuation carries it to this start.
    const mirrorMarker = (
      await owner.query<{ selected_sso_activation: string }>(
        'SELECT selected_sso_activation FROM uts.sso_connections WHERE workos_connection_id = $1',
        [connection]
      )
    ).rows[0].selected_sso_activation;
    expect(
      (
        await startFlow('workos', {
          intent: {
            kind: 'sign_in',
            cliOrgSso: {
              sessionId: session.id,
              sessionTokenHash: sha256(session.token),
              orgId,
              activation: mirrorMarker,
            },
          },
        })
      ).result
    ).toEqual({ outcome: 'started', workosConnectionId: connection });
  });

  it('fills a mirrored CLI flow’s activation from its connection for a PR 2a callback', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [orgId, accountId]
    );
    const preflight = identityStoreSignIn(new IdentityStore(app), mirrorSsoAuthority(owner), {
      freshOrgs: mirrorOrgsDirectory(owner),
    });
    const answer = await preflight.cliOrgPreflight(sha256(session.token), orgId);
    if (answer.kind !== 'needs_sso') throw new Error(`expected SSO, got ${answer.kind}`);
    const started = await startFlow('workos', {
      intent: {
        kind: 'sign_in',
        cliOrgSso: {
          sessionId: session.id,
          sessionTokenHash: sha256(session.token),
          orgId,
          activation: answer.activation,
        },
      },
    });
    expect(started.result).toEqual({ outcome: 'started', workosConnectionId: connection });
    // The flow writes no marker of its own; the mirror's pin trigger fills it, so a callback or a
    // rolled-back PR 2a worker comparing the connection's marker still verifies the flow.
    expect(
      (
        await owner.query(
          'SELECT selected_sso_activation FROM uts.sign_in_flows WHERE state_hash = $1',
          [sha256(started.flow.state)]
        )
      ).rows
    ).toEqual([
      {
        selected_sso_activation: (
          await owner.query<{ selected_sso_activation: string }>(
            'SELECT selected_sso_activation FROM uts.sso_connections WHERE workos_connection_id = $1',
            [connection]
          )
        ).rows[0].selected_sso_activation,
      },
    ]);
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

  async function sendEmailFrom(clientIp: string | null, email: string, code = '123456') {
    const link = token();
    const binder = token();
    binders.set(link, binder);
    const result = await store.startEmail({
      environment,
      email,
      emailHash: keyed('kilo-uts-email', email),
      linkHash: sha256(link),
      codeHash: keyed('kilo-uts-email-code', `${email}:${code}`),
      binderHash: sha256(binder),
      returnTo: '/signin/done',
      clientIp,
    });
    return { link, result };
  }

  async function enter(email: string, code: string, from: NetworkContext = network) {
    const sessionToken = token();
    const result = await store.verifyEmailCode({
      environment,
      emailHash: keyed('kilo-uts-email', email),
      codeHash: keyed('kilo-uts-email-code', `${email}:${code}`),
      sessionTokenHash: sha256(sessionToken),
      network: from,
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
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       VALUES ($1, $2, $3)`,
      [
        organization,
        `conn_${randomBytes(6).toString('hex')}`,
        `org_${randomBytes(6).toString('hex')}`,
      ]
    );
    const cached = memoizeSsoAuthority(mirrorSsoAuthority(owner));
    const live = identityStoreProviderSignIn(new IdentityStore(app), cached, {
      freshSso: mirrorSsoAuthority(owner),
      orgs: mirrorOrgsDirectory(owner),
    });
    const email = `member-${randomBytes(3).toString('hex')}@${domain}`;
    await accountWithEmailMethod(email);
    // The start reads the absence from the memoized authority and memoizes it for 15 seconds.
    expect(
      await live.startEmail({
        environment,
        email,
        emailHash: keyed('kilo-uts-email', email),
        linkHash: sha256(token()),
        codeHash: keyed('kilo-uts-email-code', `${email}:123456`),
        binderHash: sha256(token()),
        returnTo: '/signin/done',
        clientIp: network.clientIp,
      })
    ).toMatchObject({ outcome: 'stored', withCode: true });
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
       VALUES ($1, $2, 'verified', $3, now())`,
      [organization, domain, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)`,
      [organization]
    );
    expect(
      await live.verifyEmailCode({
        environment,
        emailHash: keyed('kilo-uts-email', email),
        codeHash: keyed('kilo-uts-email-code', `${email}:123456`),
        sessionTokenHash: sha256(token()),
        network,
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

  it('refuses a code entry without a code hash, and leaves the code pending (migration 0022)', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    await sendEmail(email);
    const { result } = await enter(email, '123456');
    expect(result.outcome).toBe('signed_in');
  });

  it('refuses guesses across older codes: a new email exhausts every earlier code', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    const first = await sendEmail(email, '111111');
    await sendEmail(email, '222222');
    expect((await enter(email, '111111')).result).toMatchObject({ outcome: 'invalid_code' });
    // Five wrong entries exhaust the newest code; no older code takes over.
    for (let entry = 0; entry < 5; entry += 1) await enter(email, '000000');
    expect((await enter(email, '111111')).result).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 0,
      returnTo: null,
    });
    // The older email's link still works.
    expect(await follow(first.link)).toMatchObject({ outcome: 'signed_in' });
  });

  it('asks for a confirmation when a link is opened in another browser', async () => {
    const email = address();
    await accountWithEmailMethod(email);
    const { link } = await sendEmail(email);
    expect(await follow(link, 'other')).toEqual({
      outcome: 'confirm_other_browser',
      returnTo: '/signin/done',
    });
    expect(await follow(link, 'other_confirmed')).toMatchObject({ outcome: 'signed_in' });
    expect(await store.readEmailLink(sha256(link))).toBeNull();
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
      { outcome: 'invalid_code', entriesLeft: 4, returnTo: '/signin/done' },
      { outcome: 'invalid_code', entriesLeft: 3, returnTo: '/signin/done' },
      { outcome: 'invalid_code', entriesLeft: 2, returnTo: '/signin/done' },
      { outcome: 'invalid_code', entriesLeft: 1, returnTo: '/signin/done' },
      { outcome: 'code_locked', returnTo: '/signin/done' },
    ]);
    // The right code no longer works.
    expect((await enter(email, '123456')).result).toEqual({
      outcome: 'invalid_code',
      entriesLeft: 0,
      returnTo: null,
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

  it('caps device-proof attempts apart from sends, so failed proofs never spend a browser email', async () => {
    const signIn = identityStoreSignIn(new IdentityStore(app), mirrorSsoAuthority(owner));
    for (let round = 0; round < 30; round += 1) {
      expect(await signIn.countEmailStartAttestationAttempt('203.0.113.9')).toEqual({
        allowed: true,
      });
    }
    const capped = await signIn.countEmailStartAttestationAttempt('203.0.113.200');
    expect(capped.allowed).toBe(false);
    if (!capped.allowed) {
      expect(capped.retryAfterSeconds).toBeGreaterThan(0);
      expect(capped.retryAfterSeconds).toBeLessThanOrEqual(3600);
    }
    // The send window is untouched: a browser email from the same /24 still stores and mails.
    expect((await sendEmailFrom('203.0.113.9', address())).result).toMatchObject({
      outcome: 'stored',
    });
    expect(
      (await owner.query('SELECT attempts FROM uts.network_email_start_attestations')).rows
    ).toEqual([{ attempts: 30 }]);
    await expect(
      app.query('UPDATE uts.network_email_start_attestations SET attempts = 1')
    ).rejects.toMatchObject({ code: '23514', constraint: 'sign_in_start_window' });
  });

  it('caps the project-wide daily Play Integrity budget and keeps its count one-way', async () => {
    const countDecode = () => new IdentityStore(app).drizzle(tx => countEmailStartPlayDecode(tx));
    await owner.query(
      `INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
       VALUES ((now() at time zone 'utc')::date, 4999)`
    );
    expect(await countDecode()).toBe(true);
    expect(await countDecode()).toBe(false);
    expect(
      (await owner.query('SELECT decodes FROM uts.email_start_play_decode_budget')).rows
    ).toEqual([{ decodes: 5000 }]);
    await expect(
      app.query('UPDATE uts.email_start_play_decode_budget SET decodes = 1')
    ).rejects.toMatchObject({ code: '23514', constraint: 'email_start_play_budget' });
    // A new UTC day begins its own row at one.
    await owner.query(
      `UPDATE uts.email_start_play_decode_budget
         SET budget_day = (now() at time zone 'utc')::date - 8`
    );
    expect(await countDecode()).toBe(true);
    expect(
      (
        await owner.query(
          `SELECT decodes FROM uts.email_start_play_decode_budget
           WHERE budget_day = (now() at time zone 'utc')::date`
        )
      ).rows
    ).toEqual([{ decodes: 1 }]);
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
    expect((await enter(email, '123456')).result).toEqual({ outcome: 'codes_stopped' });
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
    const holdingStore = identityStoreProviderSignIn(
      new IdentityStore(holding),
      mirrorSsoAuthority(owner)
    );
    await holding.query('BEGIN');
    const held = await holdingStore.verifyEmailCode({
      environment,
      emailHash: keyed('kilo-uts-email', first),
      codeHash: keyed('kilo-uts-email-code', `${first}:000000`),
      sessionTokenHash: sha256(token()),
      network,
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
  });

  it('counts a wrong code without a client address against no network', async () => {
    const email = address();
    await sendEmail(email);
    const unknown = { ...network, clientIp: null };
    expect((await enter(email, '000000', unknown)).result).toMatchObject({
      outcome: 'invalid_code',
    });
    const counted = await owner.query('SELECT 1 FROM uts.network_email_code_failures');
    expect(counted.rowCount).toBe(0);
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
      codeHash: sha256(token()),
      linkHash: sha256(token()),
      binderHash: sha256(token()),
      returnTo: '/',
      clientIp: network.clientIp,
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
    const rows = await new IdentityStore(app).drizzle(tx => maintainProviderSignInRows(tx));
    const deleted = Object.fromEntries(rows.map(row => [row.kind, row.deleted]));
    expect(deleted.sign_in_flows).toBeGreaterThanOrEqual(1);
    const left = await owner.query('SELECT 1 FROM uts.sign_in_flows WHERE state_hash = $1', [
      sha256(flow.state),
    ]);
    expect(left.rowCount).toBe(0);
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
    await owner.query(
      `INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
       VALUES ((now() at time zone 'utc')::date - 8, 5), ((now() at time zone 'utc')::date, 5)`
    );
    const rows = await new IdentityStore(app).drizzle(tx => maintainProviderSignInRows(tx));
    expect(rows.map(row => row.kind)).toEqual([
      'sign_in_flows',
      'sign_in_emails',
      'email_code_limits',
      'network_email_code_failures',
      'network_email_sign_in_starts',
      'network_email_start_attestations',
      'email_start_play_decode_budget',
      'sign_in_pending_signups',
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
    const today = await owner.query(`SELECT ((now() at time zone 'utc')::date)::text AS day`);
    expect(budget.rows).toEqual(today.rows);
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
