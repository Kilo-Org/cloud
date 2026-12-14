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
import { type SignInStore, identityStoreSignIn } from '../../src/signin/store';
import { TestDatabase, insertDeviceSession, proofOf } from './harness';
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
let observeSignIn: SignInStore;
let enforceSignIn: SignInStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  observeGrants = identityStoreGrants(new IdentityStore(app), authorityFixture.ports);
  enforceGrants = identityStoreGrants(new IdentityStore(app), authorityFixture.ports, {
    personalDomainSsoMode: 'enforce',
  });
  observeSignIn = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso, {
    freshOrgs: authorityFixture.orgs,
  });
  enforceSignIn = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso, {
    freshOrgs: authorityFixture.orgs,
    personalDomainSsoMode: 'enforce',
  });
});
afterAll(() => db.drop());

const environment = 'development' as const;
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
  browserSessionId: string | null = null,
  scopes: readonly string[] = ['gateway:models.read']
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
    audiences: [...new Set(scopes.map(scope => scope.split(':')[0]))],
    scopes: [...scopes],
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

async function browserSessionHash(accountId: string): Promise<Buffer> {
  const value = token();
  await owner.query(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now(), '{oauth}', now() + interval '14 days', now() + interval '29 days')`,
    [accountId, sha256(value)]
  );
  return sha256(value);
}

async function approvedPersonalDeviceCode(signIn: SignInStore, accountId: string) {
  const code = token();
  const userCodeHash = randomBytes(32);
  expect(
    await signIn.createDeviceCode({
      deviceCodeHash: sha256(code),
      userCodeHash,
      clientId: 'kilo-cli',
      scopes: ['gateway:models.read'],
      orgId: null,
      network: {
        userAgent: 'test browser',
        clientIp: `10.${randomBytes(3).join('.')}`,
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    })
  ).toMatchObject({ outcome: 'created' });
  const {
    rows: [{ id: deviceCodeId }],
  } = await owner.query<{ id: string }>(
    'SELECT id FROM uts.device_codes WHERE device_code_hash = $1',
    [sha256(code)]
  );
  expect(
    await signIn.decideDeviceCode({
      environment,
      userCodeHash,
      deviceCodeId,
      sessionTokenHash: await browserSessionHash(accountId),
      clientIp: '192.0.2.10',
      source: 'typed',
      approve: true,
    })
  ).toBe('approved');
  return code;
}

function deviceExchangeInput(code: string, grantId: string) {
  return {
    environment,
    deviceCodeHash: sha256(code),
    clientId: 'kilo-cli',
    firstParty: {
      clientClass: 'desktop' as const,
      proof: proofOf(randomBytes(32)),
      grantId,
      device,
    },
    refreshTokenHash: sha256(token()),
    scopes: null,
    resources: null,
  };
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

  it('refuses a silent-org mint past a personal domain-SSO mandate non-terminally', async () => {
    const domainOrg = randomUUID();
    const openOrg = randomUUID();
    const domain = `corp-${randomUUID().slice(0, 8)}.example`;
    const accountId = await insertAccountWithEmail(`employee@${domain}`);
    authorityFixture
      .organization(domainOrg)
      .policy(domainOrg, 'required')
      .domain(domainOrg, domain)
      .member(accountId, domainOrg, 'member');
    authorityFixture.connection(domainOrg, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `workos_${randomUUID()}`,
    });
    authorityFixture
      .organization(openOrg)
      .policy(openOrg, 'off')
      .member(accountId, openOrg, 'member');
    // The legacy personal grant predates enforcement (no SSO proof) and holds the scopes a
    // kilo-cli silent organization mint requires.
    const fixture = await issuePersonalCode(observeGrants, accountId, null, [
      'kilo-api:profile.read',
      'kilo-gateway:inference',
    ]);
    expect(await observeGrants.exchangeCode(fixture.exchange)).toMatchObject({
      outcome: 'issued',
    });

    // A pure personal mint is still refused under enforce…
    expect(await enforceGrants.refreshFirstParty(refreshInput(fixture))).toEqual({
      outcome: 'invalid_grant',
    });
    // …and a silent mint for an open organization must not bypass the domain mandate:
    // under observe it still mints, under enforce it refuses non-terminally so kilo-cli
    // keeps its primary grant.
    expect(
      await observeGrants.refreshFirstParty({
        ...refreshInput(fixture),
        requestedOrgId: openOrg,
        scopes: ['kilo-api:profile.read'],
        resources: ['kilo-api'],
      })
    ).toMatchObject({ outcome: 'issued', orgId: openOrg });
    expect(
      await enforceGrants.refreshFirstParty({
        ...refreshInput(fixture),
        requestedOrgId: openOrg,
        scopes: ['kilo-api:profile.read'],
        resources: ['kilo-api'],
      })
    ).toEqual({ outcome: 'interaction_required' });
    // The SSO-required organization itself still refuses — non-terminally, so the personal
    // grant is never discarded for an organization-side denial.
    expect(
      await enforceGrants.refreshFirstParty({
        ...refreshInput(fixture),
        requestedOrgId: domainOrg,
        scopes: ['kilo-api:profile.read'],
        resources: ['kilo-api'],
      })
    ).toEqual({ outcome: 'interaction_required' });
  });

  it('refuses a delegated exchange from a personal grant under enforce when the domain requires SSO', async () => {
    const orgId = randomUUID();
    const domain = `corp-${randomUUID().slice(0, 8)}.example`;
    authorityFixture
      .policy(orgId, 'required')
      .domain(orgId, domain)
      .connection(orgId, {
        workosConnectionId: `conn_${randomUUID()}`,
        workosOrganizationId: `workos_${randomUUID()}`,
      });
    const accountId = await insertAccountWithEmail(`employee@${domain}`);
    const fixture = await issuePersonalCode(observeGrants, accountId, null, [
      'kilo-api:cloud-agent.sessions.write',
    ]);
    expect(await observeGrants.exchangeCode(fixture.exchange)).toMatchObject({
      outcome: 'issued',
    });
    const delegated = (grants: GrantStore) =>
      grants.exchangeDelegated({
        environment,
        actor: 'cloud-agent-next',
        accountId,
        clientKind: 'first_party',
        clientId: 'kilo-cli',
        grantId: fixture.exchange.grantId,
        orgId: null,
        subjectScope: 'kilo-api:cloud-agent.sessions.write',
        scope: 'kilo-gateway:inference',
        lifetimeSeconds: 60,
        subjectIssuedAt: new Date(),
        subjectTokenId: randomUUID(),
        subjectKid: 'uts-test-kid-1',
      });
    expect((await delegated(observeGrants)).outcome).toBe('issued');
    expect(await delegated(enforceGrants)).toEqual({ outcome: 'invalid_grant' });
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

describe('personal widget exchange domain SSO', () => {
  it('refuses an open-org widget mint past a domain mandate under enforce and persists no grant', async () => {
    const domainOrg = randomUUID();
    const openOrg = randomUUID();
    const domain = `corp-${randomUUID().slice(0, 8)}.example`;
    const accountId = await insertAccountWithEmail(`employee@${domain}`);
    authorityFixture
      .organization(domainOrg)
      .policy(domainOrg, 'required')
      .domain(domainOrg, domain)
      .member(accountId, openOrg, 'member');
    authorityFixture.connection(domainOrg, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `workos_${randomUUID()}`,
    });
    const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
    const parentGrantId = randomUUID();
    const parentToken = `kilo_rt_${token()}`;
    const jkt = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.refresh_grants (
         id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
         allowed_scopes, org_id, idle_expires_at, expires_at
       ) VALUES ($1, $2, $3, 'kilo-mobile', 'mobile', $4, $5, $6, null,
         now() + interval '60 days', now() + interval '365 days')`,
      [
        parentGrantId,
        accountId,
        sessionId,
        sha256(parentToken),
        jkt,
        ['kilo-api:home-widget.use', 'notifications:badges.read'],
      ]
    );
    const widgetInput = (widgetGrantId: string) => ({
      environment,
      parentTokenHash: sha256(parentToken),
      parentGrantId,
      clientId: 'kilo-mobile',
      proof: proofOf(jkt),
      widgetGrantId,
      widgetTokenHash: sha256(token()),
      scope: 'kilo-api:home-widget.use',
      orgId: openOrg,
    });
    expect(await observeGrants.exchangeHomeWidget(widgetInput(randomUUID()))).toMatchObject({
      outcome: 'issued',
      orgId: openOrg,
    });
    const refusedWidgetId = randomUUID();
    expect(await enforceGrants.exchangeHomeWidget(widgetInput(refusedWidgetId))).toEqual({
      outcome: 'org_denied',
    });
    const rows = await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1', [
      refusedWidgetId,
    ]);
    expect(rows.rows).toEqual([]);
  });
});

describe('personal device-code exchange domain SSO', () => {
  it('issues and logs under observe, refuses and inserts no grant under enforce', async () => {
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
    const observedCode = await approvedPersonalDeviceCode(observeSignIn, observedAccount);
    const observedGrantId = randomUUID();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        await observeSignIn.exchangeDeviceCode(deviceExchangeInput(observedCode, observedGrantId))
      ).toMatchObject({ outcome: 'issued' });
      const lines = warn.mock.calls.map(call => String(call[0]));
      expect(
        lines
          .map(line => JSON.parse(line) as Record<string, unknown>)
          .find(entry => entry.event === 'uts.grant.personal_domain_sso_mismatch')
      ).toMatchObject({ flow: 'device_code', mode: 'observe', clientKind: 'first_party' });
    } finally {
      warn.mockRestore();
    }
    expect(
      (await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1', [observedGrantId])).rows
    ).toHaveLength(1);

    const enforcedAccount = await insertAccountWithEmail(`two@${domain}`);
    const enforcedCode = await approvedPersonalDeviceCode(observeSignIn, enforcedAccount);
    const enforcedGrantId = randomUUID();
    expect(
      await enforceSignIn.exchangeDeviceCode(deviceExchangeInput(enforcedCode, enforcedGrantId))
    ).toMatchObject({ outcome: 'invalid_grant' });
    expect(
      (await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1', [enforcedGrantId])).rows
    ).toEqual([]);
    const codeRows = await owner.query<{ status: string }>(
      'SELECT status FROM uts.device_codes WHERE device_code_hash = $1',
      [sha256(enforcedCode)]
    );
    expect(codeRows.rows).toEqual([{ status: 'approved' }]);
  });
});
