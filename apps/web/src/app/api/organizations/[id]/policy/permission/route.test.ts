const mockVerifierState = jest.fn();
const mockReplicaAllowsMembership = jest.fn<boolean | undefined, []>();
const mockAuthorityTransport = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/kilo-api-uts-transport'),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

jest.mock('@kilocode/worker-utils/organization-membership', () => {
  const actual = jest.requireActual<typeof OrganizationMembership>(
    '@kilocode/worker-utils/organization-membership'
  );
  return {
    ...actual,
    hasEffectiveOrganizationAccess: async (
      ...args: Parameters<typeof actual.hasEffectiveOrganizationAccess>
    ) => mockReplicaAllowsMembership() ?? actual.hasEffectiveOrganizationAccess(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-transport', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-authority-transport'),
  webAuthorityTransportConfig: () => mockAuthorityTransport() ?? null,
}));

import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import type * as OrganizationMembership from '@kilocode/worker-utils/organization-membership';
import { GET as getProfile } from '@/app/api/profile/route';
import { GET as getResourceMetadata } from '@/app/.well-known/oauth-protected-resource/route';
import {
  ai_gateway_config,
  kilocode_users,
  organization_default_policy_links,
  organization_group_memberships,
  organization_group_policy_links,
  organization_groups,
  organization_memberships,
  organization_named_policies,
  organization_sso_domains,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import {
  createNamedOrganizationPolicy,
  setNamedOrganizationPolicyLink,
  updateNamedOrganizationPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { setOrganizationGroupMembers } from '@kilocode/web-shared/lib/organizations/organization-groups';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { KILO_API_UTS_SCOPES, UTS_ENDPOINTS, utsScopeEntry } from '@kilocode/uts-contracts';
import { httpJwksSource } from '@kilocode/verify';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { z } from 'zod';
import { GET } from './route';

let owner: User;
let member: User;
let organizationId: string;
const userIds: string[] = [];
const organizationIds: string[] = [];
let originalGatewayConfig: Record<string, unknown> | null | undefined;

async function createUser(): Promise<User> {
  const account = await insertTestUser({
    id: `oauth/${crypto.randomUUID()}`,
    api_token_pepper: crypto.randomUUID(),
  });
  userIds.push(account.id);
  return account;
}

async function createOrganization(plan: 'teams' | 'enterprise' = 'enterprise'): Promise<string> {
  const [organization] = await db
    .insert(organizations)
    .values({ name: 'Permission policy route', plan })
    .returning({ id: organizations.id });
  organizationIds.push(organization.id);
  return organization.id;
}

async function addMember(account: User, id: string, role: 'member' | 'owner' = 'member') {
  await db.insert(organization_memberships).values({
    organization_id: id,
    kilo_user_id: account.id,
    role,
  });
}

async function requireOrganizationSso(id: string, domain: string) {
  await db.insert(organization_sso_domains).values({
    organization_id: id,
    domain,
  });
}

async function setAllowlist(ids: string[] = [organizationId]) {
  const existing = await db.query.ai_gateway_config.findFirst({
    where: eq(ai_gateway_config.id, 1),
    columns: { config: true },
  });
  if (originalGatewayConfig === undefined) originalGatewayConfig = existing?.config ?? null;
  const config = { organization_features: { org_permission_policy: ids } };
  await db
    .insert(ai_gateway_config)
    .values({ id: 1, config })
    .onConflictDoUpdate({ target: ai_gateway_config.id, set: { config } });
}

function adminAccess(id: string) {
  return { organizationId: id, actor: { id: owner.id, isBrowserSession: true } };
}

async function seed(
  kind: 'agent_permissions' | 'client_configuration',
  name: string,
  document: unknown,
  id = organizationId,
  restrictToOrganization?: boolean
) {
  const { result } = await createNamedOrganizationPolicy(adminAccess(id), {
    kind,
    name,
    document,
    restrictToOrganization,
  });
  return result.id;
}

async function seedLegacy(
  kind: 'agent_permissions' | 'client_configuration',
  name: string,
  document: unknown,
  id = organizationId,
  restrictToOrganization = false
) {
  const [policy] = await db
    .insert(organization_named_policies)
    .values({
      organization_id: id,
      kind,
      name,
      document,
      schema_version: 1,
      restrict_to_organization: restrictToOrganization,
    })
    .returning({ id: organization_named_policies.id });
  return policy.id;
}

async function linkStored(
  scope: { type: 'default' } | { type: 'group'; groupId: string },
  kind: 'agent_permissions' | 'client_configuration',
  policyId: string,
  id = organizationId
) {
  if (scope.type === 'default') {
    await db
      .insert(organization_default_policy_links)
      .values({ organization_id: id, kind, policy_id: policyId });
    return;
  }
  await db.insert(organization_group_policy_links).values({
    organization_id: id,
    group_id: scope.groupId,
    kind,
    policy_id: policyId,
  });
}

async function link(
  scope: { type: 'default' } | { type: 'group'; groupId: string },
  kind: 'agent_permissions' | 'client_configuration',
  policyId: string | null,
  id = organizationId
) {
  await setNamedOrganizationPolicyLink(adminAccess(id), { scope, kind, policyId });
}

beforeEach(async () => {
  // Discovery now runs on every bearer 401 (no mode gate): an unconfigured verifier is the
  // neutral state for tests that do not exercise UTS.
  mockVerifierState.mockReturnValue({ status: 'unconfigured', reason: 'test' });
  owner = await createUser();
  member = await createUser();
  organizationId = await createOrganization();
  await addMember(owner, organizationId, 'owner');
  await addMember(member, organizationId);
});

afterEach(async () => {
  jest.restoreAllMocks();
  if (originalGatewayConfig === null) {
    await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
  } else if (originalGatewayConfig !== undefined) {
    await db
      .insert(ai_gateway_config)
      .values({ id: 1, config: originalGatewayConfig })
      .onConflictDoUpdate({ target: ai_gateway_config.id, set: { config: originalGatewayConfig } });
  }
  originalGatewayConfig = undefined;
  await db
    .update(organizations)
    .set({ parent_organization_id: null })
    .where(inArray(organizations.parent_organization_id, organizationIds));
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.organization_id, organizationIds));
  for (const id of organizationIds.reverse()) {
    await db.delete(organizations).where(eq(organizations.id, id));
  }
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  organizationIds.length = 0;
  userIds.length = 0;
});

function request(
  options: { token?: string; tag?: string; query?: string; id?: string; headers?: HeadersInit } = {}
) {
  const { id = organizationId, token, tag, query = '' } = options;
  const headers = new Headers(options.headers);
  if (token !== undefined) headers.set('Authorization', `Bearer ${token}`);
  if (tag !== undefined) headers.set('If-None-Match', tag);
  return GET(
    new NextRequest(`https://example.test/api/organizations/${id}/policy/permission${query}`, {
      headers,
    }),
    { params: Promise.resolve({ id }) }
  );
}

function requireTag(response: Response): string {
  const tag = response.headers.get('ETag');
  if (!tag) throw new Error(`Missing ETag on ${response.status} response`);
  return tag;
}

function accountToken(account: User, organizationId?: string): Promise<string> {
  return generateApiToken(account, organizationId ? { organizationId } : undefined, {
    expiresIn: TOKEN_EXPIRY.thirtyDays,
  });
}

describe('organization permission policy with UTS', () => {
  const scope = 'kilo-api:permission-policy.read';
  const revokedSession = 'revoked-policy-session';
  let fixture: Awaited<ReturnType<typeof createUtsFixture>>;

  beforeAll(async () => {
    fixture = await createUtsFixture([], (audience, requestedScope) => {
      const entry = utsScopeEntry(requestedScope);
      return entry?.audience === audience ? entry : null;
    });
  });

  beforeEach(() => {
    const list = emptyRevocationList();
    list.revoked_sids.push(revokedSession);
    mockVerifierState.mockReturnValue({
      status: 'ready',
      issuer: UTS_FIXTURE_ISSUER,
      resource: UTS_FIXTURE_RESOURCE,
      verifier: createKiloApiUserVerifier(fixture.transport({ list, available: true })),
      prewarmFeedToken: () => {},
    });
  });

  afterEach(() => {
    mockVerifierState.mockReset();
  });

  function tokenFor(claims: Record<string, unknown> = {}) {
    return fixture.token({
      sub: member.id,
      org: organizationId,
      scope,
      sid: 'policy-session',
      ...claims,
    });
  }

  test('admits a UTS token and the legacy bearer, and advertises the scope', async () => {
    const token = await tokenFor();
    expect((await request({ token })).status).toBe(200);
    expect((await request({ token: await accountToken(member) })).status).toBe(200);
    expect(mockVerifierState).toHaveBeenCalled();
    const anonymous = await request();
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('WWW-Authenticate')).toBe(
      `Bearer resource_metadata="${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource"`
    );
    expect((await (await getResourceMetadata()).json()).scopes_supported).toContain(scope);
  });

  test('advertises UTS to requests without credentials and refuses a revoked session', async () => {
    const discovery = await request();
    expect(discovery.status).toBe(401);
    expect(discovery.headers.get('WWW-Authenticate')).toBe(
      `Bearer resource_metadata="${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource"`
    );
    const refused = await request({ token: await tokenFor({ sid: revokedSession }) });
    expect(refused.status).toBe(401);
    expect(refused.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
  });

  test('returns the same OS-specific representation and conditional response as the legacy bearer', async () => {
    await setAllowlist();
    const policy = await seed('agent_permissions', 'Browser access', {
      tools: { browser_open: 'ask' },
      by_os: { windows: { tools: { browser_open: 'deny' } } },
    });
    await link({ type: 'default' }, 'agent_permissions', policy);
    const token = await tokenFor();
    const query = '?os=windows';
    const legacy = await request({ token: await accountToken(member), query });
    mockReplicaAllowsMembership.mockReturnValue(false);
    let response: Response;
    try {
      response = await request({ token, query });
    } finally {
      mockReplicaAllowsMembership.mockReset();
    }
    expect(legacy.status).toBe(200);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(
      'application/vnd.kilo.permission-policy+json'
    );
    const body = await response.text();
    expect(body).toBe(await legacy.text());
    expect(JSON.parse(body)).toMatchObject({
      managed: true,
      policy: {
        agent_permissions: {
          layers: [
            { schema_version: 2, tools: { browser_open: 'ask' } },
            { schema_version: 2, tools: { browser_open: 'deny' } },
          ],
        },
      },
    });
    const tag = requireTag(legacy);
    expect(requireTag(response)).toBe(tag);
    expect((await request({ token, query, tag })).status).toBe(304);

    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, member.id)
        )
      );
    const refused = await request({ token, query, tag });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('ETag')).toBeNull();
    expect(await refused.json()).toEqual({ error: 'Organization access denied' });
  });

  test.each([
    ['missing organization', { org: undefined }, 403],
    ['another organization', { org: '00000000-0000-4000-8000-000000000000' }, 403],
    ['missing scope', { scope: undefined }, 401],
    ['organization listing scope', { scope: 'kilo-api:organizations.read' }, 403],
    ['missing session', { sid: undefined }, 401],
    ['revoked session', { sid: revokedSession }, 401],
    ['another client', { client_id: 'kilo-mobile' }, 403],
    ['another audience', { aud: 'kilo-gateway' }, 403],
  ] as const)('refuses a signed token with %s', async (_case, claims, status) => {
    const response = await request({ token: await tokenFor(claims) });
    expect(response.status).toBe(status);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('ETag')).toBeNull();
  });
});

const localConsentE2e = process.env.UTS_POLICY_E2E_ORIGIN ? test : test.skip;

localConsentE2e(
  'exchanges real kilo-cli organization consent and reads the selected policy',
  async () => {
    function localUrl(name: string, protocol: string): URL {
      const url = new URL(process.env[name] ?? 'about:blank');
      if (
        url.protocol !== protocol ||
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      ) {
        throw new Error(`${name} must use a dedicated loopback test service`);
      }
      return url;
    }

    const issuer = UTS_ENDPOINTS.development.issuer;
    const origin = localUrl('UTS_POLICY_E2E_ORIGIN', 'http:').origin;
    const feed = localUrl('UTS_POLICY_E2E_FEED', 'http:').origin;
    const adminUrl = localUrl('UTS_POLICY_E2E_ADMIN_URL', 'postgres:');
    const store = new pg.Client({ connectionString: adminUrl.href });
    const scope = KILO_API_UTS_SCOPES.permissionPolicyRead;
    const redirectUri = 'http://127.0.0.1:4100/callback';
    const verifier = randomBytes(32).toString('base64url');
    const cookie = randomBytes(32).toString('base64url');
    let state = crypto.randomUUID();
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
    const jwk = await exportJWK(publicKey);
    const policyKeySet = httpJwksSource(feed, (url, init) =>
      fetch(url, { ...init, redirect: 'error' })
    );
    const fixture = await createUtsFixture([], (audience, requestedScope) => {
      const entry = utsScopeEntry(requestedScope);
      return entry?.audience === audience ? entry : null;
    });
    const transport = fixture.transport({ list: emptyRevocationList(), available: true });
    const authorizeUrl = new URL('/authorize', origin);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: 'kilo-cli',
      redirect_uri: redirectUri,
      resource: 'http://localhost:3000',
      scope,
      org: organizationId,
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      dpop_jkt: await calculateJwkThumbprint(jwk),
      dev_handoff: 'signin',
    }).toString();
    const headers = { Cookie: `__Host-uts_session=${cookie}` };
    const requestOptions = () =>
      ({ redirect: 'manual', signal: AbortSignal.timeout(10_000) }) as const;

    await store.connect();
    try {
      // Membership lives in Web, which UTS authorizes against live. Remove the Web row the
      // fixture seeded so the first authorize is refused, then restore it before profile discovery.
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organizationId),
            eq(organization_memberships.kilo_user_id, member.id)
          )
        );
      const otherOrganization = await createOrganization();
      await addMember(member, otherOrganization);
      await setAllowlist();
      const policy = await seed('agent_permissions', 'Selected policy', {
        tools: { browser_open: 'deny' },
      });
      await link({ type: 'default' }, 'agent_permissions', policy);
      await store.query('SET ROLE uts_owner');
      await store.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
        member.id,
        `${crypto.randomUUID()}@example.test`,
      ]);
      await store.query(
        `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, now(), '{oauth}', now() + interval '1 hour', now() + interval '1 hour')`,
        [member.id, createHash('sha256').update(cookie).digest()]
      );

      const membershipMissing = await fetch(authorizeUrl, { ...requestOptions(), headers });
      expect(membershipMissing.status).toBe(302);
      const refusal = new URL(membershipMissing.headers.get('location') ?? 'about:blank');
      expect(refusal.searchParams.get('error')).toBe('access_denied');
      expect(refusal.searchParams.get('error_reason')).toBe('account_cannot_authorize');
      expect(refusal.searchParams.has('code')).toBe(false);

      jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      mockAuthorityTransport.mockReturnValue({
        issuer: origin,
        mint: async (requestedScope: string) => `uts-dev-sts:web:${requestedScope}`,
      });
      // UTS reads the membership Web holds: restoring the Web row is what makes `/api/profile`
      // list the organization as managed and admits this member on the consent page below.
      await addMember(member, organizationId);
      const discovery = await requestProfile({ token: await accountToken(member) });
      expect(discovery.status).toBe(200);
      expect(await discovery.json()).toMatchObject({
        clientContext: {
          status: 'available',
          organizations: expect.arrayContaining([{ id: organizationId, managed: true }]),
        },
      });
      const readConfirmation = async () => {
        const consent = await fetch(authorizeUrl, { ...requestOptions(), headers });
        expect(consent.status).toBe(200);
        const confirmation = /name="confirmation" value="([^"]+)"/.exec(await consent.text())?.[1];
        if (!confirmation) throw new Error('Expected session-bound organization consent');
        return confirmation;
      };
      const denied = await fetch(authorizeUrl, {
        ...requestOptions(),
        method: 'POST',
        headers: { ...headers, Origin: origin },
        body: new URLSearchParams({ confirmation: await readConfirmation(), decision: 'deny' }),
      });
      expect(denied.status).toBe(302);
      const denial = new URL(denied.headers.get('location') ?? 'about:blank');
      expect(denial.searchParams.get('error')).toBe('access_denied');
      expect(denial.searchParams.has('error_reason')).toBe(false);
      expect(denial.searchParams.has('code')).toBe(false);
      state = crypto.randomUUID();
      authorizeUrl.searchParams.set('state', state);
      const authorized = await fetch(authorizeUrl, {
        ...requestOptions(),
        method: 'POST',
        headers: { ...headers, Origin: origin },
        body: new URLSearchParams({ confirmation: await readConfirmation() }),
      });
      expect(authorized.status).toBe(302);
      const callback = new URL(authorized.headers.get('location') ?? 'about:blank');
      expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
      expect(callback.searchParams.get('state')).toBe(state);
      expect(callback.searchParams.get('iss')).toBe(issuer);
      const code = callback.searchParams.get('code');
      if (!code) throw new Error('Organization consent did not issue a code');

      const dpop = await new SignJWT({
        jti: crypto.randomUUID(),
        htm: 'POST',
        htu: `${issuer}/token`,
      })
        .setIssuedAt()
        .setProtectedHeader({ alg: 'EdDSA', typ: 'dpop+jwt', jwk })
        .sign(privateKey);
      const exchanged = await fetch(new URL('/token', origin), {
        ...requestOptions(),
        method: 'POST',
        headers: { DPoP: dpop },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: 'kilo-cli',
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      });
      expect(exchanged.status).toBe(200);
      const tokens = z
        .object({
          issued_tokens: z.array(z.object({ scope: z.string(), access_token: z.string() })),
        })
        .safeParse(await exchanged.json());
      const token = tokens.success
        ? tokens.data.issued_tokens.find(issued => issued.scope === scope)?.access_token
        : undefined;
      if (!token) throw new Error('No token for the permission-policy scope');

      const resource = 'http://localhost:3000';
      const mergeKeys = (live: unknown, synthetic: unknown) => {
        const schema = z.object({ keys: z.array(z.looseObject({ kid: z.string() })) });
        return { keys: [...schema.parse(live).keys, ...schema.parse(synthetic).keys] };
      };
      mockVerifierState.mockReturnValue({
        status: 'ready',
        issuer,
        resource,
        verifier: createKiloApiUserVerifier({
          ...transport,
          issuer,
          resource,
          jwks: async signal => {
            const live = await policyKeySet(signal);
            const synthetic = await transport.jwks(signal);
            return { ...live, body: mergeKeys(live.body, synthetic.body) };
          },
          bootstrap: async signal => {
            const live = await policyKeySet(signal);
            const synthetic = await transport.bootstrap(signal);
            return { ...synthetic, jwks: mergeKeys(live.body, synthetic.jwks) };
          },
        }),
        prewarmFeedToken: () => {},
      });
      const response = await request({ token });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        organization_id: organizationId,
        managed: true,
        policy: { agent_permissions: { layers: [{ tools: { browser_open: 'deny' } }] } },
      });
      expect((await request({ token, id: otherOrganization })).status).toBe(403);
    } finally {
      await store.end();
      mockVerifierState.mockReset();
      mockAuthorityTransport.mockReset();
    }
  },
  30_000
);

function requestProfile({
  token,
  organization,
  includeContext = true,
}: { token?: string; organization?: string; includeContext?: boolean } = {}) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (organization) headers.set('X-KiloCode-OrganizationId', organization);
  const url = new URL('https://example.test/api/profile');
  if (includeContext) url.searchParams.set('client_context', 'v1');
  return getProfile(new NextRequest(url, { headers }));
}

type CapturedClientProfile = {
  response: Response;
  transactionControl: string[];
  profileStatements: string[];
  separateStatements: string[];
};

async function captureClientProfile(
  token: string,
  organization?: string
): Promise<CapturedClientProfile> {
  const statements: string[] = [];
  const original = Client.prototype.query as unknown as (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) => unknown;
  const recordingQuery = function (this: InstanceType<typeof Client>, ...args: unknown[]): unknown {
    const [config] = args;
    if (typeof config === 'string') statements.push(config);
    else if (config && typeof config === 'object' && 'text' in config) {
      if (typeof config.text === 'string') statements.push(config.text);
    }
    return original.apply(this, args);
  };
  const spy = jest
    .spyOn(Client.prototype, 'query')
    .mockImplementation(recordingQuery as unknown as typeof Client.prototype.query);
  let response: Response;
  try {
    response = await requestProfile({ token, organization });
  } finally {
    spy.mockRestore();
  }
  const normalized = statements.map(statement => statement.trim().toLowerCase());
  const transactionControl = normalized.filter(statement =>
    /^(begin|commit|rollback)\b/.test(statement)
  );
  const profileStatements = normalized.filter(statement =>
    statement.includes('billing_organization')
  );
  const separateStatements = normalized.filter(
    statement =>
      !statement.includes('billing_organization') &&
      (statement.includes('ai_gateway_config') || statement.includes('organization_named_policies'))
  );
  return { response, transactionControl, profileStatements, separateStatements };
}

function expectOnePrimarySnapshot(captured: CapturedClientProfile) {
  expect(captured.transactionControl).toEqual([]);
  expect(captured.profileStatements).toHaveLength(1);
  expect(captured.separateStatements).toEqual([]);
}

test('reads client profile in one primary snapshot', async () => {
  const emptyUser = await createUser();
  const empty = await captureClientProfile(await accountToken(emptyUser));
  expectOnePrimarySnapshot(empty);
  expect(empty.response.status).toBe(200);
  expect(empty.response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await empty.response.json()).toMatchObject({
    user: { id: emptyUser.id },
    hasPersonalAccount: true,
    clientContext: { status: 'available', organizations: [], lockedOrganizationId: null },
  });

  const teamsOrganization = await createOrganization('teams');
  const teamsUser = await createUser();
  await addMember(teamsUser, teamsOrganization);
  const teams = await captureClientProfile(await accountToken(teamsUser));
  expectOnePrimarySnapshot(teams);
  expect(teams.response.status).toBe(200);
  expect(await teams.response.json()).toMatchObject({
    organizations: [{ id: teamsOrganization, name: 'Permission policy route', role: 'member' }],
    selectedOrganizationId: teamsOrganization,
    clientContext: {
      status: 'available',
      organizations: [{ id: teamsOrganization, managed: false }],
      lockedOrganizationId: null,
    },
  });

  const unmanagedOrganization = await createOrganization();
  const unmanagedUser = await createUser();
  await addMember(unmanagedUser, unmanagedOrganization);
  const unmanagedLock = await seedLegacy(
    'client_configuration',
    'Unmanaged invalid lock',
    { invalid: true },
    unmanagedOrganization,
    true
  );
  await linkStored(
    { type: 'default' },
    'client_configuration',
    unmanagedLock,
    unmanagedOrganization
  );
  await setAllowlist([organizationId]);
  const unmanaged = await captureClientProfile(await accountToken(unmanagedUser));
  expectOnePrimarySnapshot(unmanaged);
  expect(unmanaged.response.status).toBe(200);
  expect(await unmanaged.response.json()).toMatchObject({
    organizations: [{ id: unmanagedOrganization }],
    clientContext: {
      status: 'available',
      organizations: [{ id: unmanagedOrganization, managed: false }],
      lockedOrganizationId: null,
    },
  });

  const defaultLock = await seed(
    'client_configuration',
    'Snapshot default lock',
    { disable_telemetry: true },
    organizationId,
    true
  );
  await link({ type: 'default' }, 'client_configuration', defaultLock);
  const managedDefault = await captureClientProfile(await accountToken(member));
  expectOnePrimarySnapshot(managedDefault);
  expect(managedDefault.response.status).toBe(200);
  expect(await managedDefault.response.json()).toMatchObject({
    organizations: [{ id: organizationId, name: 'Permission policy route', role: 'member' }],
    clientContext: {
      status: 'available',
      organizations: [{ id: organizationId, managed: true }],
      lockedOrganizationId: organizationId,
      lockedOrganization: { name: 'Permission policy route', status: 'available' },
    },
  });

  const groupOrganization = await createOrganization();
  await addMember(owner, groupOrganization, 'owner');
  const groupUser = await createUser();
  await addMember(groupUser, groupOrganization);
  const [{ id: groupId }] = await db
    .insert(organization_groups)
    .values({ organization_id: groupOrganization, name: 'Snapshot group' })
    .returning({ id: organization_groups.id });
  await db.insert(organization_group_memberships).values({
    organization_id: groupOrganization,
    group_id: groupId,
    kilo_user_id: groupUser.id,
    assigned_by_kilo_user_id: owner.id,
  });
  await setAllowlist([organizationId, groupOrganization]);
  const groupLock = await seed(
    'client_configuration',
    'Snapshot group lock',
    {},
    groupOrganization,
    true
  );
  await link({ type: 'group', groupId }, 'client_configuration', groupLock, groupOrganization);
  const groupToken = await accountToken(groupUser);
  const managedGroup = await captureClientProfile(groupToken);
  expectOnePrimarySnapshot(managedGroup);
  expect(managedGroup.response.status).toBe(200);
  expect(await managedGroup.response.json()).toMatchObject({
    clientContext: {
      status: 'available',
      organizations: [{ id: groupOrganization, managed: true }],
      lockedOrganizationId: groupOrganization,
    },
  });

  await link({ type: 'default' }, 'client_configuration', groupLock, groupOrganization);
  const duplicatePaths = await captureClientProfile(groupToken);
  expectOnePrimarySnapshot(duplicatePaths);
  expect(duplicatePaths.response.status).toBe(200);
  expect(await duplicatePaths.response.json()).toMatchObject({
    organizations: [{ id: groupOrganization }],
    clientContext: { status: 'available', lockedOrganizationId: groupOrganization },
  });

  const [{ id: secondGroupId }] = await db
    .insert(organization_groups)
    .values({ organization_id: groupOrganization, name: 'Snapshot second group' })
    .returning({ id: organization_groups.id });
  await db.insert(organization_group_memberships).values({
    organization_id: groupOrganization,
    group_id: secondGroupId,
    kilo_user_id: groupUser.id,
    assigned_by_kilo_user_id: owner.id,
  });
  const secondLock = await seed(
    'client_configuration',
    'Snapshot second lock',
    {},
    groupOrganization,
    true
  );
  await link(
    { type: 'group', groupId: secondGroupId },
    'client_configuration',
    secondLock,
    groupOrganization
  );
  const multipleLocks = await captureClientProfile(groupToken);
  expectOnePrimarySnapshot(multipleLocks);
  expect(multipleLocks.response.status).toBe(200);
  expect(await multipleLocks.response.json()).toMatchObject({
    organizations: [{ id: groupOrganization }],
    clientContext: { status: 'available', lockedOrganizationId: groupOrganization },
  });

  await addMember(groupUser, organizationId);
  const conflict = await captureClientProfile(groupToken);
  expectOnePrimarySnapshot(conflict);
  expect(conflict.response.status).toBe(409);
  expect(conflict.response.headers.get('Cache-Control')).toBe('private, no-store');
  const conflictBody = await conflict.response.json();
  expect(conflictBody).not.toHaveProperty('user');
  expect(conflictBody).toMatchObject({ code: 'ORGANIZATION_LOCK_CONFLICT' });
  expect(conflictBody.organizations).toEqual(
    expect.arrayContaining([
      { id: organizationId, name: 'Permission policy route' },
      { id: groupOrganization, name: 'Permission policy route' },
    ])
  );
  expect(conflictBody.organizations).toHaveLength(2);

  const scopedConflict = await captureClientProfile(await accountToken(groupUser, organizationId));
  expectOnePrimarySnapshot(scopedConflict);
  expect(scopedConflict.response.status).toBe(409);
  expect(await scopedConflict.response.json()).toEqual({
    code: 'ORGANIZATION_LOCK_CONFLICT',
    error:
      'More than one organization restricts this account to exclusive use. Ask an administrator of one of those organizations to remove the restriction or arrange your removal from the organization.',
  });

  const invalidOrganization = await createOrganization();
  await addMember(owner, invalidOrganization, 'owner');
  const invalidUser = await createUser();
  await addMember(invalidUser, invalidOrganization);
  await setAllowlist([organizationId, groupOrganization, invalidOrganization]);
  const invalidLock = await seed(
    'client_configuration',
    'Snapshot invalid lock',
    {},
    invalidOrganization,
    true
  );
  await link({ type: 'default' }, 'client_configuration', invalidLock, invalidOrganization);
  await db
    .update(organization_named_policies)
    .set({ document: { disable_telemetry: 'true' } })
    .where(eq(organization_named_policies.id, invalidLock));
  const invalid = await captureClientProfile(await accountToken(invalidUser, invalidOrganization));
  expect(invalid.transactionControl).toEqual([]);
  expect(invalid.separateStatements).toEqual([]);
  expect(invalid.response.status).toBe(200);
  expect(invalid.response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await invalid.response.json()).toMatchObject({
    organizations: [{ id: invalidOrganization, name: 'Permission policy route', role: 'member' }],
    clientContext: { status: 'unavailable' },
  });

  await db
    .update(ai_gateway_config)
    .set({ config: { organization_features: { org_permission_policy: null } } })
    .where(eq(ai_gateway_config.id, 1));
  const malformed = await captureClientProfile(await accountToken(member, organizationId));
  expect(malformed.transactionControl).toEqual([]);
  expect(malformed.separateStatements).toEqual([]);
  expect(malformed.response.status).toBe(200);
  expect(malformed.response.headers.get('Cache-Control')).toBe('private, no-store');
  const malformedBody = await malformed.response.json();
  expect(malformedBody).toMatchObject({
    organizations: [{ id: organizationId, name: 'Permission policy route', role: 'member' }],
    clientContext: { status: 'unavailable' },
  });
  expect(malformedBody.clientContext).toEqual({ status: 'unavailable' });
});

test('keeps the neutral v1 envelope and matches only the exact opaque tag', async () => {
  const token = await accountToken(member);
  const headers = { 'Accept-Encoding': 'br' };
  const initial = await request({ token, headers });
  expect(initial.status).toBe(200);
  expect(initial.headers.get('Cache-Control')).toBe('private, no-store, no-transform');
  expect(initial.headers.get('Content-Type')).toBe('application/vnd.kilo.permission-policy+json');
  expect(initial.headers.get('Content-Encoding')).toBeNull();
  const tag = requireTag(initial);
  expect(tag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
  expect(await initial.json()).toEqual({
    schema_version: 1,
    organization_id: organizationId,
    managed: false,
    revision: 0,
    max_age_seconds: 300,
    policy: {},
  });

  const conditional = await request({ token, tag, headers });
  expect(conditional.status).toBe(304);
  expect(conditional.headers.get('ETag')).toBe(tag);
  expect(conditional.headers.get('Cache-Control')).toBe('private, no-store, no-transform');
  expect(await conditional.text()).toBe('');
  for (const rejected of ['*', '0', tag.slice(1, -1), `W/${tag}`, `${tag}, "x"`]) {
    expect((await request({ token, tag: rejected })).status).toBe(200);
  }
});

test('rejects the neutral v1 validator after enrollment and a fresh group policy', async () => {
  const token = await accountToken(member);
  const neutral = await request({ token, headers: { 'Accept-Encoding': 'br' } });
  const neutralTag = requireTag(neutral);
  expect(await neutral.json()).toMatchObject({ schema_version: 1, managed: false, policy: {} });

  const [{ id: groupId }] = await db
    .insert(organization_groups)
    .values({ organization_id: organizationId, name: 'V2 activation' })
    .returning({ id: organization_groups.id });
  await db.insert(organization_group_memberships).values({
    organization_id: organizationId,
    group_id: groupId,
    kilo_user_id: member.id,
    assigned_by_kilo_user_id: owner.id,
  });
  await setAllowlist();
  const policyId = await seed('agent_permissions', 'Fresh v2 activation', {
    tools: { browser_open: 'deny' },
  });
  await link({ type: 'group', groupId }, 'agent_permissions', policyId);

  const managed = await request({
    token,
    tag: neutralTag,
    headers: { 'Accept-Encoding': 'br' },
  });
  expect(managed.status).toBe(200);
  expect(managed.headers.get('Content-Encoding')).toBeNull();
  const managedTag = requireTag(managed);
  expect(managedTag).not.toBe(neutralTag);
  expect(await managed.json()).toMatchObject({
    schema_version: 2,
    managed: true,
    policy: {
      agent_permissions: {
        layers: [{ schema_version: 2, tools: { browser_open: 'deny' } }],
      },
    },
  });

  const replay = await request({ token, tag: managedTag, headers: { 'Accept-Encoding': 'br' } });
  expect(replay.status).toBe(304);
  expect(replay.headers.get('ETag')).toBe(managedTag);
  expect(await replay.text()).toBe('');
});

test('rejects missing bearer, wrong organization binding, and non-members', async () => {
  expect((await request()).status).toBe(401);
  const outsider = await createUser();
  expect((await request({ token: await accountToken(outsider) })).status).toBe(403);
  const bound = await accountToken(member, crypto.randomUUID());
  expect((await request({ token: bound })).status).toBe(403);
});

test('does not match validators across accounts or organizations', async () => {
  const otherOrganization = await createOrganization();
  await addMember(member, otherOrganization);
  const token = await accountToken(member);
  const original = await request({ token });
  const tag = requireTag(original);

  const otherAccount = await request({ token: await accountToken(owner), tag });
  expect(otherAccount.status).toBe(200);
  expect(await otherAccount.text()).toBe(await original.text());
  expect(requireTag(otherAccount)).not.toBe(tag);

  const otherOrg = await request({ id: otherOrganization, token, tag });
  expect(otherOrg.status).toBe(200);
  expect(requireTag(otherOrg)).not.toBe(tag);
});

test('selects generic and matching OS layers from named policies', async () => {
  await setAllowlist();
  const agent = await seed('agent_permissions', 'Browser', {
    tools: { browser_open: 'ask' },
    by_os: { windows: { tools: { browser_open: 'deny' } } },
  });
  await link({ type: 'default' }, 'agent_permissions', agent);
  const token = await accountToken(member);

  const windows = await (await request({ token, query: '?os=windows' })).json();
  expect(windows.policy.agent_permissions.layers).toEqual([
    { schema_version: 2, tools: { browser_open: 'ask' } },
    { schema_version: 2, tools: { browser_open: 'deny' } },
  ]);

  for (const query of ['', '?os=linux', '?os=other']) {
    const generic = await (await request({ token, query })).json();
    expect(generic.policy.agent_permissions.layers).toEqual([
      { schema_version: 2, tools: { browser_open: 'ask' } },
    ]);
  }
});

test('serves managed v2 layers with strong revalidation', async () => {
  await setAllowlist();
  const current = await seed('agent_permissions', 'V2 browser', {
    tools: { browser_open: 'ask' },
    shell: {
      allowed_shells: ['bash', 'zsh'],
      fallback: 'deny',
      rules: [{ pattern: 'git status*', action: 'allow' }],
    },
    by_os: { windows: { tools: { browser_open: 'deny' } } },
  });
  await link({ type: 'default' }, 'agent_permissions', current);
  const token = await accountToken(member);
  const query = '?os=windows';
  const v2 = await request({
    token,
    query,
    headers: { 'Accept-Encoding': 'br' },
  });
  expect(v2.status).toBe(200);
  expect(v2.headers.get('Content-Encoding')).toBeNull();
  const v2Tag = requireTag(v2);
  expect(await v2.json()).toMatchObject({
    schema_version: 2,
    managed: true,
    policy: {
      agent_permissions: {
        layers: [
          {
            schema_version: 2,
            tools: { browser_open: 'ask' },
            shell: {
              allowed_shells: ['bash', 'zsh'],
              fallback: 'deny',
              rules: [{ pattern: 'git status*', action: 'allow' }],
            },
          },
          { schema_version: 2, tools: { browser_open: 'deny' } },
        ],
      },
    },
  });
  const revalidated = await request({
    token,
    query,
    tag: v2Tag,
    headers: { 'Accept-Encoding': 'br' },
  });
  expect(revalidated.status).toBe(304);
  expect(await revalidated.text()).toBe('');
});

test('fails closed without an ETag for a directly seeded attached v1 policy', async () => {
  await setAllowlist();
  const legacy = await seedLegacy('agent_permissions', 'Legacy attachment', {
    tools: { browser_open: 'ask' },
  });
  await linkStored({ type: 'default' }, 'agent_permissions', legacy);

  const response = await request({ token: await accountToken(member) });
  expect(response.status).toBe(500);
  expect(response.headers.get('ETag')).toBeNull();
  expect(await response.json()).toEqual({ error: 'Organization permission policy is unavailable' });
});

test('resolves a new incompatible group attachment before matching a stale v2 validator', async () => {
  await setAllowlist();
  const current = await seed('agent_permissions', 'Current v2 policy', {
    tools: { browser_open: 'ask' },
  });
  await link({ type: 'default' }, 'agent_permissions', current);
  const token = await accountToken(member);
  const initial = await request({ token });
  const staleTag = requireTag(initial);

  const [{ id: groupId }] = await db
    .insert(organization_groups)
    .values({ organization_id: organizationId, name: 'Incompatible group' })
    .returning({ id: organization_groups.id });
  await db.insert(organization_group_memberships).values({
    organization_id: organizationId,
    group_id: groupId,
    kilo_user_id: member.id,
    assigned_by_kilo_user_id: owner.id,
  });
  const legacy = await seedLegacy('agent_permissions', 'Incompatible group policy', {
    tools: { browser_open: 'deny' },
  });
  await linkStored({ type: 'group', groupId }, 'agent_permissions', legacy);

  const response = await request({ token, tag: staleTag });
  expect(response.status).toBe(500);
  expect(response.headers.get('ETag')).toBeNull();
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ error: 'Organization permission policy is unavailable' });
});

test('resolves organization locks from v2 client configuration records', async () => {
  await setAllowlist();
  const lock = await seed(
    'client_configuration',
    'V2 organization lock',
    { disable_telemetry: true },
    organizationId,
    true
  );
  await link({ type: 'default' }, 'client_configuration', lock);

  const profile = await requestProfile({ token: await accountToken(member) });
  expect(profile.status).toBe(200);
  expect(await profile.json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: organizationId,
      lockedOrganization: { status: 'available' },
    },
  });
});

test('preserves directly seeded v1 organization locks and ignores malformed non-lock rows', async () => {
  await setAllowlist();
  const lock = await seedLegacy(
    'client_configuration',
    'Legacy organization lock',
    { disable_telemetry: true },
    organizationId,
    true
  );
  const neutral = await seedLegacy('client_configuration', 'Legacy non-lock', {});
  const [{ id: groupId }] = await db
    .insert(organization_groups)
    .values({ organization_id: organizationId, name: 'Legacy client configuration' })
    .returning({ id: organization_groups.id });
  await db.insert(organization_group_memberships).values({
    organization_id: organizationId,
    group_id: groupId,
    kilo_user_id: member.id,
    assigned_by_kilo_user_id: owner.id,
  });
  await linkStored({ type: 'default' }, 'client_configuration', lock);
  await linkStored({ type: 'group', groupId }, 'client_configuration', neutral);
  await db
    .update(organization_named_policies)
    .set({ document: { invalid: true } })
    .where(eq(organization_named_policies.id, neutral));
  const token = await accountToken(member);
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: { status: 'available', lockedOrganizationId: organizationId },
  });
  await db
    .update(organization_named_policies)
    .set({ document: { invalid: true } })
    .where(eq(organization_named_policies.id, lock));
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: { status: 'unavailable' },
  });
});

test('delivers the client BYOK restriction and changes the ETag when it is cleared', async () => {
  await setAllowlist();
  const config = await seed('client_configuration', 'Client BYOK', { disable_client_byok: true });
  const neutral = await seed('client_configuration', 'Neutral BYOK', {
    disable_client_byok: false,
  });
  await link({ type: 'default' }, 'client_configuration', config);
  const token = await accountToken(member);

  const initial = await request({ token });
  expect(initial.status).toBe(200);
  expect(await initial.json()).toMatchObject({
    policy: { client_configuration: { disable_client_byok: true } },
  });
  const tag = requireTag(initial);
  expect((await request({ token, tag })).status).toBe(304);

  await link({ type: 'default' }, 'client_configuration', neutral);
  const cleared = await request({ token, tag });
  expect(cleared.status).toBe(200);
  expect(requireTag(cleared)).not.toBe(tag);
  expect((await cleared.json()).policy).toEqual({});
  const verified = await request({ token, tag: requireTag(cleared) });
  expect(verified.status).toBe(304);
});

test('scopes the validator to the execution OS even for identical responses', async () => {
  await setAllowlist();
  const config = await seed('client_configuration', 'Privacy', { disable_telemetry: true });
  await link({ type: 'default' }, 'client_configuration', config);
  const token = await accountToken(member);

  const windows = await request({ token, query: '?os=windows' });
  const linux = await request({ token, query: '?os=linux' });
  const body = await windows.text();
  expect(body).toBe(await linux.text());
  const windowsTag = requireTag(windows);
  const digest = createHmac('sha256', getEnvVariable('NEXTAUTH_SECRET'))
    .update(
      JSON.stringify(['organization-permission-policy', member.id, organizationId, 'windows'])
    )
    .update(body)
    .digest('base64url');
  expect(windowsTag).toBe(`"${digest}"`);
  expect(windowsTag).not.toBe(requireTag(linux));
  expect((await request({ token, query: '?os=linux', tag: windowsTag })).status).toBe(200);
  expect((await request({ token, query: '?os=windows', tag: windowsTag })).status).toBe(304);
});

test('enrolls only allowlisted Enterprise profiles with an applicable assignment', async () => {
  const unlisted = await createOrganization();
  const teams = await createOrganization('teams');
  await addMember(member, unlisted);
  await addMember(member, teams);
  await setAllowlist([organizationId, teams]);

  expect((await requestProfile()).status).toBe(401);
  const outsider = await createUser();
  const outsiderToken = await accountToken(outsider);
  expect(
    (await requestProfile({ token: outsiderToken, organization: organizationId })).status
  ).toBe(403);
  expect(await (await requestProfile({ token: outsiderToken })).json()).toMatchObject({
    user: { id: outsider.id },
    hasPersonalAccount: true,
    clientContext: { status: 'available', lockedOrganizationId: null, organizations: [] },
  });

  const token = await accountToken(member);
  const response = await requestProfile({ token });
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  const legacy = await requestProfile({ token, includeContext: false });
  expect(legacy.status).toBe(200);
  const legacyProfile = await legacy.json();
  expect(legacyProfile).not.toHaveProperty('clientContext');
  expect(await response.json()).toEqual({
    ...legacyProfile,
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([
        { id: organizationId, managed: false },
        { id: unlisted, managed: false },
        { id: teams, managed: false },
      ]),
    },
  });

  const emptyAgent = await seed('agent_permissions', 'Empty agent enrollment', {});
  await link({ type: 'default' }, 'agent_permissions', emptyAgent);
  const enrolled = await requestProfile({ token });
  expect(enrolled.status).toBe(200);
  expect(await enrolled.json()).toMatchObject({
    clientContext: {
      status: 'available',
      organizations: expect.arrayContaining([
        { id: organizationId, managed: true },
        { id: unlisted, managed: false },
        { id: teams, managed: false },
      ]),
    },
  });

  const boundToken = await accountToken(member, organizationId);
  const bound = await requestProfile({ token: boundToken, organization: unlisted });
  expect(bound.status).toBe(200);
  expect(await bound.json()).toMatchObject({
    clientContext: { organizations: [{ id: organizationId, managed: true }] },
  });
});

test('serves neutral v1 with 200/304 without applicable links and rotates the ETag across first link and last unlink', async () => {
  await setAllowlist();
  const token = await accountToken(member);
  const first = await request({ token });
  expect(first.status).toBe(200);
  expect(first.headers.get('Content-Type')).toBe('application/vnd.kilo.permission-policy+json');
  expect(first.headers.get('Cache-Control')).toBe('private, no-store, no-transform');
  expect(await first.json()).toEqual({
    schema_version: 1,
    organization_id: organizationId,
    revision: 0,
    max_age_seconds: 300,
    managed: false,
    policy: {},
  });
  const neutralTag = requireTag(first);
  const neutralRevalidated = await request({ token, tag: neutralTag });
  expect(neutralRevalidated.status).toBe(304);
  expect(await neutralRevalidated.text()).toBe('');

  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: false }]),
    },
  });

  const emptyAgent = await seed('agent_permissions', 'Empty agent enrollment', {});
  const unlinked = await request({ token, tag: neutralTag });
  expect(unlinked.status).toBe(200);
  expect(await unlinked.json()).toEqual({
    schema_version: 1,
    organization_id: organizationId,
    revision: 1,
    max_age_seconds: 300,
    managed: false,
    policy: {},
  });
  const unlinkedTag = requireTag(unlinked);
  expect(unlinkedTag).not.toBe(neutralTag);
  expect((await request({ token, tag: unlinkedTag })).status).toBe(304);

  await link({ type: 'default' }, 'agent_permissions', emptyAgent);
  const managed = await request({ token, tag: unlinkedTag });
  expect(managed.status).toBe(200);
  expect(await managed.json()).toEqual({
    schema_version: 2,
    organization_id: organizationId,
    revision: 2,
    max_age_seconds: 300,
    managed: true,
    policy: { agent_permissions: { layers: [{ schema_version: 2 }] } },
  });
  const managedTag = requireTag(managed);
  expect(managedTag).not.toBe(unlinkedTag);
  expect((await request({ token, tag: managedTag })).status).toBe(304);
  expect((await request({ token, tag: neutralTag })).status).toBe(200);
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      organizations: expect.arrayContaining([{ id: organizationId, managed: true }]),
    },
  });

  await link({ type: 'default' }, 'agent_permissions', null);
  const neutralAgain = await request({ token, tag: managedTag });
  expect(neutralAgain.status).toBe(200);
  expect(await neutralAgain.json()).toEqual({
    schema_version: 1,
    organization_id: organizationId,
    revision: 3,
    max_age_seconds: 300,
    managed: false,
    policy: {},
  });
  const finalNeutralTag = requireTag(neutralAgain);
  expect(finalNeutralTag).not.toBe(neutralTag);
  expect(finalNeutralTag).not.toBe(managedTag);
  expect((await request({ token, tag: finalNeutralTag })).status).toBe(304);
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: false }]),
    },
  });
});

test('enrolls on group join and lock-only configuration and returns neutral after group leave and lock clear', async () => {
  await setAllowlist();
  const token = await accountToken(member);
  const emptyClient = await seed('client_configuration', 'Empty client enrollment', {});
  const lockOnly = await seed(
    'client_configuration',
    'Lock only enrollment',
    {},
    organizationId,
    true
  );
  const [{ id: groupId }] = await db
    .insert(organization_groups)
    .values({ organization_id: organizationId, name: 'Enrollment group' })
    .returning({ id: organization_groups.id });
  await link({ type: 'group', groupId }, 'client_configuration', emptyClient);

  const groupNeutral = await request({ token });
  expect(groupNeutral.status).toBe(200);
  const groupNeutralBody = await groupNeutral.json();
  expect(groupNeutralBody).toMatchObject({
    schema_version: 1,
    managed: false,
    policy: {},
  });
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: false }]),
    },
  });

  const actor = { id: owner.id, email: 'owner@example.test', name: 'Owner' };
  await setOrganizationGroupMembers({
    organizationId,
    groupId,
    actor,
    userIds: [member.id],
    permissionPolicyAdmin: true,
  });
  const joined = await request({ token });
  expect(joined.status).toBe(200);
  const joinedBody = await joined.json();
  expect(joinedBody).toMatchObject({
    schema_version: 2,
    managed: true,
    policy: {},
  });
  expect(joinedBody.revision).toBe(groupNeutralBody.revision + 1);
  const joinedTag = requireTag(joined);
  expect((await request({ token, tag: joinedTag })).status).toBe(304);
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: true }]),
    },
  });

  await setOrganizationGroupMembers({
    organizationId,
    groupId,
    actor,
    userIds: [],
    permissionPolicyAdmin: true,
  });
  const left = await request({ token, tag: joinedTag });
  expect(left.status).toBe(200);
  const leftBody = await left.json();
  expect(leftBody).toMatchObject({
    schema_version: 1,
    managed: false,
    policy: {},
  });
  expect(leftBody.revision).toBe(joinedBody.revision + 1);
  const leftTag = requireTag(left);
  expect((await request({ token, tag: leftTag })).status).toBe(304);
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: false }]),
    },
  });

  await link({ type: 'default' }, 'client_configuration', lockOnly);
  const locked = await request({ token });
  expect(locked.status).toBe(200);
  const lockedBody = await locked.json();
  expect(lockedBody).toMatchObject({
    schema_version: 2,
    managed: true,
    policy: {},
  });
  expect(lockedBody.revision).toBe(leftBody.revision + 1);
  const lockedTag = requireTag(locked);
  expect((await request({ token, tag: lockedTag })).status).toBe(304);
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: organizationId,
      organizations: expect.arrayContaining([{ id: organizationId, managed: true }]),
    },
  });

  await link({ type: 'default' }, 'client_configuration', null);
  const unlocked = await request({ token, tag: lockedTag });
  expect(unlocked.status).toBe(200);
  const unlockedBody = await unlocked.json();
  expect(unlockedBody).toMatchObject({
    schema_version: 1,
    managed: false,
    policy: {},
  });
  expect(unlockedBody.revision).toBe(lockedBody.revision + 1);
  const unlockedTag = requireTag(unlocked);
  expect((await request({ token, tag: unlockedTag })).status).toBe(304);
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: false }]),
    },
  });
});

test('keeps invalid and missing attachments non-neutral across profile and policy delivery', async () => {
  await setAllowlist();
  const token = await accountToken(member);
  const [invalidPolicy] = await db
    .insert(organization_named_policies)
    .values({
      organization_id: organizationId,
      kind: 'client_configuration',
      name: 'Invalid client policy',
      schema_version: 2,
      document: { unknown_flag: true },
    })
    .returning();
  await linkStored({ type: 'default' }, 'client_configuration', invalidPolicy.id);

  const invalidPolicyResponse = await request({ token });
  expect(invalidPolicyResponse.status).toBe(500);
  expect(invalidPolicyResponse.headers.get('ETag')).toBeNull();
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: true }]),
    },
  });

  await db
    .delete(organization_default_policy_links)
    .where(eq(organization_default_policy_links.organization_id, organizationId));
  await db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.insert(organization_default_policy_links).values({
      organization_id: organizationId,
      kind: 'agent_permissions',
      policy_id: '00000000-0000-4000-8000-000000000461',
    });
  });

  const missingPolicyResponse = await request({ token });
  expect(missingPolicyResponse.status).toBe(500);
  expect(missingPolicyResponse.headers.get('ETag')).toBeNull();
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: true }]),
    },
  });
});

test('does not classify Enterprise organizations as unmanaged when enrollment cannot be read', async () => {
  await setAllowlist();
  await db
    .update(ai_gateway_config)
    .set({ config: { organization_features: { org_permission_policy: null } } })
    .where(eq(ai_gateway_config.id, 1));

  const token = await accountToken(member);
  const response = await requestProfile({ token });
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  const legacy = await requestProfile({ token, includeContext: false });
  expect(legacy.status).toBe(200);
  const legacyProfile = await legacy.json();
  expect(legacyProfile).not.toHaveProperty('clientContext');
  expect(await response.json()).toEqual({
    ...legacyProfile,
    clientContext: { status: 'unavailable' },
  });

  await db
    .update(ai_gateway_config)
    .set({
      config: {
        organization_features: {
          org_permission_policy: [organizationId],
          byok_private_providers: null,
        },
      },
    })
    .where(eq(ai_gateway_config.id, 1));
  expect(await (await requestProfile({ token })).json()).toEqual({
    ...legacyProfile,
    clientContext: { status: 'unavailable' },
  });
  const invalidFeatureGate = await request({ token });
  expect(invalidFeatureGate.status).toBe(500);
  expect(invalidFeatureGate.headers.get('ETag')).toBeNull();

  await db.execute(sql`UPDATE ai_gateway_config SET config = 'null'::jsonb WHERE id = 1`);
  const nullConfigProfile = await requestProfile({ token });
  expect(nullConfigProfile.status).toBe(200);
  expect(await nullConfigProfile.json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: null,
      organizations: expect.arrayContaining([{ id: organizationId, managed: false }]),
    },
  });
  const nullConfigPolicy = await request({ token });
  expect(nullConfigPolicy.status).toBe(200);
  expect(await nullConfigPolicy.json()).toEqual({
    schema_version: 1,
    organization_id: organizationId,
    revision: 0,
    max_age_seconds: 300,
    managed: false,
    policy: {},
  });
});

test('locks only affected members of allowlisted organizations without changing the policy document', async () => {
  await setAllowlist();
  const unlisted = await createOrganization();
  await addMember(member, unlisted);
  const restrictive = await seed(
    'client_configuration',
    'Use an organization',
    { disable_telemetry: true },
    organizationId,
    true
  );
  const neutral = await seed('client_configuration', 'No organization lock', {});
  const [{ id: groupId }] = await db
    .insert(organization_groups)
    .values({ organization_id: organizationId, name: 'Restricted group' })
    .returning({ id: organization_groups.id });
  const group = { type: 'group', groupId } as const;
  const token = await accountToken(member);
  const ownerToken = await accountToken(owner);
  const lockedOrganization = async (bearer = token) => {
    const response = await requestProfile({ token: bearer });
    expect(response.status).toBe(200);
    const profile = await response.json();
    expect(profile).toMatchObject({
      hasPersonalAccount: true,
      clientContext: { status: 'available' },
    });
    return profile.clientContext.lockedOrganizationId;
  };

  expect(await lockedOrganization()).toBeNull();
  await link(group, 'client_configuration', restrictive);
  expect(await lockedOrganization()).toBeNull();
  await db.insert(organization_group_memberships).values({
    organization_id: organizationId,
    group_id: groupId,
    kilo_user_id: member.id,
  });
  expect(await lockedOrganization()).toBe(organizationId);
  expect(await lockedOrganization(ownerToken)).toBeNull();
  const unlistedContext = await requestProfile({ token, organization: unlisted });
  expect(unlistedContext.status).toBe(200);
  const scopedProfile = await unlistedContext.json();
  expect(scopedProfile.clientContext).toEqual({ status: 'locked_elsewhere' });
  expect(scopedProfile.organizations).toEqual([
    { id: unlisted, name: 'Permission policy route', role: 'member' },
  ]);
  const signedScope = await requestProfile({
    token: await accountToken(member, unlisted),
    organization: organizationId,
  });
  expect(signedScope.status).toBe(200);
  expect((await signedScope.json()).clientContext).toEqual({ status: 'locked_elsewhere' });
  const matchingScope = await requestProfile({ token: await accountToken(member, organizationId) });
  expect(await matchingScope.json()).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: organizationId,
      lockedOrganization: { name: 'Permission policy route', status: 'available' },
    },
  });

  const existingClient = await request({ token, query: '?os=linux' });
  expect(existingClient.status).toBe(200);
  expect((await existingClient.json()).policy.client_configuration).toEqual({
    disable_telemetry: true,
  });

  await link({ type: 'default' }, 'client_configuration', restrictive);
  const secondRestriction = await seed(
    'client_configuration',
    'Group lock',
    {},
    organizationId,
    true
  );
  await link(group, 'client_configuration', secondRestriction);
  expect(await lockedOrganization()).toBe(organizationId);
  await link(group, 'client_configuration', neutral);
  expect(await lockedOrganization(ownerToken)).toBe(organizationId);
  expect(await lockedOrganization()).toBe(organizationId);

  await setAllowlist([]);
  expect(await lockedOrganization()).toBeNull();
  const unmanaged = await request({ token });
  expect(unmanaged.status).toBe(200);
  expect(await unmanaged.json()).toMatchObject({ managed: false, policy: {} });

  await setAllowlist();
  await db
    .update(organizations)
    .set({ deleted_at: new Date().toISOString() })
    .where(eq(organizations.id, organizationId));
  expect(await lockedOrganization()).toBeNull();
  await db
    .update(kilocode_users)
    .set({ personal_account_disabled: true })
    .where(eq(kilocode_users.id, member.id));
  const response = await requestProfile({ token });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    hasPersonalAccount: false,
    clientContext: { lockedOrganizationId: null },
  });
});

test('blocks opted-in profiles on conflicting locks even when one is outside the auth organization', async () => {
  const otherOrganization = await createOrganization();
  await addMember(owner, otherOrganization, 'owner');
  await addMember(member, otherOrganization);
  await setAllowlist([organizationId, otherOrganization]);
  for (const id of [organizationId, otherOrganization]) {
    const policyId = await seed('client_configuration', 'Org lock', {}, id, true);
    await link({ type: 'default' }, 'client_configuration', policyId, id);
  }

  const token = await accountToken(member, organizationId);
  const conflict = await requestProfile({ token });
  expect(conflict.status).toBe(409);
  expect(conflict.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await conflict.json()).toEqual({
    code: 'ORGANIZATION_LOCK_CONFLICT',
    error:
      'More than one organization restricts this account to exclusive use. Ask an administrator of one of those organizations to remove the restriction or arrange your removal from the organization.',
  });
  const fullConflict = await requestProfile({ token: await accountToken(member) });
  expect(fullConflict.status).toBe(409);
  const fullBody = await fullConflict.json();
  expect(fullBody).not.toHaveProperty('user');
  expect(fullBody.organizations).toHaveLength(2);
  expect(fullBody.organizations).toEqual(
    expect.arrayContaining([
      { id: organizationId, name: 'Permission policy route' },
      { id: otherOrganization, name: 'Permission policy route' },
    ])
  );

  const legacy = await requestProfile({ token, includeContext: false });
  expect(legacy.status).toBe(200);
  expect(await legacy.json()).not.toHaveProperty('clientContext');

  await db
    .delete(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, otherOrganization),
        eq(organization_memberships.kilo_user_id, member.id)
      )
    );
  const recovered = await requestProfile({ token });
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toMatchObject({
    clientContext: { status: 'available', lockedOrganizationId: organizationId },
  });
});

test('keeps a direct membership lock when the organization is omitted from the profile picker', async () => {
  const child = await createOrganization();
  await db
    .update(organizations)
    .set({ parent_organization_id: organizationId })
    .where(eq(organizations.id, child));
  await addMember(member, child);
  await setAllowlist();
  const policyId = await seed('client_configuration', 'Parent org lock', {}, organizationId, true);
  await link({ type: 'default' }, 'client_configuration', policyId);

  const token = await accountToken(member);
  const response = await requestProfile({ token });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    organizations: [{ id: child }],
    clientContext: {
      status: 'available',
      lockedOrganizationId: organizationId,
      lockedOrganization: { name: 'Permission policy route', status: 'available' },
      organizations: expect.arrayContaining([
        { id: organizationId, managed: true },
        { id: child, managed: false },
      ]),
    },
  });
  await db
    .update(organizations)
    .set({ free_trial_end_at: '2020-01-01T00:00:00.000Z' })
    .where(eq(organizations.id, organizationId));
  const blocked = await requestProfile({ token });
  expect(blocked.status).toBe(200);
  const blockedBody = await blocked.json();
  expect(blockedBody.organizations).toBeUndefined();
  expect(blockedBody).toMatchObject({
    clientContext: {
      status: 'available',
      lockedOrganizationId: organizationId,
      lockedOrganization: { name: 'Permission policy route', status: 'access_blocked' },
    },
  });
});

test('policy edits preserve a stored lock until explicitly cleared', async () => {
  await setAllowlist();
  const token = await accountToken(member);
  const name = 'Legacy-compatible lock';
  const document = { disable_telemetry: true };
  const policyId = await seed('client_configuration', name, document, organizationId, true);
  await link({ type: 'default' }, 'client_configuration', policyId);
  const [row] = await db
    .select()
    .from(organization_named_policies)
    .where(eq(organization_named_policies.id, policyId));
  expect(row).toMatchObject({ restrict_to_organization: true, schema_version: 2 });
  expect(row.document).toEqual(document);
  const { result } = await updateNamedOrganizationPolicy(adminAccess(organizationId), policyId, {
    document: { disable_telemetry: false },
  });
  expect(result).toMatchObject({
    restrict_to_organization: true,
    document: { disable_telemetry: false },
  });
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: { lockedOrganizationId: organizationId },
  });
  await updateNamedOrganizationPolicy(adminAccess(organizationId), policyId, {
    restrictToOrganization: false,
  });
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: { lockedOrganizationId: null },
  });
});

test('does not authorize client context when an attached lock policy document fails validation', async () => {
  await setAllowlist();
  const policyId = await seed('client_configuration', 'Attached lock', {}, organizationId, true);
  await link({ type: 'default' }, 'client_configuration', policyId);
  await db
    .update(organization_named_policies)
    .set({ document: { disable_telemetry: 'true' } })
    .where(eq(organization_named_policies.id, policyId));
  const response = await requestProfile({ token: await accountToken(member) });
  expect(response.status).toBe(200);
  expect((await response.json()).clientContext).toEqual({ status: 'unavailable' });
});

test('rejects malformed, unknown, duplicate, and unexpected OS selectors with no ETag', async () => {
  const token = await accountToken(member);
  for (const query of [
    '?os=',
    '?os=Windows',
    '?os=plan9',
    '?os=linux&os=windows',
    '?os=linux&x=1',
    '?os[]=linux',
  ]) {
    const response = await request({ token, query });
    expect(response.status).toBe(400);
    expect(response.headers.get('ETag')).toBeNull();
  }
});

test('refuses legacy bearers when the organization requires SSO before resolving policy or ETag', async () => {
  await setAllowlist();
  const policy = await seed('agent_permissions', 'SSO enrollment', {});
  await link({ type: 'default' }, 'agent_permissions', policy);
  await requireOrganizationSso(organizationId, 'legacy-policy-sso.example.test');
  const personal = await accountToken(member);
  const bound = await accountToken(member, organizationId);
  for (const options of [
    { token: personal },
    { token: personal, query: '?os=windows', tag: '"stale"' },
    { token: bound, query: '?os=windows', tag: '"stale"' },
  ]) {
    const response = await request(options);
    expect(response.status).toBe(403);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('ETag')).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: 'sso_required' });
  }
});

test('serves legacy bearers when the organization has no SSO policy', async () => {
  const response = await request({ token: await accountToken(member) });
  expect(response.status).toBe(200);
  expect(requireTag(response)).toBeTruthy();
});

test('refuses legacy bearers when the organization SSO policy is misconfigured', async () => {
  const parent = await createOrganization();
  await db
    .update(organizations)
    .set({ parent_organization_id: parent })
    .where(eq(organizations.id, organizationId));
  await requireOrganizationSso(organizationId, 'misconfigured-policy-sso.example.test');
  const response = await request({ token: await accountToken(member) });
  expect(response.status).toBe(403);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.get('ETag')).toBeNull();
  await expect(response.json()).resolves.toEqual({ error: 'sso_required' });
});

test('denies non-members before reading an organization SSO policy', async () => {
  await requireOrganizationSso(organizationId, 'nonmember-policy-sso.example.test');
  const outsider = await createUser();
  const response = await request({ token: await accountToken(outsider) });
  expect(response.status).toBe(403);
  expect(response.headers.get('ETag')).toBeNull();
  await expect(response.json()).resolves.toEqual({ error: 'Organization access denied' });
});

test('denies legacy members of soft-deleted organizations at the membership check', async () => {
  await db
    .update(organizations)
    .set({ deleted_at: new Date().toISOString() })
    .where(eq(organizations.id, organizationId));
  const response = await request({ token: await accountToken(member) });
  expect(response.status).toBe(403);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.get('ETag')).toBeNull();
  await expect(response.json()).resolves.toEqual({ error: 'Organization access denied' });
});

test('returns 503 when the live SSO policy lookup fails for legacy bearers', async () => {
  await requireOrganizationSso(organizationId, 'unavailable-policy-sso.example.test');
  const originalSelect = db.select.bind(db);
  const selectSpy = jest.spyOn(db, 'select').mockImplementation((...args) => {
    const fields = args[0];
    if (fields && typeof fields === 'object' && 'authorityRows' in fields) {
      throw new Error('sso policy lookup failed');
    }
    return originalSelect(...args);
  });
  let response: Response;
  try {
    response = await request({ token: await accountToken(member) });
  } finally {
    selectSpy.mockRestore();
  }
  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.get('ETag')).toBeNull();
  await expect(response.json()).resolves.toEqual({
    error: 'Organization SSO policy is unavailable',
  });
});
