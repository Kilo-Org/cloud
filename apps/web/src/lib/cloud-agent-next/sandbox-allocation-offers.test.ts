import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import type { User } from '@kilocode/db/schema';
import {
  SELECTABLE_SANDBOX_ALLOCATIONS,
  getSandboxAllocationRequest,
} from '@kilocode/worker-utils/sandbox-allocation';
import { CODE_REVIEW_SANDBOX_ALLOCATIONS } from '@kilocode/db/schema-types';
import {
  assertReviewAllocationOffered,
  loadSandboxCapabilities,
} from './sandbox-allocation-offers';

const mockMint = jest.fn();
const mockSetup = jest.fn();
const mockReadAuthority = jest.fn();
const mockLegacyMint = jest.fn();
const mockLegacyOptions = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockSetup(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: (...args: unknown[]) => mockLegacyMint(...args),
}));
jest.mock('./cloud-agent-client', () => ({
  createCloudAgentNextClient: () => ({ getSandboxSelectionOptions: mockLegacyOptions }),
}));

const flag = 'CLOUD_AGENT_ALLOCATION_OFFERS_TOKEN_ISSUER';
const originalFlag = process.env[flag];
const issuer = 'http://localhost:8800';
const user = { id: 'synthetic-user' } as User;
const sid = randomUUID();
const handle = 'A'.repeat(43);
const organizationId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const scope = 'cloud-agent-next:allocation-offers.read';
let ctx: Parameters<typeof loadSandboxCapabilities>[0];
const capabilities = {
  enabled: true,
  defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
  options: [
    { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
    { allocation: getSandboxAllocationRequest('vercel-small') },
  ],
};

async function tokenWith(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: 'cloud-agent-next',
    scope,
    env: 'development',
    client_id: 'kilo-web',
    sub: user.id,
    sid,
    org: organizationId,
    iat: now,
    exp: now + 600,
    jti: randomUUID(),
    ...overrides,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
}

beforeEach(async () => {
  jest.resetAllMocks();
  process.env[flag] = 'uts';
  // A fresh Headers object per test stands in for a fresh request, so the request memo starts empty.
  ctx = {
    user,
    scopedUtsBrowserSession: true,
    webSessionId: sid,
    webSessionPepper: null,
    headersList: new Headers({ cookie: 'synthetic-browser-cookie' }),
  };
  mockSetup.mockReturnValue({
    issuer,
    environment: 'development',
    client: { mintAccountToken: mockMint },
  });
  mockReadAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: user.id },
    credential: `${handle}.none`,
  });
  mockMint.mockResolvedValue({ kind: 'ok', value: await tokenWith() });
  mockLegacyMint.mockResolvedValue({ token: 'legacy-fixture' });
  mockLegacyOptions.mockResolvedValue(capabilities);
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalFlag === undefined) delete process.env[flag];
  else process.env[flag] = originalFlag;
});

it('mints one tenant scope and sends exactly one unbatched GET without legacy credentials', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('http://localhost:8794');
    expect(url.pathname).toBe('/trpc/getSandboxSelectionOptions');
    expect(url.searchParams.get('batch')).toBeNull();
    expect(JSON.parse(url.searchParams.get('input') ?? '')).toEqual({
      kilocodeOrganizationId: organizationId,
      repositoryType: 'github',
    });
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('x-internal-api-key')).toBe(false);
    expect(headers.get('authorization')).toBe(
      `Bearer ${(await mockMint.mock.results[0].value).value}`
    );
    return Response.json({ result: { data: capabilities } });
  });

  await expect(loadSandboxCapabilities(ctx, organizationId, 'github')).resolves.toEqual(
    capabilities
  );
  expect(mockMint.mock.calls).toEqual([[handle, { scope, org: organizationId }]]);
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(mockLegacyOptions).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('canonicalizes the tenant and mints once per request, tenant and session', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ result: { data: capabilities } }));

  await expect(loadSandboxCapabilities(ctx, organizationId.toUpperCase())).resolves.toEqual(
    capabilities
  );
  await expect(loadSandboxCapabilities(ctx, organizationId, 'github')).resolves.toEqual(
    capabilities
  );

  expect(mockMint).toHaveBeenCalledTimes(1);
  expect(mockMint).toHaveBeenCalledWith(handle, { scope, org: organizationId });
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [input] of fetch.mock.calls) {
    expect(JSON.parse(new URL(String(input)).searchParams.get('input') ?? '')).toMatchObject({
      kilocodeOrganizationId: organizationId,
    });
  }
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('refuses a UTS access denial without falling back to the control token', async () => {
  mockMint.mockResolvedValue({
    kind: 'failed',
    reason: 'refused',
    error: 'access_denied',
    httpStatus: 403,
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(loadSandboxCapabilities(ctx, organizationId)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it.each([
  ['personal owner', 'uts', undefined, 'request'],
  ['legacy browser or bearer', 'uts', organizationId, 'legacy'],
] as const)('keeps the existing control mint for %s', async (_name, value, orgId, kind) => {
  const context = kind === 'request' ? ctx : { user, headersList: new Headers() };
  if (value === undefined) delete process.env[flag];
  else process.env[flag] = value;
  mockLegacyOptions.mockResolvedValue(capabilities);
  await expect(loadSandboxCapabilities(context, orgId, 'github')).resolves.toEqual(capabilities);
  expect(mockLegacyMint).toHaveBeenCalledWith(user, 'cloud-agent-next', {
    headers: context.headersList,
    organizationId: orgId,
    tokenSource: 'cloud-agent',
  });
  expect(mockLegacyOptions).toHaveBeenCalledWith({
    ...(orgId ? { kilocodeOrganizationId: orgId } : {}),
    repositoryType: 'github',
  });
  expect(mockSetup).not.toHaveBeenCalled();
});

it.each([
  { sub: 'different-user' },
  { sid: randomUUID() },
  { aud: 'kilo-api' },
  { scope: 'cloud-agent-next:sessions.read' },
  { org: randomUUID() },
  { org: undefined },
  { act: { sub: 'workload' } },
  { req: 'request' },
  { bot_user: true },
])('never forwards a bearer with mismatched claims %j', async override => {
  mockMint.mockResolvedValue({ kind: 'ok', value: await tokenWith(override) });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(loadSandboxCapabilities(ctx, organizationId, 'github')).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('does not downgrade a tenant read whose browser session ended', async () => {
  mockMint.mockResolvedValue({ kind: 'invalid_session' });
  await expect(loadSandboxCapabilities(ctx, organizationId, 'github')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it.each([
  ['denied', 403, 'FORBIDDEN', { code: 'FORBIDDEN' }],
  ['expired', 401, 'UNAUTHORIZED', { code: 'UNAUTHORIZED' }],
  ['unavailable', 503, 'SERVICE_UNAVAILABLE', { code: 'INTERNAL_SERVER_ERROR' }],
] as const)(
  'maps a %s Worker answer without falling back to the control token',
  async (_name, status, code, data) => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json(
        {
          error: {
            message: 'refused',
            code: TRPC_ERROR_CODES_BY_KEY.INTERNAL_SERVER_ERROR,
            data,
          },
        },
        { status }
      )
    );
    await expect(loadSandboxCapabilities(ctx, organizationId, 'github')).rejects.toMatchObject({
      code,
    });
    expect(mockLegacyMint).not.toHaveBeenCalled();
  }
);

it('rejects a Worker answer that is not an offers document', async () => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ result: { data: { enabled: true } } }));
  await expect(loadSandboxCapabilities(ctx, organizationId)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

describe('assertReviewAllocationOffered', () => {
  it('keeps the stored review allocation list equal to the Cloud Agent catalog', () => {
    expect([...CODE_REVIEW_SANDBOX_ALLOCATIONS]).toEqual([...SELECTABLE_SANDBOX_ALLOCATIONS]);
  });

  it('accepts an allocation the owner is offered', () => {
    expect(() =>
      assertReviewAllocationOffered(capabilities, 'vercel-small', 'github')
    ).not.toThrow();
  });

  it('refuses a Kilo-hosted size the review offers mark unavailable', () => {
    const hosted = {
      enabled: true,
      options: [
        {
          allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
          unavailableReason: 'Kilo-hosted container sizes are not available for code reviews.',
        },
      ],
    };

    expect(() =>
      assertReviewAllocationOffered(hosted, 'cloudflare-containers-standard-3', 'github')
    ).toThrow('Kilo-hosted container sizes');
  });

  it('refuses an allocation the owner is no longer offered', () => {
    expect(() => assertReviewAllocationOffered(capabilities, 'aws-ec2-8g', 'github')).toThrow(
      'This sandbox allocation is no longer offered'
    );
  });

  it('refuses an allocation with the offer reason the picker shows', () => {
    const reason = 'This session needs a newer Vercel runtime.';
    const stale = {
      enabled: true,
      options: [
        {
          allocation: getSandboxAllocationRequest('vercel-small'),
          unavailableReason: reason,
        },
      ],
    };

    expect(() => assertReviewAllocationOffered(stale, 'vercel-small', 'github')).toThrow(reason);
  });

  it('refuses an unselectable legacy key', () => {
    expect(() =>
      assertReviewAllocationOffered(capabilities, 'cloudflare-single', 'github')
    ).toThrow('This sandbox allocation is no longer offered');
  });
});
