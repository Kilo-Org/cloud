import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { UTS_GRANT_TYPES, utsScopeEntry } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { identityStoreAccount } from '../../src/account/store';
import { identityStoreAttestations } from '../../src/attest/store';
import { IdentityStore } from '../../src/db/client';
import {
  personalGrantRefOf,
  resetObservePersonalDomainSsoCache,
} from '../../src/grants/personal-sso';
import { lookupPatHash } from '../../src/pat/lookup';
import { lookupPat } from '../../src/db/lookups';
import {
  type DeviceContext,
  type ExchangeCodeInput,
  type GrantStore,
  identityStoreGrants,
} from '../../src/grants/store';
import { type SignInStore, identityStoreSignIn } from '../../src/signin/store';
import { identityStoreThirdParty } from '../../src/third-party/store';
import {
  identityStoreTickets,
  type IssueTicketInput,
  type TicketStore,
} from '../../src/tickets/store';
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

beforeEach(() => {
  resetObservePersonalDomainSsoCache();
});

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

function ssoDomain() {
  const orgId = randomUUID();
  const domain = `corp-${randomUUID().slice(0, 8)}.example`;
  const proof = authorityFixture
    .policy(orgId, 'required')
    .domain(orgId, domain)
    .connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `workos_${randomUUID()}`,
    });
  return { orgId, domain, proof };
}

type BrowserProof = { workosConnectionId: string; workosOrganizationId: string | null };
type BrowserFixture = { id: string; authTime: Date; hash: Buffer; amr: string[] };

async function browserSession(accountId: string, proof?: BrowserProof): Promise<BrowserFixture> {
  const authTime = new Date();
  const hash = sha256(token());
  const amr = proof ? ['sso'] : ['oauth'];
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at,
       expires_at, sso_connection_id, sso_organization_id)
     VALUES ($1, $2, $3, $4, now() + interval '14 days', now() + interval '29 days', $5, $6)
     RETURNING id`,
    [accountId, hash, authTime, amr, proof?.workosConnectionId, proof?.workosOrganizationId]
  );
  return { id: rows[0].id, authTime, hash, amr };
}

type CodeFixture = {
  exchange: ExchangeCodeInput & { refreshToken: string };
  jkt: Buffer;
};

async function issuePersonalCode(
  grants: GrantStore,
  accountId: string,
  session: BrowserFixture | null = null,
  scopes: readonly string[] = ['gateway:models.read'],
  clientId: 'kilo-cli' | 'kilo-mobile' = 'kilo-cli'
): Promise<CodeFixture> {
  const codeHash = sha256(token());
  const verifier = token();
  const challenge = sha256(verifier).toString('base64url');
  const jkt = randomBytes(32);
  const redirectUri =
    clientId === 'kilo-mobile'
      ? 'com.kilocode.kiloapp:/oauth/callback'
      : 'http://127.0.0.1:4100/callback';
  const outcome = await grants.issueCode({
    environment,
    codeHash,
    client: { kind: 'first_party', clientId, dpopJkt: jkt },
    accountId,
    browserSessionId: session?.id ?? null,
    redirectUri,
    audiences: [...new Set(scopes.map(scope => scope.split(':')[0]))],
    scopes: [...scopes],
    orgId: null,
    codeChallenge: challenge,
    authTime: session?.authTime ?? new Date(),
    amr: session?.amr ?? ['passkey'],
  });
  expect(outcome).toMatchObject({ outcome: 'issued' });
  if (clientId === 'kilo-mobile')
    await identityStoreAttestations(new IdentityStore(app)).exempt({ environment, codeHash });
  const refreshToken = `kilo_rt_${token()}`;
  return {
    jkt,
    exchange: {
      environment,
      codeHash,
      clientId,
      redirectUri,
      codeChallenge: challenge,
      binding: {
        kind: 'first_party',
        proof: proofOf(jkt),
        clientClass: clientId === 'kilo-mobile' ? 'mobile' : 'desktop',
        device,
      },
      grantId: randomUUID(),
      refreshTokenHash: sha256(refreshToken),
      scopes: null,
      resources: null,
      refreshToken,
    },
  };
}

async function personalGrant(grants: GrantStore, accountId: string, session?: BrowserFixture) {
  const fixture = await issuePersonalCode(grants, accountId, session);
  const result = await grants.exchangeCode(fixture.exchange);
  expect(result.outcome).toBe('issued');
  return fixture;
}

async function approvedPersonalDeviceCode(
  signIn: SignInStore,
  session: BrowserFixture,
  clientId = 'kilo-cli',
  scopes = ['gateway:models.read']
) {
  const code = token();
  const userCodeHash = randomBytes(32);
  expect(
    await signIn.createDeviceCode({
      deviceCodeHash: sha256(code),
      userCodeHash,
      clientId,
      scopes,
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
      sessionTokenHash: session.hash,
      clientIp: '192.0.2.10',
      source: 'typed',
      approve: true,
      ...(clientId === 'kilo-cli'
        ? {}
        : { thirdParty: { orgId: null, consent: scopes, scopes: utsScopeEntry } }),
    })
  ).toBe('approved');
  return { code, deviceCodeId };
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

describe.each(['scoped', 'unscoped'] as const)('personal %s ticket issuance', form => {
  it.each(['matching', 'missing', 'foreign'] as const)(
    'checks %s proof against the primary-email domain',
    async kind => {
      const { orgId, domain, proof } = ssoDomain();
      const email = `employee@${domain}`;
      const accountId = await insertAccountWithEmail(email);
      const session =
        kind === 'missing'
          ? null
          : await browserSession(accountId, kind === 'matching' ? proof : ssoDomain().proof);
      const scoped = form === 'scoped';
      const scope = scoped
        ? 'kilo-api:cloud-agent.sessions.read'
        : 'event-service:events.subscribe';
      const fixture = await issuePersonalCode(
        observeGrants,
        accountId,
        session,
        [scope],
        scoped ? 'kilo-mobile' : 'kilo-cli'
      );
      expect(await observeGrants.exchangeCode(fixture.exchange)).toMatchObject({
        outcome: 'issued',
        orgId: null,
      });
      const identity = new IdentityStore(app);
      const enforce = identityStoreTickets(identity, authorityFixture.ports, 'enforce');
      const ticketInput = (): IssueTicketInput => ({
        environment,
        grantId: fixture.exchange.grantId,
        tokenHash: fixture.exchange.refreshTokenHash,
        clientId: fixture.exchange.clientId,
        proof: proofOf(fixture.jkt),
        ticketHash: sha256(token()),
        purpose: 'stream',
        audience: scoped ? 'cloud-agent-stream' : 'event-service',
        resource: scoped ? 'stream:session-1' : null,
      });
      const issue = (tickets: TicketStore, request: IssueTicketInput) =>
        scoped ? tickets.issueForScope({ ...request, scope, orgId: null }) : tickets.issue(request);
      const request = ticketInput();
      if (kind === 'matching') {
        expect(await issue(enforce, request)).toMatchObject({ outcome: 'issued' });
        expect(
          await enforce.redeem(
            environment,
            request.ticketHash,
            request.audience,
            request.purpose,
            request.resource
          )
        ).toMatchObject({ outcome: 'redeemed', accountId, grantId: request.grantId, orgId: null });
        return;
      }

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await issue(enforce, request)).toEqual({ outcome: 'invalid_grant' });
        const persisted = await owner.query('SELECT 1 FROM uts.tickets WHERE ticket_hash = $1', [
          request.ticketHash,
        ]);
        expect(persisted.rows).toEqual([]);

        if (scoped) {
          const orgId = randomUUID();
          authorityFixture.member(accountId, orgId, 'member');
          expect(await enforce.issueForScope({ ...ticketInput(), scope, orgId })).toEqual({
            outcome: 'org_denied',
          });
        }

        const observe = identityStoreTickets(identity, authorityFixture.ports, 'observe');
        expect(await issue(observe, ticketInput())).toMatchObject({ outcome: 'issued' });
        expect(warn).toHaveBeenCalledWith(
          JSON.stringify({
            event: 'uts.grant.personal_domain_sso_mismatch',
            flow: 'ticket',
            mode: 'observe',
            hasProof: kind === 'foreign',
            clientKind: 'first_party',
            orgId,
            grantRef: personalGrantRefOf(fixture.exchange.grantId),
          })
        );
      } finally {
        warn.mockRestore();
      }
    }
  );
});

describe('personal grants from a verified SSO browser session', () => {
  it.each(['authorization_code', 'device_code'] as const)(
    'persists and admits matching SSO proof from a first-party %s under enforce',
    async flow => {
      const { domain, proof } = ssoDomain();
      const accountId = await insertAccountWithEmail(`employee@${domain}`);
      const session = await browserSession(accountId, proof);

      let issued: {
        grantId: string;
        tokenHash: Uint8Array;
        jkt: Uint8Array;
        codeHash: Uint8Array;
      };
      let codeSource: string;
      const expectedMint = {
        outcome: 'issued',
        orgId: null,
        ssoOrganizationId: proof.workosOrganizationId,
      };
      if (flow === 'authorization_code') {
        const { exchange, jkt } = await issuePersonalCode(enforceGrants, accountId, session);
        expect(await enforceGrants.exchangeCode(exchange)).toMatchObject(expectedMint);
        issued = {
          grantId: exchange.grantId,
          tokenHash: exchange.refreshTokenHash,
          jkt,
          codeHash: exchange.codeHash,
        };
        codeSource = 'uts.authorization_codes WHERE code_hash = $1';
      } else {
        const { code } = await approvedPersonalDeviceCode(enforceSignIn, session);
        const exchange = deviceExchangeInput(code, randomUUID());
        expect(await enforceSignIn.exchangeDeviceCode(exchange)).toMatchObject(expectedMint);
        issued = {
          grantId: exchange.firstParty.grantId,
          tokenHash: exchange.refreshTokenHash,
          jkt: exchange.firstParty.proof.jkt,
          codeHash: exchange.deviceCodeHash,
        };
        codeSource = 'uts.device_codes WHERE device_code_hash = $1';
      }

      const code = await owner.query(
        `SELECT org_id, selected_sso_connection, selected_sso_organization, selected_sso_activation
         FROM ${codeSource}`,
        [issued.codeHash]
      );
      expect(code.rows).toEqual([
        {
          org_id: null,
          selected_sso_connection: proof.workosConnectionId,
          selected_sso_organization: proof.workosOrganizationId,
          selected_sso_activation: expect.any(String),
        },
      ]);
      const grant = await owner.query(
        `SELECT org_id, selected_sso_connection, selected_sso_organization, selected_sso_activation
         FROM uts.refresh_grants WHERE id = $1`,
        [issued.grantId]
      );
      expect(grant.rows).toEqual(code.rows);
      expect(
        await enforceGrants.refreshFirstParty({
          environment,
          grantId: issued.grantId,
          tokenHash: issued.tokenHash,
          clientId: 'kilo-cli',
          proof: proofOf(issued.jkt),
          scopes: null,
          resources: null,
        })
      ).toMatchObject({ outcome: 'issued', orgId: null });
    }
  );

  it.each(['authorization_code', 'device_code'] as const)(
    'persists and admits matching SSO proof for a third-party %s family under enforce',
    async flow => {
      const { domain, proof } = ssoDomain();
      const accountId = await insertAccountWithEmail(`employee@${domain}`);
      const session = await browserSession(accountId, proof);
      const clientId = `https://client.example.com/${randomUUID()}/client.json`;
      const redirectUri = 'https://client.example.com/callback';
      const scopes = ['kilo-mcp:catalog.read'];
      const thirdParty = identityStoreThirdParty(
        new IdentityStore(app),
        authorityFixture.orgs,
        authorityFixture.sso
      );
      await thirdParty.saveClient({
        clientId,
        metadata: {
          client_id: clientId,
          client_name: 'Example MCP client',
          redirect_uris: flow === 'authorization_code' ? [redirectUri] : [],
          grant_types:
            flow === 'authorization_code'
              ? [UTS_GRANT_TYPES.authorizationCode, UTS_GRANT_TYPES.refreshToken]
              : [UTS_GRANT_TYPES.deviceCode],
        },
        etag: '"v1"',
        cacheSeconds: 600,
        expectedFetchedAt: null,
      });
      const refreshTokenHash = sha256(token());
      const selection = { environment, clientId, refreshTokenHash, scopes: null, resources: null };
      let familyId: string;
      if (flow === 'authorization_code') {
        const consent = await thirdParty.grantConsent({
          environment,
          sessionTokenHash: session.hash,
          clientId,
          orgId: null,
          scopes,
        });
        if (consent.outcome !== 'granted')
          throw new Error(`expected consent, got ${consent.outcome}`);
        const codeHash = sha256(token());
        const codeChallenge = sha256(token()).toString('base64url');
        expect(
          await enforceGrants.issueCode({
            environment,
            codeHash,
            client: { kind: 'third_party', clientId, consentId: consent.consentId },
            accountId,
            browserSessionId: session.id,
            redirectUri,
            audiences: ['kilo-mcp'],
            scopes,
            orgId: null,
            codeChallenge,
            authTime: session.authTime,
            amr: session.amr,
          })
        ).toEqual({ outcome: 'issued', orgRole: null });
        familyId = randomUUID();
        expect(
          await enforceGrants.exchangeCode({
            ...selection,
            codeHash,
            redirectUri,
            codeChallenge,
            binding: { kind: 'third_party' },
            grantId: familyId,
          })
        ).toMatchObject({ outcome: 'issued', ssoOrganizationId: proof.workosOrganizationId });
      } else {
        const { code, deviceCodeId } = await approvedPersonalDeviceCode(
          enforceSignIn,
          session,
          clientId,
          scopes
        );
        familyId = deviceCodeId;
        expect(
          await enforceSignIn.exchangeDeviceCode({ ...selection, deviceCodeHash: sha256(code) })
        ).toMatchObject({ outcome: 'issued', ssoOrganizationId: proof.workosOrganizationId });
      }

      const family = await owner.query(
        `SELECT org_id, selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization
         FROM uts.third_party_grant_families WHERE id = $1`,
        [familyId]
      );
      expect(family.rows).toEqual([
        {
          org_id: null,
          selected_sso_browser_session_id: session.id,
          selected_sso_connection: proof.workosConnectionId,
          selected_sso_organization: proof.workosOrganizationId,
        },
      ]);
      expect(
        await enforceGrants.refreshThirdParty({
          environment,
          clientId,
          tokenHash: refreshTokenHash,
          newTokenHash: sha256(token()),
          scopes: null,
          resources: null,
        })
      ).toMatchObject({ outcome: 'issued', orgId: null, familyId });
    }
  );
});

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

  it.each(['missing', 'foreign'] as const)(
    'logs and allows %s proof under observe, refuses under enforce',
    async kind => {
      const { orgId, domain } = ssoDomain();
      const email = `employee@${domain}`;
      const accountId = await insertAccountWithEmail(email);
      const session =
        kind === 'foreign' ? await browserSession(accountId, ssoDomain().proof) : undefined;
      const fixture = await personalGrant(observeGrants, accountId, session);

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
          hasProof: kind === 'foreign',
          clientKind: 'first_party',
          orgId,
          grantRef: personalGrantRefOf(fixture.exchange.grantId),
        });
        expect(lines.join('\n')).not.toContain(email);
        expect(lines.join('\n')).not.toContain(accountId);
        expect(lines.join('\n')).not.toContain(fixture.exchange.grantId);

        expect(await enforceGrants.refreshFirstParty(refreshInput(fixture))).toEqual({
          outcome: 'invalid_grant',
        });
      } finally {
        warn.mockRestore();
      }
    }
  );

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
    resetObservePersonalDomainSsoCache();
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

  it('refuses to issue a personal code when the live connection does not verify the session proof', async () => {
    const { domain, proof } = ssoDomain();
    const accountId = await insertAccountWithEmail(`employee@${domain}`);
    const session = await browserSession(accountId, {
      ...proof,
      workosOrganizationId: `workos_${randomUUID()}`,
    });
    const codeHash = sha256(token());
    const challenge = sha256(token()).toString('base64url');
    const outcome = await observeGrants.issueCode({
      environment,
      codeHash,
      client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: randomBytes(32) },
      accountId,
      browserSessionId: session.id,
      redirectUri: 'http://127.0.0.1:4100/callback',
      audiences: ['gateway'],
      scopes: ['gateway:models.read'],
      orgId: null,
      codeChallenge: challenge,
      authTime: session.authTime,
      amr: session.amr,
    });
    expect(outcome).toEqual({ outcome: 'access_denied' });
    const stored = await owner.query(
      'SELECT selected_sso_connection FROM uts.authorization_codes WHERE code_hash = $1',
      [codeHash]
    );
    expect(stored.rows).toEqual([]);
  });

  it('refuses to issue a personal code when the SSO session has a connection but no organization', async () => {
    const { domain, proof } = ssoDomain();
    const accountId = await insertAccountWithEmail(`employee@${domain}`);
    const session = await browserSession(accountId, {
      workosConnectionId: proof.workosConnectionId,
      workosOrganizationId: null,
    });
    const codeHash = sha256(token());
    const challenge = sha256(token()).toString('base64url');
    const outcome = await observeGrants.issueCode({
      environment,
      codeHash,
      client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: randomBytes(32) },
      accountId,
      browserSessionId: session.id,
      redirectUri: 'http://127.0.0.1:4100/callback',
      audiences: ['gateway'],
      scopes: ['gateway:models.read'],
      orgId: null,
      codeChallenge: challenge,
      authTime: session.authTime,
      amr: session.amr,
    });
    expect(outcome).toEqual({ outcome: 'access_denied' });
    const stored = await owner.query(
      'SELECT selected_sso_connection FROM uts.authorization_codes WHERE code_hash = $1',
      [codeHash]
    );
    expect(stored.rows).toEqual([]);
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
    const { code: observedCode } = await approvedPersonalDeviceCode(
      observeSignIn,
      await browserSession(observedAccount)
    );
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
      ).toEqual({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'device_code',
        mode: 'observe',
        hasProof: false,
        clientKind: 'first_party',
        orgId,
        grantRef: personalGrantRefOf(observedGrantId),
      });
      expect(lines.join('\n')).not.toContain(observedGrantId);
    } finally {
      warn.mockRestore();
    }
    expect(
      (await owner.query('SELECT id FROM uts.refresh_grants WHERE id = $1', [observedGrantId])).rows
    ).toHaveLength(1);

    const enforcedAccount = await insertAccountWithEmail(`two@${domain}`);
    const { code: enforcedCode } = await approvedPersonalDeviceCode(
      observeSignIn,
      await browserSession(enforcedAccount)
    );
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

  it('reads the binding for a personal device code approved without a pre-read', async () => {
    const accountId = await insertAccountWithEmail(`user-${randomUUID()}@plain.example`);
    const { code } = await approvedPersonalDeviceCode(
      enforceSignIn,
      await browserSession(accountId)
    );
    const racing = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso, {
      freshOrgs: authorityFixture.orgs,
      personalDomainSsoMode: 'enforce',
    });
    const grantId = randomUUID();
    expect(await racing.exchangeDeviceCode(deviceExchangeInput(code, grantId))).toMatchObject({
      outcome: 'issued',
    });
  });

  it('stamps SSO provenance on personal PATs created from an SSO browser session and passes enforce lookup under uts_app', async () => {
    const { domain, proof } = ssoDomain();
    const accountId = await insertAccountWithEmail(`pat-sso@${domain}`);
    const session = await browserSession(accountId, proof);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET handle_hash = $2, handle_issued_at = now(), handle_auth_time = now(),
           handle_amr = ARRAY['sso']::uts.auth_method[], proven_auth_time = now()
       WHERE id = $1`,
      [session.id, sha256(token())]
    );
    const patClient = await db.connect('uts_pat_a');
    try {
      const accountStore = identityStoreAccount(
        new IdentityStore(app),
        authorityFixture.ports,
        undefined,
        { personalDomainSsoMode: 'enforce' }
      );
      const rawHash = sha256(token());
      const created = await accountStore.createPat({
        environment,
        accountId,
        grantId: session.id,
        kid: 'test-kid',
        orgId: null,
        name: 'SSO Personal PAT',
        tokenHash: rawHash,
        lastFour: 'Ab12',
        scope: 'gateway:models.read',
        lifetimeDays: 30,
      });
      expect(created.outcome).toBe('created');
      if (created.outcome === 'created') {
        expect(created.ssoOrg).toBe(proof.workosOrganizationId);
      }

      const patDb = new IdentityStore(patClient);
      const lookup = await lookupPatHash(
        rawHash.toString('hex'),
        async hash => {
          const row = await lookupPat(patDb, hash);
          if (row === null) return null;
          return {
            patId: row.pat_id,
            accountId: row.account_id,
            audience: row.audience,
            scope: row.scope,
            scopes: row.scopes,
            orgId: row.org_id,
            ssoOrg: row.sso_organization_id,
            ssoConnectionId: row.sso_connection_id,
            primaryEmail: row.primary_email,
            expiresAt: row.expires_at,
          };
        },
        10,
        undefined,
        Date.now(),
        undefined,
        authorityFixture.sso,
        {
          personalDomainSsoMode: 'enforce',
          primaryEmailLookup: async () => `pat-sso@${domain}`,
        }
      );
      expect(lookup.status).toBe('found');
    } finally {
      await patClient.end();
    }
  });

  it('stamps personal PAT SSO provenance from an active refresh grant and rejects forged or revoked provenance', async () => {
    const { domain, proof } = ssoDomain();
    const ssoOrganizationId = proof.workosOrganizationId;
    const ssoConnectionId = proof.workosConnectionId;
    if (ssoOrganizationId === null) throw new Error('expected SSO organization');
    const email = `pat-refresh-sso@${domain}`;
    const accountId = await insertAccountWithEmail(email);
    const session = await browserSession(accountId, proof);
    await owner.query('UPDATE uts.browser_sessions SET proven_auth_time = now() WHERE id = $1', [
      session.id,
    ]);
    const fixture = await personalGrant(enforceGrants, accountId, session);
    const grant = await owner.query<{ device_session_id: string }>(
      'SELECT device_session_id FROM uts.refresh_grants WHERE id = $1',
      [fixture.exchange.grantId]
    );
    const deviceSessionId = grant.rows[0].device_session_id;

    const patClient = await db.connect('uts_pat_a');
    try {
      const accountStore = identityStoreAccount(
        new IdentityStore(app),
        authorityFixture.ports,
        undefined,
        { personalDomainSsoMode: 'enforce' }
      );
      const rawHash = sha256(token());
      const created = await accountStore.createPat({
        environment,
        accountId,
        grantId: fixture.exchange.grantId,
        kid: 'test-kid',
        orgId: null,
        name: 'SSO Refresh Personal PAT',
        tokenHash: rawHash,
        lastFour: 'Ab12',
        scope: 'gateway:models.read',
        lifetimeDays: 30,
      });
      expect(created.outcome).toBe('created');
      if (created.outcome === 'created') {
        expect(created.ssoOrg).toBe(proof.workosOrganizationId);
        const persisted = await owner.query(
          `SELECT p.org_id, p.sso_organization_id, p.sso_connection_id,
                  g.browser_session_id, g.device_session_id
           FROM uts.personal_access_tokens AS p
           JOIN uts.gate_passes AS g ON g.id = p.gate_pass_id
           WHERE p.id = $1`,
          [created.id]
        );
        expect(persisted.rows).toEqual([
          {
            org_id: null,
            sso_organization_id: proof.workosOrganizationId,
            sso_connection_id: proof.workosConnectionId,
            browser_session_id: null,
            device_session_id: deviceSessionId,
          },
        ]);
      }

      const patDb = new IdentityStore(patClient);
      const lookup = await lookupPatHash(
        rawHash.toString('hex'),
        async hash => {
          const row = await lookupPat(patDb, hash);
          if (row === null) return null;
          return {
            patId: row.pat_id,
            accountId: row.account_id,
            audience: row.audience,
            scope: row.scope,
            scopes: row.scopes,
            orgId: row.org_id,
            ssoOrg: row.sso_organization_id,
            ssoConnectionId: row.sso_connection_id,
            primaryEmail: row.primary_email,
            expiresAt: row.expires_at,
          };
        },
        10,
        undefined,
        Date.now(),
        undefined,
        authorityFixture.sso,
        {
          personalDomainSsoMode: 'enforce',
          primaryEmailLookup: async () => email,
        }
      );
      expect(lookup.status).toBe('found');
    } finally {
      await patClient.end();
    }

    const insertWithProvenance = async (input: {
      ownerAccountId: string;
      passDeviceSessionId: string;
      ssoOrganizationId: string;
      ssoConnectionId: string;
    }) => {
      await app.query('BEGIN');
      try {
        const pass = await app.query<{ id: string }>(
          `INSERT INTO uts.gate_passes (account_id, device_session_id, tier, action,
             satisfied_by, expires_at, status, consumed_at)
           VALUES ($1, $2, 'b', 'pat_create', '{recent_sign_in}', now() + interval '10 minutes',
             'consumed', now())
           RETURNING id`,
          [input.ownerAccountId, input.passDeviceSessionId]
        );
        await app.query(
          `INSERT INTO uts.personal_access_tokens
             (account_id, name, token_hash, last_four, audience, scope, scopes, org_id,
              sso_organization_id, sso_connection_id, gate_pass_id, expires_at)
           VALUES ($1, 'forged-sso', $2, 'abcd', 'kilo-gateway', 'kilo-gateway:inference',
             '{kilo-gateway:inference}', NULL, $3, $4, $5, now() + interval '30 days')`,
          [
            input.ownerAccountId,
            randomBytes(32),
            input.ssoOrganizationId,
            input.ssoConnectionId,
            pass.rows[0].id,
          ]
        );
        await app.query('COMMIT');
      } catch (error) {
        await app.query('ROLLBACK');
        throw error;
      }
    };
    const expectProvenanceRejected = (input: Parameters<typeof insertWithProvenance>[0]) =>
      expect(insertWithProvenance(input)).rejects.toMatchObject({
        code: '23514',
        message: 'PAT SSO provenance must match the gate pass session',
      });

    await expectProvenanceRejected({
      ownerAccountId: accountId,
      passDeviceSessionId: deviceSessionId,
      ssoOrganizationId: `workos_${randomUUID()}`,
      ssoConnectionId,
    });

    await expectProvenanceRejected({
      ownerAccountId: accountId,
      passDeviceSessionId: deviceSessionId,
      ssoOrganizationId,
      ssoConnectionId: `conn_${randomUUID()}`,
    });

    const otherDeviceSessionId = await insertDeviceSession(owner, accountId);
    await expectProvenanceRejected({
      ownerAccountId: accountId,
      passDeviceSessionId: otherDeviceSessionId,
      ssoOrganizationId,
      ssoConnectionId,
    });

    const otherAccountId = await insertAccountWithEmail(`other-${randomUUID()}@${domain}`);
    const otherSession = await browserSession(otherAccountId, proof);
    await owner.query('UPDATE uts.browser_sessions SET proven_auth_time = now() WHERE id = $1', [
      otherSession.id,
    ]);
    const otherFixture = await personalGrant(enforceGrants, otherAccountId, otherSession);
    // Keep the other account's active SSO grant on the pass owner's device session so the fresh
    // gate passes and only the refresh-grant account predicate rejects the provenance.
    const crossAccountDeviceSessionId = await insertDeviceSession(owner, accountId);
    await owner.query('UPDATE uts.refresh_grants SET device_session_id = $2 WHERE id = $1', [
      otherFixture.exchange.grantId,
      crossAccountDeviceSessionId,
    ]);
    await expectProvenanceRejected({
      ownerAccountId: accountId,
      passDeviceSessionId: crossAccountDeviceSessionId,
      ssoOrganizationId,
      ssoConnectionId,
    });

    await owner.query(
      `UPDATE uts.refresh_grants
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [fixture.exchange.grantId]
    );
    await expectProvenanceRejected({
      ownerAccountId: accountId,
      passDeviceSessionId: deviceSessionId,
      ssoOrganizationId,
      ssoConnectionId,
    });
  });
});
