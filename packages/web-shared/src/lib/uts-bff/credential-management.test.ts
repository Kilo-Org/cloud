import { createBotKeyString, createPatString } from '@kilocode/verify';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import { CREDENTIAL_SESSION_HEADER } from '@kilocode/web-shared/lib/uts-bff/credential-wire';
import type {
  manageAccountCredential as ManageAccountCredential,
  manageDeviceGrants as ManageDeviceGrants,
  manageOrgOidcPolicies as ManageOrgOidcPolicies,
  getSandboxCredentialAccess as GetSandboxCredentialAccess,
  listSignedInDevicesForRender as ListSignedInDevicesForRender,
  listPatsForRender as ListPatsForRender,
} from './credential-management';

const mockAuth = jest.fn();
const mockMint = jest.fn();
const mockListDevices = jest.fn();
const mockRevokeDevice = jest.fn();
const mockBrowserAuthority = jest.fn();
const mockOrgMembership = jest.fn();
const mockUserMemberships = jest.fn();
const mockMembershipRole = jest.fn();
const mockFindOrgSsoStatus = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  readDb: {},
}));
jest.mock('@kilocode/worker-utils/organization-sso', () => ({
  findEffectiveOrganizationSsoStatus: mockFindOrgSsoStatus,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: mockAuth,
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
  get SANDBOX_V1_ENABLED_IDS() {
    return process.env.SANDBOX_V1_ENABLED_IDS ?? '';
  },
}));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipRowsWithOrganization: mockOrgMembership,
  loadEffectiveMembershipNames: mockUserMemberships,
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  effectiveMembershipRole: mockMembershipRole,
}));
jest.mock('./web-browser-authority', () => ({
  readBrowserAuthority: mockBrowserAuthority,
  browserReservationIsLive: (authority: { reservation_live?: boolean }) =>
    authority.reservation_live === true,
}));
let setupAppOrigin = 'http://app.example.test';
const mintSignals: (AbortSignal | undefined)[] = [];

jest.mock('./browser-session', () => ({
  ...jest.requireActual('./browser-session'),
  existingBrowserSessionSetup: () => ({
    environment: 'development',
    appOrigin: setupAppOrigin,
    issuer: UTS,
    cookies: { session: 'kilo-uts-session' },
    client: {
      mintAccountToken: mockMint,
      mintAccountTokenWithDeadline: async (
        handle: string,
        target: unknown,
        signal?: AbortSignal
      ) => {
        mintSignals.push(signal);
        const minted = await mockMint(handle, target);
        return minted.kind === 'ok'
          ? { kind: 'ok', value: { token: minted.value, sessionDeadline: null } }
          : minted;
      },
      listDevices: mockListDevices,
      revokeDevice: mockRevokeDevice,
    },
  }),
}));

const WEB = 'http://localhost:3000';
const UTS = 'http://localhost:8800';
const PAT_SCOPE = 'uts:pats.manage';
const BOT_SCOPE = 'uts:bot-keys.manage';
const INFERENCE = 'kilo-gateway:inference';
const SUBJECT = 'synthetic-user';
const SID = randomUUID();
const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const KEY = randomUUID();
const HANDLE = 'A'.repeat(43);
const PAT = createPatString();
const BOT = createBotKeyString();
const bot = { kind: 'bot', orgId: ORG } as const;
const pat = { kind: 'pat' } as const;
const list = { action: 'list' } as const;
const create = { action: 'create' } as const;

let manage: typeof ManageAccountCredential;
let manageDevices: typeof ManageDeviceGrants;
let manageOidc: typeof ManageOrgOidcPolicies;
let getSandboxAccess: typeof GetSandboxCredentialAccess;
let listDevicesForRender: typeof ListSignedInDevicesForRender;
let listPatsRender: typeof ListPatsForRender;
const fixtureGeneration = {
  kind: 'current',
  credential: `${HANDLE}.none`,
  authority: { user_id: SUBJECT, family: 'uts', generation: randomUUID() },
};
const fixtureAuth = {
  user: { id: SUBJECT, is_admin: true },
  browserSessionFamily: 'uts' as const,
  webSessionId: SID,
  webSessionPepper: null,
  utsBrowserSession: {
    handle: HANDLE,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    generation: fixtureGeneration.authority.generation,
    reservationLive: false,
    sso: null,
  },
};
const summary = {
  id: KEY,
  name: 'Synthetic key',
  audience: 'kilo-gateway',
  scope: INFERENCE,
  org: null,
  last_four: PAT.slice(-4),
  created_at: '2026-11-30T12:00:00Z',
  expires_at: '2026-12-01T12:00:00Z',
};

async function accountBearer(scope: string, org?: string, sub = SUBJECT) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: UTS,
    aud: 'uts',
    sub,
    client_id: 'kilo-web',
    sid: SID,
    scope,
    ...(org ? { org } : {}),
    iat: now,
    exp: now + 600,
    env: 'development',
    jti: randomUUID(),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
}

function request(method = 'GET', body?: unknown, origin = WEB) {
  return new Request(`${WEB}/api/account/pats`, {
    method,
    headers: {
      origin,
      'content-type': 'application/json',
      [CREDENTIAL_SESSION_HEADER]: credentialSessionRef(fixtureGeneration.authority.generation),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeAll(async () => {
  // This module must load after its eagerly imported BFF and session mocks are installed.
  ({
    manageAccountCredential: manage,
    manageDeviceGrants: manageDevices,
    manageOrgOidcPolicies: manageOidc,
    getSandboxCredentialAccess: getSandboxAccess,
    listSignedInDevicesForRender: listDevicesForRender,
    listPatsForRender: listPatsRender,
  } = await import('./credential-management'));
});

beforeEach(() => {
  jest.resetAllMocks();
  setupAppOrigin = WEB;
  mockAuth.mockResolvedValue(fixtureAuth);
  mockBrowserAuthority.mockResolvedValue(fixtureGeneration);
  mockOrgMembership.mockResolvedValue([]);
  mockUserMemberships.mockResolvedValue([]);
  mockFindOrgSsoStatus.mockResolvedValue('not_required');
  jest.spyOn(globalThis, 'fetch');
});

afterEach(() => jest.restoreAllMocks());

it('requires same-origin writes and rejects unknown create fields', async () => {
  expect(
    (await manage(request('POST', { name: 'New' }, 'https://other.test'), pat, create)).status
  ).toBe(403);
  expect(mockAuth).not.toHaveBeenCalled();
  expect(
    (await manage(request('POST', { name: 'New', scope: 'kilo-api:profile.read' }), pat, create))
      .status
  ).toBe(400);
  expect(mockMint).not.toHaveBeenCalled();
});

it('requires UTS browser authority, without crossing into a legacy session', async () => {
  mockAuth.mockResolvedValueOnce({ user: fixtureAuth.user });
  expect(await (await manage(request(), pat, list)).json()).toEqual({
    error: 'uts_session_stale',
  });
  mockMint.mockResolvedValueOnce({
    kind: 'ok',
    value: await accountBearer(PAT_SCOPE, undefined, 'other-user'),
  });
  expect((await manage(request(), pat, list)).status).toBe(503);
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects every action from an expired browser session before reading authority', async () => {
  mockAuth.mockResolvedValue({
    ...fixtureAuth,
    utsBrowserSession: {
      ...fixtureAuth.utsBrowserSession,
      expiresAt: Math.floor(Date.now() / 1000) - 1,
    },
  });
  const response = await manage(request(), pat, list);
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'uts_session_stale' });
  expect(mockMint).not.toHaveBeenCalled();
  expect(mockBrowserAuthority).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects every action from a card rendered before a replacement account signed in', async () => {
  mockAuth.mockResolvedValue({
    ...fixtureAuth,
    utsBrowserSession: { ...fixtureAuth.utsBrowserSession, generation: randomUUID() },
  });
  const refusals = await Promise.all([
    manage(request(), pat, list),
    manage(request('POST', { name: 'Stale' }), pat, create),
    manage(request('POST'), bot, { action: 'keep', id: KEY }),
    manage(request('DELETE'), pat, { action: 'revoke', id: KEY }),
  ]);
  for (const response of refusals) {
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'uts_session_stale' });
  }
  expect(mockMint).not.toHaveBeenCalled();
  expect(mockBrowserAuthority).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('refuses a credential when a sign-out reservation lands while the issuer authenticates', async () => {
  mockAuth.mockImplementation(async () => {
    // A sign-out reserved this generation while the auth read's issuer call was in flight.
    mockBrowserAuthority.mockResolvedValue({
      ...fixtureGeneration,
      authority: { ...fixtureGeneration.authority, reservation_live: true },
    });
    return fixtureAuth;
  });
  const refused = await manage(request('POST', { name: 'New' }), pat, create);
  expect(refused.status).toBe(401);
  expect(await refused.json()).toEqual({ error: 'uts_session_stale' });
  expect(mockMint).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('derives the authority cookie security flag from the browser session setup origin', async () => {
  setupAppOrigin = 'https://app.kilo.ai';
  mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE) });
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ pats: [] }));
  const response = await manage(
    new Request('https://app.kilo.ai/api/account/pats', {
      headers: {
        origin: setupAppOrigin,
        [CREDENTIAL_SESSION_HEADER]: credentialSessionRef(fixtureGeneration.authority.generation),
      },
    }),
    pat,
    list
  );
  expect(response.status).toBe(200);
  expect(mockBrowserAuthority).toHaveBeenCalledWith(null, true);
});

it('keeps the authority cookie secure with a production runtime and loopback setup', async () => {
  setupAppOrigin = WEB;
  mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE) });
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ pats: [] }));
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
  delete env.VERCEL;
  delete env.VERCEL_ENV;
  delete env.VERCEL_TARGET_ENV;
  delete env.APP_URL_OVERRIDE;
  const replaced = jest.replaceProperty(process, 'env', env);
  try {
    const response = await manage(request(), pat, list);
    expect(response.status).toBe(200);
    expect(mockBrowserAuthority).toHaveBeenCalledWith(null, true);
  } finally {
    replaced.restore();
  }
});

it('returns only the deliberate PAT create value, then lists and revokes without it in management mode', async () => {
  const bearer = await accountBearer(PAT_SCOPE);
  mockMint.mockResolvedValue({ kind: 'ok', value: bearer });
  jest.mocked(fetch).mockResolvedValueOnce(
    Response.json(
      { ...summary, token: PAT },
      {
        status: 201,
        headers: { 'Set-Cookie': `internal=${bearer}` },
      }
    )
  );
  const created = await manage(request('POST', { name: 'New', expires_in_days: 12 }), pat, create);
  expect(created.status).toBe(201);
  expect(created.headers.get('cache-control')).toBe('no-store');
  expect(created.headers.has('set-cookie')).toBe(false);
  expect(await created.json()).toEqual({ token: PAT });
  expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: PAT_SCOPE });
  expect(fetch).toHaveBeenCalledWith(
    `${UTS}/account/pats`,
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: expect.objectContaining({ authorization: `Bearer ${bearer}` }),
      body: JSON.stringify({ name: 'New', expires_in_days: 12, scope: INFERENCE }),
    })
  );

  jest
    .mocked(fetch)
    .mockResolvedValueOnce(Response.json({ pats: [{ ...summary, last_used_at: null }] }));
  const listed = await manage(request(), pat, list);
  expect(await listed.json()).toEqual({
    keys: [
      {
        id: KEY,
        name: summary.name,
        scope: INFERENCE,
        org: null,
        last_four: summary.last_four,
        expires_at: summary.expires_at,
        last_used_at: null,
      },
    ],
  });
  jest.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect((await manage(request('DELETE'), pat, { action: 'revoke', id: KEY })).status).toBe(204);
  expect(fetch).toHaveBeenLastCalledWith(
    `${UTS}/account/pats/${KEY}`,
    expect.objectContaining({ method: 'DELETE' })
  );
});

it('cancels an unused issuer response without waiting for its body', async () => {
  mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE) });
  const cancel = jest.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(new Response(body, { status: 429, headers: { 'Retry-After': '30' } }));

  const result = await manage(request(), pat, list);
  expect(result.status).toBe(429);
  expect(result.headers.get('retry-after')).toBe('30');
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('does not disclose a login bearer even if a malformed issuer response puts it in the token field', async () => {
  const bearer = await accountBearer(PAT_SCOPE);
  mockMint.mockResolvedValue({ kind: 'ok', value: bearer });
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(
      Response.json({ ...summary, last_four: bearer.slice(-4), token: bearer }, { status: 201 })
    );
  const result = await manage(request('POST', { name: 'New' }), pat, create);
  expect(result.status).toBe(503);
  expect(await result.text()).not.toContain(bearer);
});

it('does not disclose a created credential after the browser generation is retired', async () => {
  mockBrowserAuthority.mockResolvedValueOnce({ kind: 'ended' });
  mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE) });
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(Response.json({ ...summary, token: PAT }, { status: 201 }));
  const result = await manage(request('POST', { name: 'New' }), pat, create);
  expect(result.status).toBe(401);
  expect(await result.text()).not.toContain(PAT);
});

it('requires an actual owner/admin of the selected organization; a platform role cannot stand in', async () => {
  expect((await manage(request(), bot, list)).status).toBe(403);
  expect(mockOrgMembership).toHaveBeenCalledWith(SUBJECT, ORG);
  expect(mockMembershipRole).toHaveBeenCalledWith([]);
  expect(mockMint).not.toHaveBeenCalled();
  mockMembershipRole.mockReturnValue('owner');
  mockMint.mockResolvedValueOnce({ kind: 'ok', value: await accountBearer(BOT_SCOPE, OTHER_ORG) });
  expect((await manage(request(), bot, list)).status).toBe(503);
  expect(fetch).not.toHaveBeenCalled();
});

it('forwards an optional bot_user_id filter when listing bot keys and OIDC policies', async () => {
  mockMembershipRole.mockReturnValue('owner');
  mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(BOT_SCOPE, ORG) });
  const botUserId = `bot-sa-${randomUUID()}`;
  const legacyBotUserId = 'bot-user-1';
  const listRequest = (query: string) =>
    new Request(`${WEB}/api/organizations/${ORG}/bot-keys${query}`, {
      headers: {
        origin: WEB,
        [CREDENTIAL_SESSION_HEADER]: credentialSessionRef(fixtureGeneration.authority.generation),
      },
    });

  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ bot_keys: [] }));
  const filteredKeys = await manage(listRequest(`?bot_user_id=${botUserId}`), bot, list);
  expect(filteredKeys.status).toBe(200);
  expect(fetch).toHaveBeenLastCalledWith(
    `${UTS}/account/orgs/${ORG}/bot-keys?bot_user_id=${botUserId}`,
    expect.objectContaining({ method: 'GET' })
  );

  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ bot_keys: [] }));
  const legacyFilteredKeys = await manage(
    listRequest(`?bot_user_id=${legacyBotUserId}`),
    bot,
    list
  );
  expect(legacyFilteredKeys.status).toBe(200);
  expect(fetch).toHaveBeenLastCalledWith(
    `${UTS}/account/orgs/${ORG}/bot-keys?bot_user_id=${legacyBotUserId}`,
    expect.objectContaining({ method: 'GET' })
  );

  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ bot_keys: [] }));
  const unfilteredKeys = await manage(listRequest(''), bot, list);
  expect(unfilteredKeys.status).toBe(200);
  expect(fetch).toHaveBeenLastCalledWith(
    `${UTS}/account/orgs/${ORG}/bot-keys`,
    expect.objectContaining({ method: 'GET' })
  );

  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ policies: [] }));
  const filteredPolicies = await manageOidc(listRequest(`?bot_user_id=${botUserId}`), ORG, list);
  expect(filteredPolicies.status).toBe(200);
  expect(fetch).toHaveBeenLastCalledWith(
    `${UTS}/account/orgs/${ORG}/oidc-policies?bot_user_id=${botUserId}`,
    expect.objectContaining({ method: 'GET' })
  );

  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ policies: [] }));
  const legacyFilteredPolicies = await manageOidc(
    listRequest(`?bot_user_id=${legacyBotUserId}`),
    ORG,
    list
  );
  expect(legacyFilteredPolicies.status).toBe(200);
  expect(fetch).toHaveBeenLastCalledWith(
    `${UTS}/account/orgs/${ORG}/oidc-policies?bot_user_id=${legacyBotUserId}`,
    expect.objectContaining({ method: 'GET' })
  );

  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ policies: [] }));
  const unfilteredPolicies = await manageOidc(listRequest(''), ORG, list);
  expect(unfilteredPolicies.status).toBe(200);
  expect(fetch).toHaveBeenLastCalledWith(
    `${UTS}/account/orgs/${ORG}/oidc-policies`,
    expect.objectContaining({ method: 'GET' })
  );
});

it('rejects malformed bot_user_id list filters before minting or calling UTS', async () => {
  mockMembershipRole.mockReturnValue('owner');
  const malformed = ['?bot_user_id=', `?bot_user_id=${'x'.repeat(129)}`];
  for (const query of malformed) {
    const request = new Request(`${WEB}/api/organizations/${ORG}/bot-keys${query}`, {
      headers: {
        origin: WEB,
        [CREDENTIAL_SESSION_HEADER]: credentialSessionRef(fixtureGeneration.authority.generation),
      },
    });
    const keysResponse = await manage(request, bot, list);
    expect(keysResponse.status).toBe(400);
    expect(await keysResponse.json()).toEqual({ error: 'invalid_credential' });
    const policiesResponse = await manageOidc(request, ORG, list);
    expect(policiesResponse.status).toBe(400);
    expect(await policiesResponse.json()).toEqual({ error: 'invalid_credential' });
  }
  expect(mockMint).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps an organization key by id only under its scoped browser session and honours the Tier B gate', async () => {
  mockMembershipRole.mockReturnValue('admin');
  mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(BOT_SCOPE, ORG) });
  const createdBot = {
    ...summary,
    org: ORG,
    created_by: SUBJECT,
    last_four: BOT.slice(-4),
    token: BOT,
  };
  const missingBot = await manage(request('POST', { name: 'New' }), bot, create);
  expect(missingBot.status).toBe(400);
  expect(await missingBot.json()).toEqual({ error: 'invalid_credential' });
  jest.mocked(fetch).mockResolvedValueOnce(Response.json(createdBot, { status: 201 }));
  const boundRequest = request('POST', {
    name: 'New',
    bot_user_id: 'bot-sa-11111111-1111-4111-8111-111111111111',
  });
  expect(await (await manage(boundRequest, bot, create)).json()).toEqual({
    token: BOT,
  });
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(
      Response.json(
        { error: 'insufficient_user_authentication', details: 'not sent' },
        { status: 401 }
      )
    );
  const result = await manage(request('POST'), bot, { action: 'keep', id: KEY });
  expect(result.status).toBe(401);
  expect(await result.json()).toEqual({ error: 'insufficient_user_authentication' });
  expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: BOT_SCOPE, org: ORG });
  expect(fetch).toHaveBeenLastCalledWith(
    `${UTS}/account/orgs/${ORG}/bot-keys/${KEY}/keep`,
    expect.objectContaining({ method: 'POST' })
  );
});

const SANDBOX_USE = 'cloud-agent-next:sandboxes.v1.use';

it('returns admitted live effective organizations once, including inherited memberships', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    mockUserMemberships.mockResolvedValue([
      { role: 'owner', organizationId: ORG, name: 'First' },
      { role: 'member', organizationId: ORG, name: 'First' },
      { role: 'member', organizationId: OTHER_ORG, name: 'Second' },
    ]);
    expect(await getSandboxAccess(SUBJECT)).toEqual({
      personal: false,
      organizations: [
        { id: ORG, name: 'First', sandboxEnabled: true },
        { id: OTHER_ORG, name: 'Second', sandboxEnabled: false },
      ],
    });
    expect(mockUserMemberships).toHaveBeenCalledWith(SUBJECT);
    process.env.SANDBOX_V1_ENABLED_IDS = SUBJECT;
    expect(await getSandboxAccess(SUBJECT)).toEqual({
      personal: true,
      organizations: [
        { id: ORG, name: 'First', sandboxEnabled: true },
        { id: OTHER_ORG, name: 'Second', sandboxEnabled: true },
      ],
    });
    process.env.SANDBOX_V1_ENABLED_IDS = '*';
    expect(await getSandboxAccess(SUBJECT)).toEqual({
      personal: true,
      organizations: [
        { id: ORG, name: 'First', sandboxEnabled: true },
        { id: OTHER_ORG, name: 'Second', sandboxEnabled: true },
      ],
    });
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('still loads member organizations for inference PATs when sandbox rollout disables them', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = 'another-user';
  try {
    mockUserMemberships.mockResolvedValue([{ role: 'owner', organizationId: ORG, name: 'First' }]);
    expect(await getSandboxAccess(SUBJECT)).toEqual({
      personal: false,
      organizations: [{ id: ORG, name: 'First', sandboxEnabled: false }],
    });
    expect(mockUserMemberships).toHaveBeenCalledWith(SUBJECT);
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it.each([
  { enabled: ORG, personal: false },
  { enabled: SUBJECT, personal: true },
])(
  'keeps personal access $personal when the organization lookup fails',
  async ({ enabled, personal }) => {
    process.env.SANDBOX_V1_ENABLED_IDS = enabled;
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockUserMemberships.mockRejectedValueOnce(new Error('database unavailable'));
      expect(await getSandboxAccess(SUBJECT)).toEqual({
        personal,
        organizations: [],
        organizationsUnavailable: true,
      });
      expect(error).toHaveBeenCalledWith(
        JSON.stringify({ event: 'web.uts_bff.sandbox_memberships_unavailable' })
      );
    } finally {
      delete process.env.SANDBOX_V1_ENABLED_IDS;
    }
  }
);

it('creates an org sandbox PAT for an admitted effective member with an org-bound bearer', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    mockOrgMembership.mockResolvedValue([
      { organizationId: ORG, membershipOrganizationId: OTHER_ORG },
    ]);
    const bearer = await accountBearer(PAT_SCOPE, ORG);
    mockMint.mockResolvedValue({ kind: 'ok', value: bearer });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json(
          { ...summary, audience: 'cloud-agent-next', scope: SANDBOX_USE, org: ORG, token: PAT },
          { status: 201 }
        )
      );
    const created = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE, org: ORG }),
      pat,
      create
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ token: PAT });
    expect(mockOrgMembership).toHaveBeenCalledWith(SUBJECT, ORG);
    expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: PAT_SCOPE, org: ORG });
    expect(fetch).toHaveBeenCalledWith(
      `${UTS}/account/pats`,
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: `Bearer ${bearer}` }),
        body: JSON.stringify({ name: 'Sandbox', org: ORG, scope: SANDBOX_USE }),
      })
    );
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('canonicalizes an uppercase organization before checking membership, minting, and validating', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    mockOrgMembership.mockResolvedValue([{ organizationId: ORG }]);
    const minted = await accountBearer(PAT_SCOPE, ORG);
    mockMint.mockResolvedValue({ kind: 'ok', value: minted });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json(
          { ...summary, audience: 'cloud-agent-next', scope: SANDBOX_USE, org: ORG, token: PAT },
          { status: 201 }
        )
      );
    const created = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE, org: ORG.toUpperCase() }),
      pat,
      create
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ token: PAT });
    expect(mockOrgMembership).toHaveBeenCalledWith(SUBJECT, ORG);
    expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: PAT_SCOPE, org: ORG });
    expect(fetch).toHaveBeenCalledWith(
      `${UTS}/account/pats`,
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: `Bearer ${minted}` }),
        body: JSON.stringify({ name: 'Sandbox', org: ORG, scope: SANDBOX_USE }),
      })
    );
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('rejects nonmembers and unlisted organizations before minting', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    const nonmember = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE, org: ORG }),
      pat,
      create
    );
    expect(nonmember.status).toBe(403);
    const unlisted = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE, org: OTHER_ORG }),
      pat,
      create
    );
    expect(unlisted.status).toBe(403);
    expect(mockOrgMembership).toHaveBeenCalledTimes(1);
    expect(mockMint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('requires live membership even when the user is personally allowlisted', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = SUBJECT;
  try {
    const response = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE, org: ORG }),
      pat,
      create
    );
    expect(response.status).toBe(403);
    expect(mockOrgMembership).toHaveBeenCalledWith(SUBJECT, ORG);
    expect(mockMint).not.toHaveBeenCalled();
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('rejects an account bearer bound to a different organization', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    mockOrgMembership.mockResolvedValue([{ organizationId: ORG }]);
    mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE, OTHER_ORG) });
    const response = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE, org: ORG }),
      pat,
      create
    );
    expect(response.status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('does not allow an organization rollout to create a personal sandbox PAT', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    const response = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE }),
      pat,
      create
    );
    expect(response.status).toBe(403);
    expect(mockMint).not.toHaveBeenCalled();
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('creates a multi-scope org PAT and forwards org_sso_required refusal from UTS', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    mockOrgMembership.mockResolvedValue([{ organizationId: ORG }]);
    const bearer = await accountBearer(PAT_SCOPE, ORG);
    mockMint.mockResolvedValue({ kind: 'ok', value: bearer });
    jest.mocked(fetch).mockResolvedValueOnce(
      Response.json(
        {
          ...summary,
          audience: 'cloud-agent-next',
          scope: SANDBOX_USE,
          scopes: [SANDBOX_USE, INFERENCE],
          org: ORG,
          token: PAT,
        },
        { status: 201 }
      )
    );
    const created = await manage(
      request('POST', { name: 'All-in-one', scopes: [INFERENCE, SANDBOX_USE], org: ORG }),
      pat,
      create
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ token: PAT });
    expect(fetch).toHaveBeenCalledWith(
      `${UTS}/account/pats`,
      expect.objectContaining({
        body: JSON.stringify({
          name: 'All-in-one',
          org: ORG,
          scopes: [SANDBOX_USE, INFERENCE],
        }),
      })
    );

    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ error: 'org_sso_required' }, { status: 403 }));
    const ssoBlocked = await manage(
      request('POST', { name: 'SSO Org', scopes: [INFERENCE], org: ORG }),
      pat,
      create
    );
    expect(ssoBlocked.status).toBe(403);
    expect(await ssoBlocked.json()).toEqual({ error: 'org_sso_required' });

    // UTS `/token` maps internal `org_denied` to wire `access_denied` (403) when minting an
    // org-bound management bearer without SSO proof; live membership passed, so the BFF surfaces
    // `org_sso_required`.
    mockFindOrgSsoStatus.mockResolvedValueOnce('required');
    mockMint.mockResolvedValueOnce({
      kind: 'failed',
      reason: 'refused',
      error: 'access_denied',
      httpStatus: 403,
    });
    const mintSsoBlocked = await manage(
      request('POST', { name: 'SSO Org Mint', scopes: [INFERENCE], org: ORG }),
      pat,
      create
    );
    expect(mintSsoBlocked.status).toBe(403);
    expect(await mintSsoBlocked.json()).toEqual({ error: 'org_sso_required' });
    expect(mockFindOrgSsoStatus).toHaveBeenCalledWith(expect.anything(), ORG);
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('rechecks membership after the access list was loaded', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    mockUserMemberships.mockResolvedValue([{ role: 'owner', organizationId: ORG, name: 'First' }]);
    expect((await getSandboxAccess(SUBJECT)).organizations).toEqual([
      { id: ORG, name: 'First', sandboxEnabled: true },
    ]);
    expect(
      (
        await manage(
          request('POST', { name: 'Sandbox', scope: SANDBOX_USE, org: ORG }),
          pat,
          create
        )
      ).status
    ).toBe(403);
    expect(mockOrgMembership).toHaveBeenCalledWith(SUBJECT, ORG);
    expect(mockMint).not.toHaveBeenCalled();
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('does not disclose an org PAT when the issuer returns another organization', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = ORG;
  try {
    mockOrgMembership.mockResolvedValue([{ organizationId: ORG }]);
    mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE, ORG) });
    jest.mocked(fetch).mockResolvedValueOnce(
      Response.json(
        {
          ...summary,
          audience: 'cloud-agent-next',
          scope: SANDBOX_USE,
          org: OTHER_ORG,
          token: PAT,
        },
        { status: 201 }
      )
    );
    const response = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE, org: ORG }),
      pat,
      create
    );
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(PAT);
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('rejects client-selected organizations for inference PATs and bot keys', async () => {
  mockMembershipRole.mockReturnValue('owner');
  expect((await manage(request('POST', { name: 'Inference', org: ORG }), pat, create)).status).toBe(
    403
  );
  expect((await manage(request('POST', { name: 'Bot', org: OTHER_ORG }), bot, create)).status).toBe(
    403
  );
  expect(mockMint).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('requires live membership for a wildcard organization sandbox PAT', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = '*';
  try {
    const input = { name: 'Sandbox', scope: SANDBOX_USE, org: ORG };
    const denied = await manage(request('POST', input), pat, create);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'credential_access_denied' });
    expect(mockMint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    mockOrgMembership.mockResolvedValueOnce([{ organizationId: ORG }]);
    mockMint.mockResolvedValueOnce({ kind: 'ok', value: await accountBearer(PAT_SCOPE, ORG) });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json(
          { ...summary, audience: 'cloud-agent-next', scope: SANDBOX_USE, org: ORG, token: PAT },
          { status: 201 }
        )
      );
    const created = await manage(request('POST', input), pat, create);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ token: PAT });
    expect(mockOrgMembership).toHaveBeenCalledTimes(2);
    expect(mockOrgMembership).toHaveBeenLastCalledWith(SUBJECT, ORG);
    expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: PAT_SCOPE, org: ORG });
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('allows a wildcard personal sandbox PAT', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = '*';
  try {
    mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE) });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json(
          { ...summary, audience: 'cloud-agent-next', scope: SANDBOX_USE, token: PAT },
          { status: 201 }
        )
      );
    expect(
      (await manage(request('POST', { name: 'Sandbox', scope: SANDBOX_USE }), pat, create)).status
    ).toBe(201);
    expect(mockOrgMembership).not.toHaveBeenCalled();
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('refuses a sandbox capability PAT before UTS when the rollout names nobody', async () => {
  const refused = await manage(
    request('POST', { name: 'Sandbox', scope: SANDBOX_USE }),
    pat,
    create
  );
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({ error: 'credential_access_denied' });
  expect(mockMint).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('mints a sandbox capability PAT only for a named user, and asserts the echoed scope', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = SUBJECT;
  try {
    mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE) });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json(
          { ...summary, audience: 'cloud-agent-next', scope: SANDBOX_USE, token: PAT },
          { status: 201 }
        )
      );
    const created = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE }),
      pat,
      create
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ token: PAT });
    expect(fetch).toHaveBeenCalledWith(
      `${UTS}/account/pats`,
      expect.objectContaining({
        body: JSON.stringify({ name: 'Sandbox', scope: SANDBOX_USE }),
      })
    );
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('does not forward a sandbox credential whose issuer answer names another scope', async () => {
  process.env.SANDBOX_V1_ENABLED_IDS = '*';
  try {
    mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE) });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ ...summary, scope: INFERENCE, token: PAT }, { status: 201 })
      );
    const created = await manage(
      request('POST', { name: 'Sandbox', scope: SANDBOX_USE }),
      pat,
      create
    );
    expect(created.status).toBe(503);
    expect(await created.json()).toEqual({ error: 'credentials_unavailable' });
  } finally {
    delete process.env.SANDBOX_V1_ENABLED_IDS;
  }
});

it('surfaces a bot user that is not an active organization member instead of access denied', async () => {
  mockMembershipRole.mockReturnValue('admin');
  mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(BOT_SCOPE, ORG) });
  jest.mocked(fetch).mockResolvedValueOnce(
    Response.json(
      {
        error: 'bot_user_not_found',
        error_description: 'the bot user is not an active member of the organization',
      },
      { status: 404 }
    )
  );
  const response = await manage(
    request('POST', {
      name: 'Bot',
      bot_user_id: 'bot-sa-11111111-1111-4111-8111-111111111111',
    }),
    bot,
    create
  );
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'bot_user_not_found' });
});

it('keeps an organization bot key on inference whatever the body names', async () => {
  mockMembershipRole.mockReturnValue('owner');
  const refused = await manage(request('POST', { name: 'Bot', scope: SANDBOX_USE }), bot, create);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({ error: 'credential_access_denied' });
  expect(fetch).not.toHaveBeenCalled();
});

describe('manageOrgOidcPolicies', () => {
  it('admits owners and admins and denies other organization roles', async () => {
    const bearer = await accountBearer(BOT_SCOPE, ORG);
    mockMint.mockResolvedValue({ kind: 'ok', value: bearer });
    jest.mocked(fetch).mockImplementation(async () => Response.json({ policies: [] }));
    for (const role of ['owner', 'admin'] as const) {
      mockMembershipRole.mockReturnValue(role);
      expect((await manageOidc(request(), ORG, list)).status).toBe(200);
    }
    for (const role of ['member', 'billing_manager', null] as const) {
      mockMembershipRole.mockReturnValue(role);
      expect((await manageOidc(request(), ORG, list)).status).toBe(403);
    }
    expect(mockMint).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith(
      `${UTS}/account/orgs/${ORG}/oidc-policies`,
      expect.objectContaining({
        method: 'GET',
        headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      })
    );
  });

  it('cancels an unused OIDC issuer error body and decodes shared and endpoint-specific failures', async () => {
    mockMembershipRole.mockReturnValue('owner');
    mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(BOT_SCOPE, ORG) });
    const cancel = jest.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(new Response(body, { status: 429, headers: { 'Retry-After': '20' } }));

    const rateLimited = await manageOidc(request(), ORG, list);
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get('retry-after')).toBe('20');
    expect(await rateLimited.json()).toEqual({ error: 'credential_rate_limited' });
    expect(cancel).toHaveBeenCalledTimes(1);

    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json(
          { error: 'access_denied', error_description: 'organization requires sso' },
          { status: 403 }
        )
      );
    const ssoRequired = await manageOidc(request(), ORG, list);
    expect(ssoRequired.status).toBe(403);
    expect(await ssoRequired.json()).toEqual({ error: 'org_sso_required' });

    const invalidCancel = jest.fn();
    const invalidBody = new ReadableStream<Uint8Array>({ cancel: invalidCancel });
    jest.mocked(fetch).mockResolvedValueOnce(new Response(invalidBody, { status: 400 }));
    const invalid = await manageOidc(
      request('POST', {
        name: 'Synthetic policy',
        bot_user_id: 'bot-sa-11111111-1111-4111-8111-111111111111',
        issuer: 'https://issuer.example',
        subject_pattern: 'repo:example',
      }),
      ORG,
      create
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'invalid_credential' });
    expect(invalidCancel).toHaveBeenCalledTimes(1);
    expect(jest.mocked(fetch)).toHaveBeenCalledTimes(3);
  });

  it('cancels an unused OIDC revoke 204 response body', async () => {
    mockMembershipRole.mockReturnValue('owner');
    mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(BOT_SCOPE, ORG) });
    const cancel = jest.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const response = new Response(body, { status: 200 });
    Object.defineProperty(response, 'status', { value: 204 });
    jest.mocked(fetch).mockResolvedValueOnce(response);

    const revoked = await manageOidc(request('DELETE'), ORG, { action: 'revoke', id: KEY });
    expect(revoked.status).toBe(204);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('maps an org-denied OIDC mint to org_sso_required only when the organization requires SSO', async () => {
    mockMembershipRole.mockReturnValue('owner');
    mockFindOrgSsoStatus.mockResolvedValueOnce('not_required');
    mockMint.mockResolvedValueOnce({
      kind: 'failed',
      reason: 'refused',
      error: 'org_denied',
      httpStatus: 403,
    });
    const denied = await manageOidc(request(), ORG, list);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'credential_access_denied' });
    expect(mockFindOrgSsoStatus).toHaveBeenCalledWith(expect.anything(), ORG);

    mockFindOrgSsoStatus.mockResolvedValueOnce('required');
    mockMint.mockResolvedValueOnce({
      kind: 'failed',
      reason: 'refused',
      error: 'access_denied',
      httpStatus: 403,
    });
    const ssoRequired = await manageOidc(request(), ORG, list);
    expect(ssoRequired.status).toBe(403);
    expect(await ssoRequired.json()).toEqual({ error: 'org_sso_required' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('listSignedInDevicesForRender', () => {
  const DEVICE = {
    sid: KEY,
    client_id: 'kilo-cli',
    device_label: 'MacBook Pro',
    platform: 'darwin',
    org: null,
    signed_in_at: 1_796_900_000,
    last_used_at: 1_796_910_000,
    expires_at: 1_802_000_000,
  };
  const sessionRef = credentialSessionRef(fixtureGeneration.authority.generation);
  const params = () => ({
    userId: SUBJECT,
    auth: fixtureAuth,
    sessionRef,
    cookieHeader: 'kilo-web-binding=synthetic',
  });

  beforeEach(() => {
    mockListDevices.mockReset();
    mockBrowserAuthority.mockReset();
    mockBrowserAuthority.mockResolvedValue(fixtureGeneration);
  });

  it('lists validated devices after live-session and pre/post authority checks', async () => {
    mockListDevices.mockResolvedValue({ kind: 'ok', value: [DEVICE] });
    await expect(listDevicesForRender(params())).resolves.toEqual({
      status: 'ready',
      devices: [DEVICE],
    });
    expect(mockListDevices).toHaveBeenCalledWith(HANDLE);
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(2);
    expect(mockBrowserAuthority).toHaveBeenCalledWith('kilo-web-binding=synthetic', false);
  });

  it('returns the empty state for an empty successful list', async () => {
    mockListDevices.mockResolvedValue({ kind: 'ok', value: [] });
    await expect(listDevicesForRender(params())).resolves.toEqual({ status: 'empty' });
  });

  it('returns null without seeding errors for stale or non-matching sessions', async () => {
    expect(await listDevicesForRender({ ...params(), sessionRef: null })).toBeNull();
    expect(await listDevicesForRender({ ...params(), sessionRef: 'another-session' })).toBeNull();
    expect(
      await listDevicesForRender({
        ...params(),
        auth: { ...fixtureAuth, browserSessionFamily: 'nextauth' as never },
      })
    ).toBeNull();
    expect(await listDevicesForRender({ ...params(), userId: 'other-user' })).toBeNull();
    expect(
      await listDevicesForRender({
        ...params(),
        auth: {
          ...fixtureAuth,
          utsBrowserSession: {
            ...fixtureAuth.utsBrowserSession,
            expiresAt: Math.floor(Date.now() / 1000) - 1,
          },
        },
      })
    ).toBeNull();
    expect(mockListDevices).not.toHaveBeenCalled();
  });

  it('returns null without reads when the auth user is null or the web session id is missing', async () => {
    mockListDevices.mockResolvedValue({ kind: 'ok', value: [DEVICE] });
    const { webSessionId: _webSessionId, ...withoutWebSession } = fixtureAuth;

    expect(
      await listDevicesForRender({ ...params(), auth: { ...fixtureAuth, user: null } })
    ).toBeNull();
    expect(await listDevicesForRender({ ...params(), auth: withoutWebSession })).toBeNull();
    expect(mockBrowserAuthority).not.toHaveBeenCalled();
    expect(mockListDevices).not.toHaveBeenCalled();
  });

  it('returns null when authority is not current before or after listing', async () => {
    mockBrowserAuthority.mockReset();
    mockBrowserAuthority.mockResolvedValueOnce({ kind: 'ended' });
    expect(await listDevicesForRender(params())).toBeNull();
    expect(mockListDevices).not.toHaveBeenCalled();
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(1);

    mockBrowserAuthority.mockReset();
    mockListDevices.mockResolvedValue({ kind: 'ok', value: [DEVICE] });
    mockBrowserAuthority.mockResolvedValueOnce(fixtureGeneration).mockResolvedValueOnce({
      ...fixtureGeneration,
      authority: { ...fixtureGeneration.authority, reservation_live: true },
    });
    expect(await listDevicesForRender(params())).toBeNull();
    expect(mockListDevices).toHaveBeenCalledTimes(1);
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(2);
  });

  it('returns null for a retryable or failed device list and skips the post check', async () => {
    mockBrowserAuthority.mockReset();
    mockBrowserAuthority.mockResolvedValue(fixtureGeneration);
    mockListDevices.mockResolvedValueOnce({
      kind: 'retryable',
      reason: 'unavailable',
      retryAfterSeconds: 10,
    });
    expect(await listDevicesForRender(params())).toBeNull();
    mockListDevices.mockResolvedValueOnce({
      kind: 'failed',
      reason: 'malformed_response',
      error: null,
      httpStatus: 200,
    });
    expect(await listDevicesForRender(params())).toBeNull();
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(2);
  });

  it('stops without reading authority or listing devices when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      listDevicesForRender({ ...params(), signal: controller.signal })
    ).resolves.toBeNull();
    expect(mockBrowserAuthority).not.toHaveBeenCalled();
    expect(mockListDevices).not.toHaveBeenCalled();
  });

  it('stops before listing when the signal aborts during the pre-check', async () => {
    const controller = new AbortController();
    mockBrowserAuthority.mockImplementationOnce(async () => {
      controller.abort();
      return fixtureGeneration;
    });
    await expect(
      listDevicesForRender({ ...params(), signal: controller.signal })
    ).resolves.toBeNull();
    expect(mockListDevices).not.toHaveBeenCalled();
  });

  it('passes the signal to the device list and discards its result when aborted mid-flight', async () => {
    const controller = new AbortController();
    mockListDevices.mockImplementationOnce(async (_handle: string, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return { kind: 'ok', value: [DEVICE] };
    });
    await expect(
      listDevicesForRender({ ...params(), signal: controller.signal })
    ).resolves.toBeNull();
    expect(mockListDevices).toHaveBeenCalledWith(HANDLE, controller.signal);
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(1);
  });

  it('discards the listed devices when the signal aborts during the post-check', async () => {
    const controller = new AbortController();
    mockListDevices.mockResolvedValue({ kind: 'ok', value: [DEVICE] });
    mockBrowserAuthority
      .mockResolvedValueOnce(fixtureGeneration)
      .mockImplementationOnce(async () => {
        controller.abort();
        return fixtureGeneration;
      });
    await expect(
      listDevicesForRender({ ...params(), signal: controller.signal })
    ).resolves.toBeNull();
    expect(mockListDevices).toHaveBeenCalledWith(HANDLE, controller.signal);
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(2);
  });
});

describe('listPatsForRender', () => {
  const sessionRef = credentialSessionRef(fixtureGeneration.authority.generation);
  const params = () => ({
    userId: SUBJECT,
    auth: fixtureAuth,
    sessionRef,
    cookieHeader: 'kilo-web-binding=synthetic',
  });
  const row = {
    id: KEY,
    name: summary.name,
    scope: INFERENCE,
    org: null,
    last_four: summary.last_four,
    expires_at: summary.expires_at,
    last_used_at: null,
  };

  beforeEach(async () => {
    mockMint.mockResolvedValue({ kind: 'ok', value: await accountBearer(PAT_SCOPE) });
  });

  it('lists validated PATs after live-session, pre-mint and post-list authority checks', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ pats: [{ ...summary, last_used_at: null }] }));
    await expect(listPatsRender(params())).resolves.toEqual([row]);
    expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: PAT_SCOPE });
    expect(fetch).toHaveBeenCalledWith(
      `${UTS}/account/pats`,
      expect.objectContaining({ method: 'GET', redirect: 'error', cache: 'no-store' })
    );
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(2);
    expect(mockBrowserAuthority).toHaveBeenCalledWith('kilo-web-binding=synthetic', false);
  });

  it('never mints when a sign-out reservation landed before the render', async () => {
    mockBrowserAuthority.mockResolvedValue({
      ...fixtureGeneration,
      authority: { ...fixtureGeneration.authority, reservation_live: true },
    });
    expect(await listPatsRender(params())).toBeNull();
    expect(mockMint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns null when the generation retires during the list', async () => {
    mockBrowserAuthority
      .mockResolvedValueOnce(fixtureGeneration)
      .mockResolvedValueOnce({ kind: 'ended' });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ pats: [{ ...summary, last_used_at: null }] }));
    expect(await listPatsRender(params())).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(2);
  });

  it('returns null when the mint is refused', async () => {
    mockMint.mockResolvedValue({
      kind: 'failed',
      reason: 'refused',
      error: 'access_denied',
      httpStatus: 403,
    });
    expect(await listPatsRender(params())).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns null for an unavailable or malformed issuer list', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }));
    expect(await listPatsRender(params())).toBeNull();
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({ pats: [{ id: 'not-a-pat' }] }));
    expect(await listPatsRender(params())).toBeNull();
    jest.mocked(fetch).mockRejectedValueOnce(new Error('network'));
    expect(await listPatsRender(params())).toBeNull();
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(3);
  });

  it('returns null without reads for a stale or non-matching session', async () => {
    const { webSessionId: _webSessionId, ...withoutWebSession } = fixtureAuth;
    expect(await listPatsRender({ ...params(), sessionRef: null })).toBeNull();
    expect(await listPatsRender({ ...params(), sessionRef: 'another-session' })).toBeNull();
    expect(await listPatsRender({ ...params(), userId: 'other-user' })).toBeNull();
    expect(await listPatsRender({ ...params(), auth: withoutWebSession })).toBeNull();
    expect(mockBrowserAuthority).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops without reads when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await listPatsRender({ ...params(), signal: controller.signal })).toBeNull();
    expect(mockBrowserAuthority).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('forwards the abort signal to the PAT mint and cancels when aborted mid-mint', async () => {
    mintSignals.length = 0;
    const controller = new AbortController();
    mockMint.mockImplementationOnce(async () => {
      controller.abort();
      return { kind: 'ok', value: await accountBearer(PAT_SCOPE) };
    });
    expect(await listPatsRender({ ...params(), signal: controller.signal })).toBeNull();
    const mintSignal = mintSignals.at(-1);
    expect(mintSignal).toBeDefined();
    expect(mintSignal?.aborted).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('discards the list when the signal aborts during the fetch and forwards signal to fetch', async () => {
    mintSignals.length = 0;
    const controller = new AbortController();
    let abortedBefore: boolean | undefined;
    jest.mocked(fetch).mockImplementationOnce(async (_url, init) => {
      abortedBefore = init?.signal?.aborted;
      controller.abort();
      return Response.json({ pats: [{ ...summary, last_used_at: null }] });
    });
    expect(await listPatsRender({ ...params(), signal: controller.signal })).toBeNull();
    expect(mintSignals.at(-1)).toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = jest.mocked(fetch).mock.calls[0] ?? [];
    expect(url).toBe(`${UTS}/account/pats`);
    expect(init?.method).toBe('GET');
    expect(abortedBefore).toBe(false);
    expect(init?.signal?.aborted).toBe(true);
    expect(mockBrowserAuthority).toHaveBeenCalledTimes(1);
  });
});

describe('manageDeviceGrants', () => {
  const DEVICE = {
    sid: KEY,
    client_id: 'kilo-cli',
    device_label: 'MacBook Pro',
    platform: 'darwin',
    org: null,
    signed_in_at: 1_796_900_000,
    last_used_at: 1_796_910_000,
    expires_at: 1_802_000_000,
  };

  function deviceRequest(method: 'GET' | 'DELETE', origin = WEB, withHeader = true) {
    const headers: Record<string, string> = { origin };
    if (withHeader) {
      headers[CREDENTIAL_SESSION_HEADER] = credentialSessionRef(
        fixtureGeneration.authority.generation
      );
    }
    return new Request(`${WEB}/api/account/devices`, { method, headers });
  }

  beforeEach(() => {
    mockListDevices.mockReset();
    mockRevokeDevice.mockReset();
  });

  it('lists validated device grants and re-checks browser authority', async () => {
    mockListDevices.mockResolvedValue({ kind: 'ok', value: [DEVICE] });
    const response = await manageDevices(deviceRequest('GET'), { action: 'list' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ devices: [DEVICE] });
    expect(mockListDevices).toHaveBeenCalledWith(HANDLE);
  });

  it('answers 401 uts_session_stale when the session header is missing or stale', async () => {
    const missing = await manageDevices(deviceRequest('GET', WEB, false), { action: 'list' });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'uts_session_stale' });
    expect(mockListDevices).not.toHaveBeenCalled();

    mockListDevices.mockResolvedValue({ kind: 'invalid_session' });
    const stale = await manageDevices(deviceRequest('GET'), { action: 'list' });
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: 'uts_session_stale' });
  });

  it('refuses a device revoke when a sign-out reservation lands while the issuer authenticates', async () => {
    mockAuth.mockImplementation(async () => {
      mockBrowserAuthority.mockResolvedValue({
        ...fixtureGeneration,
        authority: { ...fixtureGeneration.authority, reservation_live: true },
      });
      return fixtureAuth;
    });
    const refused = await manageDevices(deviceRequest('DELETE'), { action: 'revoke', id: KEY });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'uts_session_stale' });
    expect(mockRevokeDevice).not.toHaveBeenCalled();
  });

  it('answers 403 invalid_origin on cross-origin requests', async () => {
    const cross = await manageDevices(deviceRequest('DELETE', 'https://evil.example'), {
      action: 'revoke',
      id: KEY,
    });
    expect(cross.status).toBe(403);
    expect(await cross.json()).toEqual({ error: 'invalid_origin' });
    expect(mockRevokeDevice).not.toHaveBeenCalled();
  });

  it('answers 503 with Retry-After on a retryable failure and 502 on a failed answer', async () => {
    mockListDevices.mockResolvedValue({
      kind: 'retryable',
      reason: 'unavailable',
      retryAfterSeconds: 15,
    });
    const retryable = await manageDevices(deviceRequest('GET'), { action: 'list' });
    expect(retryable.status).toBe(503);
    expect(retryable.headers.get('retry-after')).toBe('15');
    expect(await retryable.json()).toEqual({ error: 'credentials_unavailable' });

    mockListDevices.mockResolvedValue({
      kind: 'failed',
      reason: 'malformed_response',
      error: null,
      httpStatus: 200,
    });
    const terminal = await manageDevices(deviceRequest('GET'), { action: 'list' });
    expect(terminal.status).toBe(502);
    expect(await terminal.json()).toEqual({ error: 'credentials_invalid_response' });
  });

  it('revokes a device grant with 204 and rejects a non-UUID id with 404 before calling UTS', async () => {
    const bad = await manageDevices(deviceRequest('DELETE'), {
      action: 'revoke',
      id: 'not-a-uuid',
    });
    expect(bad.status).toBe(404);
    expect(mockRevokeDevice).not.toHaveBeenCalled();

    mockRevokeDevice.mockResolvedValue({ kind: 'ok', value: null });
    const ok = await manageDevices(deviceRequest('DELETE'), { action: 'revoke', id: KEY });
    expect(ok.status).toBe(204);
    expect(mockRevokeDevice).toHaveBeenCalledWith(HANDLE, KEY);
  });

  it('refuses personal PAT creation when personal_account_disabled is true', async () => {
    mockAuth.mockResolvedValue({
      ...fixtureAuth,
      user: { ...fixtureAuth.user, personal_account_disabled: true },
    });
    const req = new Request(`${WEB}/api/account/pats`, {
      method: 'POST',
      headers: {
        origin: WEB,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-kilo-credential-session': credentialSessionRef(fixtureAuth.utsBrowserSession.generation),
      },
      body: JSON.stringify({ name: 'Personal CI', expires_in_days: 90 }),
    });
    const res = await manage(req, { kind: 'pat' }, { action: 'create' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'credential_access_denied' });
  });
});
