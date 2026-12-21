import { setImmediate as nextTick } from 'node:timers/promises';
import { STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD } from '@kilocode/sts-contracts';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} from '@kilocode/uts-contracts';
import { queryOrgPendingInteractionsTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { queryOrgPendingInteractions } from './org-pending-interactions';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryOrgPendingInteractionsTarget: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: jest.fn(),
  stsServiceToken: jest.fn(),
}));

const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const input = {
  organizationId,
  cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};
const grant = {
  environment: 'development',
  organizationId,
  subject: 'pending-owner',
  grantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  clientId: 'kilo-mobile',
  scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
} as const;
const target = {
  kiloSessionId: `ses_${'a'.repeat(26)}`,
  worktreeId: 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};
const authorization = new Headers({ authorization: 'Bearer fixture-user' });
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
const fetchMock = jest.fn<Promise<Response>, Parameters<typeof fetch>>();

beforeEach(() => {
  jest.resetAllMocks();
  process.env = { ...originalEnv, NODE_ENV: 'development' };
  // The test env file sets VERCEL_ENV=development; a local run has neither Vercel label, which is
  // how the sender reads "outside Vercel" and mints from the loopback STS.
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  globalThis.fetch = fetchMock;
  jest
    .mocked(stsCallerToken)
    .mockImplementation(async (_environment, proof) => `fixture-${proof.scope}`);
  jest.mocked(queryOrgPendingInteractionsTarget).mockResolvedValue(target);
});

afterEach(() => {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
});

it.each([
  ['mobile', grant],
  [
    'mcp',
    {
      ...grant,
      clientId: 'https://agent.example.test/oauth/client.json',
      scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    },
  ],
] as const)(
  'checks the exact %s grant and forwards only the canonical target',
  async (kind, claims) => {
    fetchMock.mockImplementationOnce(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(
        `/internal/selected-organization-grants/${kind}/current`
      );
      const request = new Request(url, init);
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe(
        'Bearer fixture-uts:selected-organization-grants.current'
      );
      await expect(request.json()).resolves.toEqual({
        subject: claims.subject,
        clientId: claims.clientId,
        grantId: claims.grantId,
        scope: claims.scope,
        organizationId,
      });
      return Response.json({ current: true });
    });
    const pending = { questions: [], permissions: [{ id: 'pending' }] };
    fetchMock.mockImplementationOnce(async (url, init) => {
      const request = new Request(url, init);
      expect(request.method).toBe('GET');
      expect(request.headers.get('authorization')).toBe('Bearer fixture-user');
      expect(request.headers.get(INTERNAL_SERVICE_AUTHORIZATION_HEADER)).toBe(
        `Bearer fixture-${STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD.scope}`
      );
      const path = new URL(request.url);
      expect(path.pathname).toBe('/trpc/getPendingInteractions');
      expect(path.searchParams.has('batch')).toBe(false);
      expect(JSON.parse(path.searchParams.get('input') ?? '{}')).toEqual({
        ...input,
        expectedKiloSessionId: target.kiloSessionId,
        expectedWorktreeId: target.worktreeId,
      });
      expect(request.redirect).toBe('error');
      return Response.json({ result: { data: pending } });
    });
    await expect(
      queryOrgPendingInteractions(claims, grant.subject, authorization, input)
    ).resolves.toEqual(pending);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }
);

it.each([
  ['stale grant or target SSO', () => Response.json({ current: false }), 'FORBIDDEN'],
  ['issuer unavailable', () => new Response(null, { status: 503 }), 'SERVICE_UNAVAILABLE'],
] as const)('does not forward after %s', async (_label, response, code) => {
  fetchMock.mockResolvedValueOnce(response());
  await expect(
    queryOrgPendingInteractions(grant, grant.subject, authorization, input)
  ).rejects.toMatchObject({ code });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('starts the session lookup concurrently with the UTS current-grant check', async () => {
  const dbLookup = Promise.withResolvers<typeof target>();
  jest.mocked(queryOrgPendingInteractionsTarget).mockReturnValueOnce(dbLookup.promise);
  fetchMock.mockImplementationOnce(async () => {
    expect(queryOrgPendingInteractionsTarget).toHaveBeenCalledTimes(1);
    return Response.json({ current: true });
  });
  const pending = { questions: [] };
  fetchMock.mockImplementationOnce(async () => Response.json({ result: { data: pending } }));

  const result = queryOrgPendingInteractions(grant, grant.subject, authorization, input);
  await nextTick();
  dbLookup.resolve(target);
  await expect(result).resolves.toEqual(pending);
});

it('reports a stale grant before a concurrent session lookup rejection', async () => {
  jest.mocked(queryOrgPendingInteractionsTarget).mockRejectedValueOnce(new Error('db down'));
  fetchMock.mockResolvedValueOnce(Response.json({ current: false }));

  await expect(
    queryOrgPendingInteractions(grant, grant.subject, authorization, input)
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(queryOrgPendingInteractionsTarget).toHaveBeenCalledTimes(1);
});

it('throws FORBIDDEN for a stale grant even when the forward mint rejects', async () => {
  jest.mocked(stsCallerToken).mockImplementation(async (_environment, proof) => {
    if (proof === STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD) {
      throw new Error('forward mint unavailable');
    }
    return `fixture-${proof.scope}`;
  });
  fetchMock.mockResolvedValueOnce(Response.json({ current: false }));
  await expect(
    queryOrgPendingInteractions(grant, grant.subject, authorization, input)
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('enforces the shared request deadline when only the forward mint stalls', async () => {
  const controller = new AbortController();
  jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  const stalled = Promise.withResolvers<string>();
  jest.mocked(stsCallerToken).mockImplementation(async (_environment, proof) => {
    if (proof === STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD) {
      return stalled.promise;
    }
    return `fixture-${proof.scope}`;
  });
  fetchMock.mockResolvedValueOnce(Response.json({ current: true }));
  const pendingCall = queryOrgPendingInteractions(grant, grant.subject, authorization, input);
  // Let UTS current + DB target resolution settle so the call reaches the deferred forward await.
  await nextTick();
  await nextTick();
  controller.abort(new DOMException('timed out', 'TimeoutError'));
  await expect(pendingCall).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  stalled.resolve('late-forward-token');
});

it('checks the signed tenant before making either outbound request', async () => {
  await expect(
    queryOrgPendingInteractions(grant, grant.subject, authorization, {
      ...input,
      organizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(stsCallerToken).not.toHaveBeenCalled();
});
