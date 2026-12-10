import {
  UTS_EXCHANGE_POLICY,
  type UtsOrgsListResponse,
  type UtsSsoResolveResponse,
  type WorkGrantExchangeRule,
} from '@kilocode/uts-contracts';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { identityStoreWebSessions } from '../../src/bff/store';
import { IdentityStore } from '../../src/db/client';
import { identityStoreGrants } from '../../src/grants/store';
import { identityStoreSandboxGrants } from '../../src/sandbox/store';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { identityStoreTickets } from '../../src/tickets/store';
import { identityStoreWorkflowGrants } from '../../src/workflow-grants/store';
import { workSources } from '../../src/workflow-grants/work-source-store';
import { insertAccount, randomHash, TestDatabase } from './harness';

/**
 * Every live path against the live authority ports, in a database with no organization mirror at
 * all: `org_memberships`, `org_sso_policies`, `sso_connections`, `sso_domains`,
 * `web_organization_authority_holds`, `web_organization_authority_domains` and
 * `absent_membership_receipts` are dropped, so every test that passes here proves the path reads
 * Web instead. The ports answer from this test's own values, and the last test asserts the seven
 * tables do not exist.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

const DROPPED_MIRRORS = [
  'org_memberships',
  'org_sso_policies',
  'sso_connections',
  'sso_domains',
  'web_organization_authority_holds',
  'web_organization_authority_domains',
  'absent_membership_receipts',
] as const;

/** The dropped mirror tables this database still has, which must be none. */
async function presentMirrors() {
  const { rows } = await owner.query<{ table_name: string }>(
    `SELECT table_name::text AS table_name FROM information_schema.tables
     WHERE table_schema = 'uts' AND table_name = ANY ($1::text[])
     ORDER BY table_name`,
    [DROPPED_MIRRORS]
  );
  return rows.map(row => row.table_name);
}

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  expect(await presentMirrors()).toEqual([]);
});
afterAll(() => db.drop());

const environment = 'development';
const ORG = randomUUID();
const CONNECTION = `conn_${randomUUID()}`;
const WORKOS_ORGANIZATION = `org_${randomUUID()}`;
/** Another organization's WorkOS organization: its IdP must never stand in for this one. */
const FOREIGN_WORKOS_ORGANIZATION = `org_${randomUUID()}`;
/** A registry scope only owner, admin and billing managers hold. */
const ADMIN_SCOPE = 'git-token-service:bitbucket.code-review.pull-request';
const PROFILE_SCOPE = 'kilo-api:profile.read';
const WEBHOOK_SCOPE = 'cloud-agent-next:webhook.org-bot.execute';

type Member = { role: 'owner' | 'admin' | 'member'; enforcement: 'off' | 'required' };

/**
 * The ports a test hands the store, built from its own values: the directory answers the one
 * organization the check names, and the authority answers the organization and connection that
 * serve it. `member` null means the account holds no membership.
 */
function portsOf(
  member: Member | null,
  options: { workosOrganizationId?: string } = {}
): AuthorityPorts {
  const workosOrganizationId = options.workosOrganizationId ?? WORKOS_ORGANIZATION;
  return {
    orgs: async input =>
      input.appOrganizationId !== undefined && input.appOrganizationId !== ORG
        ? ({ outcome: 'ok', organizations: [] } satisfies UtsOrgsListResponse)
        : ({
            outcome: 'ok',
            organizations:
              member === null
                ? []
                : [
                    {
                      id: ORG,
                      name: 'Acme',
                      role: member.role,
                      ssoEnforcement: member.enforcement,
                    },
                  ],
          } satisfies UtsOrgsListResponse),
    sso: async input =>
      (input.kind === 'organization' && input.appOrganizationId !== ORG) ||
      (input.kind === 'connection' && input.workosConnectionId !== CONNECTION)
        ? ({ outcome: 'not_found' } satisfies UtsSsoResolveResponse)
        : ({
            outcome: 'ok',
            appOrganizationId: ORG,
            orgName: 'Acme',
            workosOrganizationId,
            workosConnectionIds: [CONNECTION],
            workosConnectionId: CONNECTION,
            verifiedDomains: ['acme.example'],
            enforcement: member?.enforcement ?? 'off',
          } satisfies UtsSsoResolveResponse),
  };
}

/** Ports that cannot tell: every gated statement must refuse rather than fail open. */
const downPorts: AuthorityPorts = {
  orgs: async () => ({ outcome: 'retry' }),
  sso: async () => ({ outcome: 'retry' }),
};

/** The exchange rule the Webhook ingest workload is published for. */
function webhookRule(): WorkGrantExchangeRule {
  const rule = UTS_EXCHANGE_POLICY['cloudflare-webhook-agent-ingest']?.find(
    entry => entry.source === 'installation' && entry.targetScope === WEBHOOK_SCOPE
  );
  if (rule === undefined || rule.source === 'access_token')
    throw new Error(`Missing exchange rule for ${WEBHOOK_SCOPE}`);
  return rule;
}

/**
 * Ports whose directory admits the caller as owner but answers the Webhook bot separately: the
 * organization lists it in `botRole`, or not at all when that is null.
 */
function webhookPorts(botRole: Member['role'] | null): AuthorityPorts {
  const base = portsOf({ role: 'owner', enforcement: 'off' });
  const bot = `bot-webhook-${ORG}`;
  return {
    sso: base.sso,
    orgs: async input =>
      input.appUserId === bot
        ? ({
            outcome: 'ok',
            organizations:
              botRole === null
                ? []
                : [{ id: ORG, name: 'Acme', role: botRole, ssoEnforcement: 'off' }],
          } satisfies UtsOrgsListResponse)
        : base.orgs(input),
  };
}

function storesOf(ports: AuthorityPorts) {
  const identity = new IdentityStore(app);
  return {
    grants: identityStoreGrants(identity, ports),
    sessions: identityStoreWebSessions(identity, ports),
    tickets: identityStoreTickets(identity, ports),
    sandbox: identityStoreSandboxGrants(identity, ports, environment),
    workflow: identityStoreWorkflowGrants(identity, ports),
  };
}

const assertion = () => ({
  jkt: randomHash(),
  jti: randomUUID(),
  expiresAt: new Date(Date.now() + 300_000),
});

/** A browser session with a live handle, and the SSO proof the session signed in through. */
async function browserSession(
  accountId: string,
  proof: { connection: string; organization: string } | null
) {
  const handle = randomBytes(32);
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions
      (account_id, auth_time, amr, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
       sso_connection_id, sso_organization_id, expires_at, idle_expires_at)
     VALUES ($1, now(), '{passkey,sso}', $2, now(), now(), '{passkey,sso}', $3, $4,
       now() + interval '20 minutes', now() + interval '20 minutes')
     RETURNING id`,
    [accountId, handle, proof?.connection ?? null, proof?.organization ?? null]
  );
  return { id: rows[0].id, handle };
}

/** A first-party refresh grant bound to the organization through the SSO proof it stores. */
async function refreshGrant(
  accountId: string,
  deviceSessionId: string,
  proof: { connection: string; organization: string }
) {
  const token = randomBytes(32);
  const jkt = randomHash();
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.refresh_grants
      (account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
       allowed_scopes, org_id, idle_expires_at, expires_at, selected_sso_connection,
       selected_sso_organization, selected_sso_activation)
     VALUES ($1, $2, 'kilo-cli', 'desktop', $3, $4, array[$5]::text[], $6,
       now() + interval '1 hour', now() + interval '30 days', $7, $8, gen_random_uuid())
     RETURNING id`,
    [
      accountId,
      deviceSessionId,
      token,
      jkt,
      PROFILE_SCOPE,
      ORG,
      proof.connection,
      proof.organization,
    ]
  );
  return { id: rows[0].id, token, jkt };
}

it('refreshes an organization-bound grant from the live authority, and refuses another organization', async () => {
  const accountId = await insertAccount(owner);
  const device = await owner.query<{ id: string }>(
    `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
     VALUES ($1, 'desktop', 'empty-mirror', 'linux', now(), '{passkey}') RETURNING id`,
    [accountId]
  );
  const grant = await refreshGrant(accountId, device.rows[0].id, {
    connection: CONNECTION,
    organization: WORKOS_ORGANIZATION,
  });
  const refresh = (ports: AuthorityPorts) =>
    storesOf(ports).grants.refreshFirstParty({
      environment,
      tokenHash: grant.token,
      grantId: grant.id,
      clientId: 'kilo-cli',
      proof: { jkt: grant.jkt, jti: randomUUID() },
      scopes: [PROFILE_SCOPE],
      resources: null,
    });

  // Org A's WorkOS organization must never satisfy Org B's required policy.
  expect(
    await refresh(
      portsOf(
        { role: 'owner', enforcement: 'required' },
        { workosOrganizationId: FOREIGN_WORKOS_ORGANIZATION }
      )
    )
  ).toEqual({ outcome: 'invalid_grant' });
  // A live read that fails refuses; it never falls back to a stale membership or an absent proof.
  await expect(refresh(downPorts)).rejects.toMatchObject({ failure: 'retryable' });
  // The organization's own live authority admits the stored proof.
  const issued = await refresh(portsOf({ role: 'owner', enforcement: 'required' }));
  expect(issued.outcome).toBe('issued');
  if (issued.outcome === 'issued') expect(issued.orgId).toBe(ORG);
});

it('retries a required organization whose live authority cannot be resolved, rather than denying it', async () => {
  const accountId = await insertAccount(owner);
  const device = await owner.query<{ id: string }>(
    `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
     VALUES ($1, 'desktop', 'empty-mirror', 'linux', now(), '{passkey}') RETURNING id`,
    [accountId]
  );
  const grant = await refreshGrant(accountId, device.rows[0].id, {
    connection: CONNECTION,
    organization: WORKOS_ORGANIZATION,
  });
  const base = portsOf({ role: 'owner', enforcement: 'required' });
  const refresh = (ports: AuthorityPorts) =>
    storesOf(ports).grants.refreshFirstParty({
      environment,
      tokenHash: grant.token,
      grantId: grant.id,
      clientId: 'kilo-cli',
      proof: { jkt: grant.jkt, jti: randomUUID() },
      scopes: [PROFILE_SCOPE],
      resources: null,
    });
  // The membership answers, but the required policy's authority does not: the grant retries
  // instead of reading the failed read as a denial.
  await expect(
    refresh({ orgs: base.orgs, sso: async () => ({ outcome: 'retry' }) })
  ).rejects.toMatchObject({ failure: 'retryable' });
  expect(await refresh(base)).toMatchObject({ outcome: 'issued', orgId: ORG });
});

it('mints an organization-bound browser token from the live role, and refuses a role it does not hold', async () => {
  const accountId = await insertAccount(owner);
  const session = await browserSession(accountId, {
    connection: CONNECTION,
    organization: WORKOS_ORGANIZATION,
  });
  const mint = (ports: AuthorityPorts, scope = ADMIN_SCOPE) =>
    storesOf(ports).sessions.mint({
      environment,
      handleHash: session.handle,
      assertion: assertion(),
      scope,
      stepUp: false,
      orgId: ORG,
    });

  // A plain member cannot mint an owner/admin scope.
  expect(await mint(portsOf({ role: 'member', enforcement: 'off' }))).toEqual({
    outcome: 'org_denied',
  });
  // An account the directory does not list in the organization cannot either.
  expect(await mint(portsOf(null))).toEqual({ outcome: 'org_denied' });
  // Org A's WorkOS organization cannot stand in for this one, even for an owner.
  expect(
    await mint(
      portsOf(
        { role: 'owner', enforcement: 'required' },
        { workosOrganizationId: FOREIGN_WORKOS_ORGANIZATION }
      )
    )
  ).toEqual({ outcome: 'org_denied' });
  // The live owner of the organization mints it, with the role the live answer names.
  const minted = await mint(portsOf({ role: 'owner', enforcement: 'required' }));
  expect(minted.outcome).toBe('issued');
  if (minted.outcome === 'issued') {
    expect(minted.orgRole).toBe('owner');
    expect(minted.orgId).toBe(ORG);
  }
  // The member still mints the any-member profile scope of the same organization.
  expect((await mint(portsOf({ role: 'member', enforcement: 'off' }), PROFILE_SCOPE)).outcome).toBe(
    'issued'
  );
  // An outage refuses the mint instead of granting it.
  await expect(mint(downPorts)).rejects.toMatchObject({ failure: 'retryable' });
});

it('issues and redeems tickets from the live organization, and refuses another organization', async () => {
  const accountId = await insertAccount(owner);
  const session = await browserSession(accountId, {
    connection: CONNECTION,
    organization: WORKOS_ORGANIZATION,
  });
  const ticket = async (ports: AuthorityPorts) => {
    const hash = randomHash();
    const issued = await storesOf(ports).sessions.issueTicket({
      environment,
      handleHash: session.handle,
      assertion: assertion(),
      ticketHash: hash,
      purpose: 'preview',
      audience: 'cloud-agent-preview',
      resource: null,
      scope: PROFILE_SCOPE,
      orgId: ORG,
    });
    expect(issued).toMatchObject({ outcome: 'issued' });
    return {
      redeem: (as: AuthorityPorts) =>
        storesOf(as).tickets.redeem(environment, hash, 'cloud-agent-preview', 'preview', null),
    };
  };

  const own = await ticket(portsOf({ role: 'member', enforcement: 'off' }));
  expect(await own.redeem(portsOf({ role: 'member', enforcement: 'off' }))).toMatchObject({
    outcome: 'redeemed',
    orgId: ORG,
  });
  // An organization-bound ticket is spent: a second redemption is an unknown ticket.
  expect(await own.redeem(portsOf({ role: 'member', enforcement: 'off' }))).toEqual({
    outcome: 'unknown',
  });
  const foreign = await ticket(portsOf({ role: 'member', enforcement: 'off' }));
  expect(
    await foreign.redeem(
      portsOf(
        { role: 'member', enforcement: 'required' },
        { workosOrganizationId: FOREIGN_WORKOS_ORGANIZATION }
      )
    )
  ).toEqual({ outcome: 'unknown' });
});

it('issues a sandbox grant from the live membership and refuses a non-member', async () => {
  const accountId = await insertAccount(owner);
  const issue = (ports: AuthorityPorts) =>
    storesOf(ports).sandbox.issue({
      accountId,
      orgId: ORG,
      sessionId: `ses_${randomUUID()}:0`,
      authorizationId: randomUUID(),
      allocationId: randomUUID(),
      scopes: [PROFILE_SCOPE],
      ttlSeconds: 1800,
      requestedAt: new Date(),
    });

  expect(await issue(portsOf({ role: 'member', enforcement: 'off' }))).toMatchObject({
    outcome: 'issued',
  });
  expect(await issue(portsOf(null))).toEqual({ outcome: 'membership_denied' });
  await expect(issue(downPorts)).rejects.toMatchObject({ failure: 'retryable' });
});

it('creates a workflow grant for the live owner and refuses a member or a non-member', async () => {
  const accountId = await insertAccount(owner);
  const session = await browserSession(accountId, {
    connection: CONNECTION,
    organization: WORKOS_ORGANIZATION,
  });
  const create = (ports: AuthorityPorts) =>
    storesOf(ports).workflow.create({
      environment,
      handleHash: session.handle,
      assertion: assertion(),
      purpose: 'bitbucket-code-review',
      requestingWorkload: 'web',
      scopes: [ADMIN_SCOPE],
      orgId: ORG,
    });

  expect(await create(portsOf({ role: 'owner', enforcement: 'off' }))).toMatchObject({
    outcome: 'created',
  });
  expect(await create(portsOf(null))).toEqual({ outcome: 'org_denied' });
  expect(await create(portsOf({ role: 'member', enforcement: 'off' }))).toEqual({
    outcome: 'org_denied',
  });
});

it('creates and exchanges a Webhook bot work source from the live membership, and refuses a bot the organization does not admit', async () => {
  const authorizer = await insertAccount(owner);
  const session = await browserSession(authorizer, {
    connection: CONNECTION,
    organization: WORKOS_ORGANIZATION,
  });
  const bot = `bot-webhook-${ORG}`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    bot,
    `${bot}@example.test`,
  ]);
  const work = (ports: AuthorityPorts) =>
    workSources(db.url('uts_app_a'), { waitUntil: () => undefined }, ports);
  const create = (ports: AuthorityPorts) =>
    work(ports).create({
      environment,
      handleHash: session.handle,
      assertion: assertion(),
      purpose: 'webhook-trigger',
      requestingWorkload: 'cloudflare-webhook-agent-ingest',
      scopes: [WEBHOOK_SCOPE],
      orgId: ORG,
      source: 'installation',
      subjectAudience: 'webhook-agent-ingest',
      target: `org/${ORG}/trigger`,
      principal: 'webhook_bot',
    });

  // The live directory must list the bot in the organization in a role the source may act on.
  expect(await create(webhookPorts(null))).toEqual({ outcome: 'org_denied' });
  expect(await create(webhookPorts('admin'))).toEqual({ outcome: 'org_denied' });
  const created = await create(webhookPorts('member'));
  expect(created.outcome).toBe('created');
  if (created.outcome !== 'created') throw new Error('Missing Webhook bot grant');
  const exchange = (ports: AuthorityPorts) =>
    work(ports).exchange({
      environment,
      grantId: created.grantId,
      actor: 'cloudflare-webhook-agent-ingest',
      rule: webhookRule(),
      target: `org/${ORG}/trigger`,
      resolvedSubject: null,
      linkValidated: false,
    });

  // The exchange rechecks the bot's live membership rather than trusting the enrolled row.
  expect(await exchange(webhookPorts(null))).toEqual({ outcome: 'invalid_grant' });
  expect(await exchange(webhookPorts('admin'))).toEqual({ outcome: 'invalid_grant' });
  expect(await exchange(webhookPorts('member'))).toMatchObject({
    outcome: 'issued',
    subject_id: bot,
    org_id: ORG,
  });
});

it('signs in and issues an organization-bound code for a WorkOS connection no mirror row serves', async () => {
  const ports = portsOf({ role: 'owner', enforcement: 'required' });
  const provider = identityStoreProviderSignIn(new IdentityStore(app), ports.sso, {
    orgs: ports.orgs,
  });
  const stateHash = randomBytes(32);
  const binderHash = randomBytes(32);
  expect(
    await provider.startFlow({
      environment,
      provider: 'workos',
      stateHash,
      binderHash,
      intent: { kind: 'sign_in' },
      ssoDomain: null,
      ssoConnectionId: CONNECTION,
      ssoConfirmed: null,
      returnTo: '/authorize?client_id=kilo-cli',
    })
  ).toEqual({ outcome: 'started', workosConnectionId: CONNECTION });
  // Nothing pins a marker on the flow, so it carries none.
  expect(
    (
      await owner.query(
        'SELECT selected_sso_activation FROM uts.sign_in_flows WHERE state_hash = $1',
        [stateHash]
      )
    ).rows
  ).toEqual([{ selected_sso_activation: null }]);
  const accountId = await insertAccount(owner);
  const subject = randomUUID();
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
     VALUES ($1, 'workos', $2, $3)`,
    [accountId, subject, CONNECTION]
  );
  const sessionToken = randomBytes(32);
  expect(
    await provider.completeFlow({
      environment,
      provider: 'workos',
      stateHash,
      binderHash,
      identity: {
        subject,
        email: 'owner@acme.example',
        emailProven: false,
        workosConnectionId: CONNECTION,
        workosOrganizationId: WORKOS_ORGANIZATION,
      },
      sessionTokenHash: sessionToken,
      network: {
        userAgent: 'empty mirror',
        clientIp: '192.0.2.10',
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    })
  ).toMatchObject({ outcome: 'signed_in' });
  const [session] = (
    await owner.query<{ id: string; auth_time: Date; selected_sso_activation: string | null }>(
      'SELECT id, auth_time, selected_sso_activation FROM uts.browser_sessions WHERE token_hash = $1',
      [sessionToken]
    )
  ).rows;
  // The sign-in records the connection and organization but no pinned marker.
  expect(session.selected_sso_activation).toBeNull();
  // The org-bound code derives its own marker from the session, and the exchange re-checks it.
  const codeHash = randomBytes(32);
  const verifier = randomBytes(32).toString('base64url');
  const jkt = randomHash();
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  expect(
    await storesOf(ports).grants.issueCode({
      environment,
      codeHash,
      client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: jkt },
      accountId,
      browserSessionId: session.id,
      redirectUri: 'http://127.0.0.1:4100/callback',
      audiences: ['kilo-api'],
      scopes: [PROFILE_SCOPE],
      orgId: ORG,
      codeChallenge: challenge,
      authTime: new Date(session.auth_time),
      amr: ['sso'],
    })
  ).toMatchObject({ outcome: 'issued', orgRole: 'owner' });
  const refreshTokenHash = randomBytes(32);
  const exchanged = await storesOf(ports).grants.exchangeCode({
    environment,
    codeHash,
    clientId: 'kilo-cli',
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: challenge,
    binding: {
      kind: 'first_party',
      proof: { jkt, jti: randomUUID() },
      clientClass: 'desktop',
      device: {
        label: 'Kilo CLI',
        platform: 'linux',
        clientIp: '192.0.2.10',
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    },
    grantId: randomUUID(),
    refreshTokenHash,
    scopes: null,
    resources: null,
  });
  expect(exchanged).toMatchObject({ outcome: 'issued', orgId: ORG });
});

it('carries no organization mirror table at all', async () => {
  expect(await presentMirrors()).toEqual([]);
});
