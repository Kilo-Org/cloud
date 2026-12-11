import type { User } from '@kilocode/db/schema';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { TRPCError } from '@trpc/server';
import { SignJWT } from 'jose';
import { createScopedOrganizationQuery } from './scoped-browser-read';

const mockMint = jest.fn();
const mockSession = jest.fn();
const mockSso = jest.fn();
const mockDelegation = jest.fn();
const user = { id: 'synthetic-org-owner' } as User;
const org = '11111111-1111-4111-8111-111111111111';
const sid = '22222222-2222-4222-8222-222222222222';
const issuer = UTS_ENDPOINTS.development.issuer;
const context = {
  user,
  headersList: new Headers({ cookie: 'synthetic-session=opaque' }),
  scopedUtsBrowserSession: true as const,
  webSessionId: sid,
  webSessionPepper: null,
};

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: () => ({
    environment: 'development',
    issuer,
    client: { mintAccountToken: mockMint, readSession: mockSession },
  }),
  existingBrowserSessionSetup: () => ({
    environment: 'development',
    issuer,
    client: { mintAccountToken: mockMint, readSession: mockSession },
  }),
  decodeBrowserSessionCookie: () => ({
    handle: 'synthetic-handle',
    binding: browserSessionPepperBinding(null),
  }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: async () => ({
    kind: 'current',
    authority: { family: 'uts', user_id: user.id },
    credential: 'opaque',
  }),
}));
jest.mock('@/lib/organizations/workos-authority', () => ({ lookupRequiredSso: () => mockSso() }));
jest.mock('@/lib/auth/resource-delegation', () => ({
  getResourceDelegationAuthority: (...args: unknown[]) => mockDelegation(...args),
}));

let fetchSpy: jest.SpiedFunction<typeof fetch>;
beforeEach(() => {
  jest.resetAllMocks();
  mockSession.mockResolvedValue({
    kind: 'ok',
    value: {
      subject: user.id,
      session_id: sid,
      sso_organization: 'org_live',
      sso_connection: 'conn_live',
    },
  });
  mockSso.mockResolvedValue({ id: 'org_live', connectionIds: ['conn_live'] });
  mockDelegation.mockResolvedValue(undefined);
  fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ result: { data: {} } }));
});
afterEach(() => fetchSpy.mockRestore());

async function bearer(scope: string, organization = org) {
  return new SignJWT({
    iss: issuer,
    sub: user.id,
    sid,
    org: organization,
    aud: 'cloud-agent-next',
    scope,
    client_id: 'kilo-web',
    env: 'development',
    jti: '33333333-3333-4333-8333-333333333333',
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new Uint8Array(32));
}

const unavailable = () => new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
const offers = { scope: 'cloud-agent-next:allocation-offers.read', org } as const;
const message = { scope: 'cloud-agent-next:org-message-result.read', org } as const;

it('sends the repository preference and exact signed tenant on one non-redirecting GET', async () => {
  const token = await bearer(offers.scope);
  mockMint.mockResolvedValue({ kind: 'ok', value: token });
  const query = await createScopedOrganizationQuery(context, offers, unavailable);
  const input = {
    kilocodeOrganizationId: org,
    repositoryType: 'github',
    repositoryFullName: 'owner/repo',
  };
  await query('getSandboxSelectionOptions', input);
  const [url, init] = fetchSpy.mock.calls[0];
  const request = new Request(url, init);
  const parsed = new URL(request.url);
  expect(parsed.origin + parsed.pathname).toBe(
    'http://localhost:8794/trpc/getSandboxSelectionOptions'
  );
  expect(JSON.parse(parsed.searchParams.get('input') ?? '{}')).toEqual(input);
  expect(request.method).toBe('GET');
  expect(request.redirect).toBe('error');
  expect(request.cache).toBe('no-store');
  expect(request.headers.get('authorization') === `Bearer ${token}`).toBe(true);
});

it('rejects a different live provider organization or a removed connection before any mint', async () => {
  // `null` is the canonical "not required" answer and proceeds; a required policy that names
  // another organization or no live connection refuses before any mint.
  for (const sso of [
    { id: 'other_org', connectionIds: ['conn_live'] },
    { id: 'org_live', connectionIds: [] },
  ]) {
    mockSso.mockResolvedValueOnce(sso);
    await expect(
      createScopedOrganizationQuery(context, message, unavailable)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  expect(mockMint).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('refuses stale browser authority, a removed direct membership, or a missing browser session', async () => {
  mockDelegation.mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }));
  for (const candidate of [
    context,
    { ...context, webSessionId: 'wrong' },
    { ...context, scopedUtsBrowserSession: undefined },
  ]) {
    await expect(
      createScopedOrganizationQuery(candidate, offers, unavailable)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  }
  expect(mockMint).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('never dispatches a denied, unavailable, wrong-scope or cross-tenant mint', async () => {
  mockMint.mockResolvedValueOnce({ kind: 'failed', httpStatus: 403 });
  await expect(createScopedOrganizationQuery(context, message, unavailable)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  for (const mint of [
    { kind: 'retryable' },
    { kind: 'ok', value: await bearer(offers.scope) },
    { kind: 'ok', value: await bearer(message.scope, '44444444-4444-4444-8444-444444444444') },
  ]) {
    mockMint.mockResolvedValueOnce(mint);
    await expect(
      createScopedOrganizationQuery(context, message, unavailable)
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  }
  expect(fetchSpy).not.toHaveBeenCalled();
});
