import { randomUUID } from 'node:crypto';
import { generateKeyPair, SignJWT } from 'jose';
import { TRPCError } from '@trpc/server';
import { CLAW_STATUS_READ_SCOPE } from '@kilocode/uts-contracts';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { GET } from './route';

const mockAuth = jest.fn();
const mockAuthority = jest.fn();
const mockMint = jest.fn();
const mockRead = jest.fn();
const mockMember = jest.fn();
const mockOrgInstance = jest.fn();
const mockPersonalInstance = jest.fn();
const mockLegacyMint = jest.fn();
const mockWorker = jest.fn();
const mockLegacyWorker = jest.fn();
let mockPublicKey: CryptoKey;
let privateKey: CryptoKey;

jest.mock('jose', () => ({
  ...jest.requireActual('jose'),
  createRemoteJWKSet: () => () => mockPublicKey,
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockAuthority(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: () => ({
    issuer: 'http://localhost:8800',
    environment: 'development',
    client: { mintClawGrant: mockMint, readSession: mockRead },
  }),
  decodeBrowserSessionCookie: (value: string) =>
    value === 'selected-credential' ? { handle: 'selected-handle', binding: 'none' } : null,
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: (...args: unknown[]) => mockMember(...args),
}));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: (...args: unknown[]) => mockLegacyMint(...args),
  TOKEN_EXPIRY: { fiveMinutes: 300 },
}));
jest.mock('@/lib/kiloclaw/instance-registry', () => ({
  getActiveInstance: (...args: unknown[]) => mockPersonalInstance(...args),
  getActiveOrgInstance: (...args: unknown[]) => mockOrgInstance(...args),
  isInstanceKeyed: (instance: { sandboxId: string }) => instance.sandboxId.startsWith('ki_'),
  workerInstanceId: (instance: { id: string } | null) => instance?.id,
}));
jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => ({
  KILOCLAW_READ_SENDER_AUTH: 'KILOCLAW_READ_SENDER_AUTH',
  KiloClawApiError: class extends Error {},
  KiloClawInternalClient: class {
    getStatus = mockWorker;
  },
}));
jest.mock('@/lib/kiloclaw/kiloclaw-user-client', () => ({
  KiloClawUserClient: class {
    getStatus = mockLegacyWorker;
  },
}));

const actor = 'claw-test-actor';
const org = randomUUID();
const sessionId = randomUUID();
const instance = { id: randomUUID(), userId: actor, organizationId: org, sandboxId: 'ki_fixture' };
const target = { scope: CLAW_STATUS_READ_SCOPE, claw_instance: instance.id, org };
const live = { kind: 'ok', value: { session_id: sessionId, subject: actor, amr: ['oauth'] } };
const browserAuth = {
  user: { id: actor },
  authFailedResponse: null,
  credential: 'uts_session',
  webSessionId: sessionId,
  webSessionPepper: null,
  scopedUtsBrowserSession: true,
};

function request(organization = org, bearer = false) {
  return new Request('http://localhost:3000/api/kiloclaw/status', {
    headers: {
      [ORGANIZATION_ID_HEADER]: organization,
      ...(bearer
        ? { authorization: 'Bearer legacy-fixture' }
        : { cookie: 'web-authority=selected' }),
    },
  });
}

async function grant(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const value = await new SignJWT({
    ...target,
    iss: 'http://localhost:8800',
    aud: 'kilo-api',
    env: 'development',
    sub: actor,
    sid: sessionId,
    client_id: 'kilo-web',
    jti: randomUUID(),
    iat: now,
    exp: now + 15,
    ...overrides,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
    .sign(privateKey);
  return { kind: 'ok', value: { access_token: value } };
}

beforeAll(async () => {
  ({ privateKey, publicKey: mockPublicKey } = await generateKeyPair('EdDSA'));
});
beforeEach(() => {
  jest.resetAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    KILOCLAW_BROWSER_READ_GRANTS: 'on',
    KILOCLAW_READ_SENDER_AUTH: 'sts',
  });
  mockAuth.mockResolvedValue(browserAuth);
  mockAuthority.mockResolvedValue({
    kind: 'current',
    credential: 'selected-credential',
    authority: { family: 'uts', user_id: actor },
  });
  mockOrgInstance.mockResolvedValue(instance);
  mockMember.mockResolvedValue('member');
  mockRead.mockResolvedValue(live);
  mockMint.mockImplementation(() => grant());
  mockWorker.mockResolvedValue({ status: 'running' });
  mockLegacyWorker.mockResolvedValue({ status: 'running' });
  mockLegacyMint.mockResolvedValue('legacy-fixture');
});
afterEach(() => jest.restoreAllMocks());

it('uses the selected Web session, canonicalizes org case, and dispatches only the exact instance', async () => {
  const response = await GET(request(org.toUpperCase()));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ status: 'running' });
  expect(mockAuthority).toHaveBeenCalledWith('web-authority=selected', false);
  expect(mockMint).toHaveBeenCalledWith('selected-handle', target);
  expect(mockRead).toHaveBeenCalledTimes(1);
  expect(mockWorker).toHaveBeenCalledWith(actor, instance.id);
  expect(mockPersonalInstance).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it.each([
  ['wrong organization', { org: randomUUID() }],
  ['wrong instance', { claw_instance: randomUUID() }],
  ['unselected session', { sid: randomUUID() }],
])('denies a signed grant for %s before either worker path', async (_reason, overrides) => {
  mockMint.mockImplementation(() => grant(overrides));
  const response = await GET(request());
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mockWorker).not.toHaveBeenCalled();
  expect(mockLegacyWorker).not.toHaveBeenCalled();
});

it('does not dispatch a grant when the session is revoked during signing', async () => {
  mockMint.mockImplementation(async () => {
    const signed = await grant();
    mockRead.mockResolvedValue({ kind: 'invalid_session' });
    return signed;
  });
  expect((await GET(request())).status).toBe(403);
  expect(mockRead).toHaveBeenCalledWith('selected-handle');
  expect(mockWorker).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('does not fall back to a personal instance when membership is refused', async () => {
  mockMember.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  expect((await GET(request())).status).toBe(403);
  expect(mockPersonalInstance).not.toHaveBeenCalled();
  expect(mockWorker).not.toHaveBeenCalled();
});

it('fails closed before minting when outbound STS is not armed for a scoped browser', async () => {
  delete process.env.KILOCLAW_READ_SENDER_AUTH;
  expect((await GET(request())).status).toBe(503);
  expect(mockMint).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('keeps default legacy behavior while the browser and sender flags are off', async () => {
  delete process.env.KILOCLAW_BROWSER_READ_GRANTS;
  delete process.env.KILOCLAW_READ_SENDER_AUTH;
  mockAuth.mockResolvedValue({ ...browserAuth, organizationId: org });
  expect((await GET(request())).status).toBe(200);
  expect(mockLegacyWorker).toHaveBeenCalledWith({ userId: actor, instanceId: instance.id });
  expect(mockMint).not.toHaveBeenCalled();
});

it('keeps the authenticated bearer path with outbound STS and no browser or legacy mint', async () => {
  mockAuth.mockResolvedValue({ ...browserAuth, credential: 'human_bearer', organizationId: org });
  expect((await GET(request(org, true))).status).toBe(200);
  expect(mockWorker).toHaveBeenCalledWith(actor, instance.id);
  expect(mockMint).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});
