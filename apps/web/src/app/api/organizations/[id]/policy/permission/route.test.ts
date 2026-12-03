const mockVerifierState = jest.fn();
const mockReplicaAllowsMembership = jest.fn<boolean | undefined, []>();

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

import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import type * as OrganizationMembership from '@kilocode/worker-utils/organization-membership';
import { createKiloChatTokenResponse, issueKiloChatEventServiceToken } from '@/lib/kilo-chat/token';
import { GET as getProfile } from '@/app/api/profile/route';
import { GET as getResourceMetadata } from '@/app/.well-known/oauth-protected-resource/route';
import {
  ai_gateway_config,
  kilocode_users,
  organization_group_memberships,
  organization_groups,
  organization_memberships,
  organization_named_policies,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  createNamedOrganizationPolicy,
  setNamedOrganizationPolicyLink,
  updateNamedOrganizationPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import { PERMISSION_POLICY_UTS_AUTH_ENV } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { and, eq, inArray } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { createHmac } from 'node:crypto';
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

async function link(
  scope: { type: 'default' } | { type: 'group'; groupId: string },
  kind: 'agent_permissions' | 'client_configuration',
  policyId: string | null,
  id = organizationId
) {
  await setNamedOrganizationPolicyLink(adminAccess(id), { scope, kind, policyId });
}

beforeEach(async () => {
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
  let originalMode: string | undefined;
  let originalPolicyGate: string | undefined;

  beforeAll(async () => {
    fixture = await createUtsFixture([], (audience, requestedScope) => {
      const entry = utsScopeEntry(requestedScope);
      return entry?.audience === audience ? entry : null;
    });
  });

  beforeEach(() => {
    originalMode = process.env.KILO_API_BEARER_ACCEPT;
    process.env.KILO_API_BEARER_ACCEPT = 'legacy-and-uts-additive';
    originalPolicyGate = process.env[PERMISSION_POLICY_UTS_AUTH_ENV];
    process.env[PERMISSION_POLICY_UTS_AUTH_ENV] = 'true';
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
    if (originalMode === undefined) delete process.env.KILO_API_BEARER_ACCEPT;
    else process.env.KILO_API_BEARER_ACCEPT = originalMode;
    if (originalPolicyGate === undefined) delete process.env[PERMISSION_POLICY_UTS_AUTH_ENV];
    else process.env[PERMISSION_POLICY_UTS_AUTH_ENV] = originalPolicyGate;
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

  test('keeps UTS off and the legacy bearer working until the route is enabled', async () => {
    const token = await tokenFor();
    delete process.env[PERMISSION_POLICY_UTS_AUTH_ENV];
    expect((await request({ token })).status).toBe(401);
    expect((await request({ token: await accountToken(member) })).status).toBe(200);
    expect(mockVerifierState).not.toHaveBeenCalled();
    const anonymousWhileOff = await request();
    expect(anonymousWhileOff.status).toBe(401);
    expect(anonymousWhileOff.headers.get('WWW-Authenticate')).toBeNull();
    expect((await (await getResourceMetadata()).json()).scopes_supported).not.toContain(scope);

    process.env[PERMISSION_POLICY_UTS_AUTH_ENV] = 'true';
    expect((await request({ token })).status).toBe(200);
    expect((await (await getResourceMetadata()).json()).scopes_supported).toContain(scope);
  });

  test.each(['legacy-and-uts-additive', 'legacy-and-uts', 'uts-only'])(
    'advertises UTS only to requests without credentials in %s mode',
    async mode => {
      process.env.KILO_API_BEARER_ACCEPT = mode;
      const discovery = await request();
      expect(discovery.status).toBe(401);
      expect(discovery.headers.get('WWW-Authenticate')).toBe(
        `Bearer resource_metadata="${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource"`
      );
      const refused = await request({ token: await tokenFor({ sid: revokedSession }) });
      expect(refused.status).toBe(401);
      expect(refused.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    }
  );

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
            { schema_version: 1, tools: { browser_open: 'ask' } },
            { schema_version: 1, tools: { browser_open: 'deny' } },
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

test('returns a disabled envelope and matches only the exact opaque tag', async () => {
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
    { schema_version: 1, tools: { browser_open: 'ask' } },
    { schema_version: 1, tools: { browser_open: 'deny' } },
  ]);

  for (const query of ['', '?os=linux', '?os=other']) {
    const generic = await (await request({ token, query })).json();
    expect(generic.policy.agent_permissions.layers).toEqual([
      { schema_version: 1, tools: { browser_open: 'ask' } },
    ]);
  }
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

test('only opted-in profiles report enrollment and only allowlisted Enterprise organizations are managed', async () => {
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
});

test('locks only affected members of allowlisted organizations without changing the v1 policy document', async () => {
  jest.replaceProperty(process, 'env', { ...process.env, KILO_ORG_LOCK_ENABLED: 'true' });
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
  jest.replaceProperty(process, 'env', { ...process.env, KILO_ORG_LOCK_ENABLED: 'true' });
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
  jest.replaceProperty(process, 'env', { ...process.env, KILO_ORG_LOCK_ENABLED: 'true' });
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
  expect(await blocked.json()).toMatchObject({
    organizations: [{ id: child }],
    clientContext: {
      status: 'available',
      lockedOrganizationId: organizationId,
      lockedOrganization: { name: 'Permission policy route', status: 'access_blocked' },
    },
  });
});

test('delegated Chat and Event credentials can still load plain profile but not the account-policy context', async () => {
  const legacyEventToken = async (user: User) => {
    const issuance = await issueKiloChatEventServiceToken({ user, cookieHeader: null });
    if (issuance.kind !== 'issued') throw new Error('Expected the legacy Event mint');
    return issuance.response;
  };
  for (const mint of [createKiloChatTokenResponse, legacyEventToken]) {
    const { token } = await mint(member);
    const plain = await requestProfile({ token, includeContext: false });
    expect(plain.status).toBe(200);
    expect(await plain.json()).not.toHaveProperty('clientContext');
    const optedIn = await requestProfile({ token });
    expect(optedIn.status).toBe(401);
    expect(await optedIn.json()).not.toHaveProperty('clientContext');
  }
});

test('lock rollout is default off and legacy policy edits cannot erase a stored lock', async () => {
  await setAllowlist();
  const token = await accountToken(member);
  const name = 'Legacy-compatible lock';
  const document = { disable_telemetry: true };
  const env = jest.replaceProperty(process, 'env', { ...process.env, KILO_ORG_LOCK_ENABLED: '' });
  await expect(
    seed('client_configuration', name, document, organizationId, true)
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  env.replaceValue({ ...process.env, KILO_ORG_LOCK_ENABLED: 'true' });
  const policyId = await seed('client_configuration', name, document, organizationId, true);
  await link({ type: 'default' }, 'client_configuration', policyId);
  const [row] = await db
    .select()
    .from(organization_named_policies)
    .where(eq(organization_named_policies.id, policyId));
  expect(row).toMatchObject({ restrict_to_organization: true, schema_version: 1 });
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
  env.replaceValue({ ...process.env, KILO_ORG_LOCK_ENABLED: '' });
  await expect(
    updateNamedOrganizationPolicy(adminAccess(organizationId), policyId, {
      restrictToOrganization: false,
    })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: { lockedOrganizationId: null },
  });
  env.replaceValue({ ...process.env, KILO_ORG_LOCK_ENABLED: 'true' });
  await updateNamedOrganizationPolicy(adminAccess(organizationId), policyId, {
    restrictToOrganization: false,
  });
  expect(await (await requestProfile({ token })).json()).toMatchObject({
    clientContext: { lockedOrganizationId: null },
  });
});

test('does not authorize client context when an attached lock policy document fails validation', async () => {
  jest.replaceProperty(process, 'env', { ...process.env, KILO_ORG_LOCK_ENABLED: 'true' });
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
