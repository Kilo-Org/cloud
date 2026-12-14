import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  type DeviceContext,
  type ExchangeCodeInput,
  type GrantStore,
  identityStoreGrants,
} from '../../src/grants/store';
import { TestDatabase, proofOf } from './harness';
import { AuthorityFixture, unavailableSsoAuthority } from './sso-stub';

/**
 * Personal (`orgId = null`) grant SSO checks through the Worker's own grant statements: the
 * original-connection check on an SSO-backed personal code, and the primary-email domain-SSO
 * check in its log-only `observe` mode and its `enforce` mode.
 */

const authorityFixture = new AuthorityFixture();

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let observeGrants: GrantStore;
let enforceGrants: GrantStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  observeGrants = identityStoreGrants(new IdentityStore(app), authorityFixture.ports);
  enforceGrants = identityStoreGrants(new IdentityStore(app), authorityFixture.ports, {
    personalDomainSsoMode: 'enforce',
  });
});
afterAll(() => db.drop());

const environment = 'development';
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');
const device: DeviceContext = {
  label: 'Kilo CLI',
  platform: 'linux',
  clientIp: '192.0.2.10',
  asn: 64500,
  country: 'DE',
  city: 'Berlin',
};

async function insertAccountWithEmail(email: string): Promise<string> {
  const id = `oauth/test-${randomUUID()}`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [id, email]);
  return id;
}

type CodeFixture = {
  exchange: ExchangeCodeInput & { refreshToken: string };
  jkt: Buffer;
};

async function issuePersonalCode(
  grants: GrantStore,
  accountId: string,
  browserSessionId: string | null = null
): Promise<CodeFixture> {
  const code = token();
  const verifier = token();
  const challenge = sha256(verifier).toString('base64url');
  const jkt = randomBytes(32);
  const outcome = await grants.issueCode({
    environment,
    codeHash: sha256(code),
    client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: jkt },
    accountId,
    browserSessionId,
    redirectUri: 'http://127.0.0.1:4100/callback',
    audiences: ['gateway'],
    scopes: ['gateway:models.read'],
    orgId: null,
    codeChallenge: challenge,
    authTime: new Date(),
    amr: ['passkey'],
  });
  expect(outcome).toMatchObject({ outcome: 'issued' });
  const refreshToken = `kilo_rt_${token()}`;
  return {
    jkt,
    exchange: {
      environment,
      codeHash: sha256(code),
      clientId: 'kilo-cli',
      redirectUri: 'http://127.0.0.1:4100/callback',
      codeChallenge: challenge,
      binding: { kind: 'first_party', proof: proofOf(jkt), clientClass: 'desktop', device },
      grantId: randomUUID(),
      refreshTokenHash: sha256(refreshToken),
      scopes: null,
      resources: null,
      refreshToken,
    },
  };
}

async function personalGrant(grants: GrantStore, accountId: string) {
  const fixture = await issuePersonalCode(grants, accountId);
  const result = await grants.exchangeCode(fixture.exchange);
  expect(result.outcome).toBe('issued');
  return fixture;
}

function refreshInput(fixture: CodeFixture) {
  return {
    environment,
    tokenHash: fixture.exchange.refreshTokenHash,
    grantId: fixture.exchange.grantId,
    clientId: 'kilo-cli',
    proof: proofOf(fixture.jkt),
    scopes: null,
    resources: null,
  } as const;
}

describe('personal grant domain SSO', () => {
  it('refreshes a NULL-proof personal grant on a non-SSO domain', async () => {
    const accountId = await insertAccountWithEmail(`user-${randomUUID()}@plain.example`);
    const fixture = await personalGrant(observeGrants, accountId);
    expect(await observeGrants.refreshFirstParty(refreshInput(fixture))).toMatchObject({
      outcome: 'issued',
    });
    expect(await enforceGrants.refreshFirstParty(refreshInput(fixture))).toMatchObject({
      outcome: 'issued',
    });
  });

  it('logs and allows under observe, refuses under enforce, when the primary-email domain requires SSO the grant does not prove', async () => {
    const orgId = randomUUID();
    const domain = `corp-${randomUUID().slice(0, 8)}.example`;
    authorityFixture
      .policy(orgId, 'required')
      .domain(orgId, domain)
      .connection(orgId, {
        workosConnectionId: `conn_${randomUUID()}`,
        workosOrganizationId: `workos_${randomUUID()}`,
      });
    const email = `employee@${domain}`;
    const accountId = await insertAccountWithEmail(email);
    // The legacy grant predates enforcement: it was issued with no SSO proof at all.
    const fixture = await personalGrant(observeGrants, accountId);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await observeGrants.refreshFirstParty(refreshInput(fixture))).toMatchObject({
        outcome: 'issued',
      });
      const lines = warn.mock.calls.map(call => String(call[0]));
      const mismatch = lines
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .find(entry => entry.event === 'uts.grant.personal_domain_sso_mismatch');
      expect(mismatch).toEqual({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'first_party_refresh',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
      });
      expect(lines.join('\n')).not.toContain(email);
      expect(lines.join('\n')).not.toContain(accountId);

      expect(await enforceGrants.refreshFirstParty(refreshInput(fixture))).toEqual({
        outcome: 'invalid_grant',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('allows a domain-answer failure under observe and retries it under enforce', async () => {
    const accountId = await insertAccountWithEmail(`user-${randomUUID()}@plain.example`);
    const fixture = await personalGrant(observeGrants, accountId);
    const unavailablePorts = { orgs: authorityFixture.orgs, sso: unavailableSsoAuthority };
    const observeUnavailable = identityStoreGrants(new IdentityStore(app), unavailablePorts);
    const enforceUnavailable = identityStoreGrants(new IdentityStore(app), unavailablePorts, {
      personalDomainSsoMode: 'enforce',
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await observeUnavailable.refreshFirstParty(refreshInput(fixture))).toMatchObject({
        outcome: 'issued',
      });
      const lines = warn.mock.calls.map(call => String(call[0]));
      expect(
        lines
          .map(line => JSON.parse(line) as Record<string, unknown>)
          .find(entry => entry.event === 'uts.grant.personal_domain_sso_unavailable')
      ).toMatchObject({ flow: 'first_party_refresh', mode: 'observe' });
    } finally {
      warn.mockRestore();
    }
    await expect(enforceUnavailable.refreshFirstParty(refreshInput(fixture))).rejects.toMatchObject(
      { failure: 'retryable' }
    );
  });
});

describe('personal code exchange domain SSO', () => {
  it('exchanges under observe and refuses under enforce when the domain requires SSO', async () => {
    const orgId = randomUUID();
    const domain = `corp-${randomUUID().slice(0, 8)}.example`;
    authorityFixture
      .policy(orgId, 'required')
      .domain(orgId, domain)
      .connection(orgId, {
        workosConnectionId: `conn_${randomUUID()}`,
        workosOrganizationId: `workos_${randomUUID()}`,
      });

    const observedAccount = await insertAccountWithEmail(`one@${domain}`);
    const observed = await issuePersonalCode(observeGrants, observedAccount);
    expect(await observeGrants.exchangeCode(observed.exchange)).toMatchObject({
      outcome: 'issued',
    });

    const enforcedAccount = await insertAccountWithEmail(`two@${domain}`);
    const enforced = await issuePersonalCode(observeGrants, enforcedAccount);
    expect(await enforceGrants.exchangeCode(enforced.exchange)).toMatchObject({
      outcome: 'invalid_grant',
    });
  });

  it('still exchanges a personal code approved by a foreign-SSO browser session', async () => {
    // The issuing session's SSO provenance is not the grant's stored proof: a session that
    // signed in through an unrelated organization may approve a personal grant, and the
    // personal checks must not gate on that connection.
    const accountId = await insertAccountWithEmail(`user-${randomUUID()}@plain.example`);
    const session = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions
         (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at,
          sso_connection_id, sso_organization_id)
       VALUES ($1, $2, now(), '{sso}', now() + interval '14 days', now() + interval '30 days', $3, $4)
       RETURNING id`,
      [accountId, randomBytes(32), `conn_${randomUUID()}`, `workos_${randomUUID()}`]
    );
    const fixture = await issuePersonalCode(enforceGrants, accountId, session.rows[0].id);
    expect(await enforceGrants.exchangeCode(fixture.exchange)).toMatchObject({
      outcome: 'issued',
    });
  });
});
