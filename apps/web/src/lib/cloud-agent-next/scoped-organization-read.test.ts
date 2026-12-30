import type { User } from '@kilocode/db/schema';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import {
  createScopedOrganizationQuery,
  queryScopedOrganizationSessionMessagesPage,
} from './scoped-browser-read';

const mockMintSession = jest.fn();
const mockSso = jest.fn();
const mockDelegation = jest.fn();
const user = { id: 'synthetic-org-owner' } as User;
const org = '11111111-1111-4111-8111-11111111111a';
const sid = '22222222-2222-4222-8222-222222222222';
const issuer = UTS_ENDPOINTS.development.issuer;
const browserSession = {
  handle: 'synthetic-handle',
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: sid,
  reservationLive: false,
  sso: { connection: 'conn_live', organization: 'org_live' },
};
const requestHeaders = () => new Headers({ cookie: 'synthetic-session=opaque' });
const context = {
  user,
  headersList: requestHeaders(),
  scopedUtsBrowserSession: true as const,
  utsBrowserSession: browserSession,
  webSessionId: sid,
  webSessionPepper: null,
};

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: () => ({
    environment: 'development',
    issuer,
    client: { mintAccountToken: jest.fn() },
  }),
  mintFromRequestSession: (...args: unknown[]) => mockMintSession(...args),
}));
jest.mock('@/lib/organizations/workos-authority', () => ({ lookupRequiredSso: () => mockSso() }));
jest.mock('@/lib/auth/resource-delegation', () => ({
  getResourceDelegationAuthority: (...args: unknown[]) => mockDelegation(...args),
}));

let fetchSpy: jest.SpiedFunction<typeof fetch>;
beforeEach(() => {
  jest.resetAllMocks();
  context.headersList = requestHeaders();
  mockMintSession.mockResolvedValue({
    kind: 'issued',
    token: 'minted-token',
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
  mockSso.mockResolvedValue({ id: 'org_live', connectionIds: ['conn_live'] });
  mockDelegation.mockResolvedValue(undefined);
  fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ result: { data: {} } }));
});
afterEach(() => fetchSpy.mockRestore());

const unavailable = () => new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
const offers = { scope: 'cloud-agent-next:allocation-offers.read', org } as const;
const message = { scope: 'cloud-agent-next:org-message-result.read', org } as const;

it('sends the repository preference and exact signed tenant on one non-redirecting GET', async () => {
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
  expect(request.headers.get('authorization')).toBe('Bearer minted-token');
  expect(mockMintSession).toHaveBeenCalledWith(
    expect.objectContaining({
      session: browserSession,
      userId: user.id,
      webSessionId: sid,
      target: offers,
    })
  );
});

it('rejects a different live provider organization or a removed connection before any mint', async () => {
  // `null` is the canonical "not required" answer and proceeds; a required policy that names
  // another organization or no live connection refuses before any mint.
  for (const sso of [
    { id: 'other_org', connectionIds: ['conn_live'] },
    { id: 'org_live', connectionIds: [] },
    { id: 'org_live', connectionIds: ['conn_other'] },
  ]) {
    mockSso.mockResolvedValueOnce(sso);
    await expect(
      createScopedOrganizationQuery(
        { ...context, headersList: requestHeaders() },
        message,
        unavailable
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  mockSso.mockResolvedValueOnce({ id: 'org_live', connectionIds: ['conn_live'] });
  await expect(
    createScopedOrganizationQuery(
      {
        ...context,
        headersList: requestHeaders(),
        utsBrowserSession: { ...browserSession, sso: null },
      },
      message,
      unavailable
    )
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(mockMintSession).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('refuses a removed direct membership or a missing resolved session', async () => {
  mockDelegation.mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }));
  for (const candidate of [
    context,
    { ...context, scopedUtsBrowserSession: undefined },
    { ...context, utsBrowserSession: undefined },
  ]) {
    await expect(
      createScopedOrganizationQuery(candidate, offers, unavailable)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  }
  expect(mockMintSession).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('maps a denied, retryable, stale or unavailable mint without dispatching', async () => {
  mockMintSession.mockResolvedValueOnce({ kind: 'refused', reason: 'denied' });
  await expect(createScopedOrganizationQuery(context, message, unavailable)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  for (const minted of [
    { kind: 'retryable', retryAfterSeconds: 5 },
    { kind: 'refused', reason: 'unavailable' },
  ]) {
    mockMintSession.mockResolvedValueOnce(minted);
    await expect(
      createScopedOrganizationQuery(context, message, unavailable)
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  }
  mockMintSession.mockResolvedValueOnce({ kind: 'invalid_session' });
  await expect(createScopedOrganizationQuery(context, message, unavailable)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('coalesces SSO and delegation authority across reads sharing request headers', async () => {
  await createScopedOrganizationQuery(context, offers, unavailable);
  await createScopedOrganizationQuery(context, { ...message, org: org.toUpperCase() }, unavailable);
  expect(mockSso).toHaveBeenCalledTimes(1);
  expect(mockDelegation).toHaveBeenCalledTimes(1);
  expect(mockMintSession).toHaveBeenCalledTimes(2);
});

it('shares in-flight SSO and delegation authority reads across concurrent batch reads', async () => {
  let resolveSso!: (value: unknown) => void;
  let resolveDelegation!: (value: unknown) => void;
  const ssoPending = new Promise(resolve => {
    resolveSso = resolve;
  });
  const delegationPending = new Promise(resolve => {
    resolveDelegation = resolve;
  });
  mockSso.mockReturnValueOnce(ssoPending);
  mockDelegation.mockReturnValueOnce(delegationPending);
  const batchContext = { ...context, headersList: requestHeaders() };

  const first = createScopedOrganizationQuery(batchContext, offers, unavailable);
  const second = createScopedOrganizationQuery(batchContext, message, unavailable);

  expect(mockSso).toHaveBeenCalledTimes(1);
  expect(mockDelegation).toHaveBeenCalledTimes(1);
  resolveSso({ id: 'org_live', connectionIds: ['conn_live'] });
  resolveDelegation(undefined);
  await Promise.all([first, second]);
  expect(mockSso).toHaveBeenCalledTimes(1);
  expect(mockDelegation).toHaveBeenCalledTimes(1);
  expect(mockMintSession).toHaveBeenCalledTimes(2);
});

it('isolates authority across requests and per-user delegation scope', async () => {
  await createScopedOrganizationQuery(context, offers, unavailable);
  await createScopedOrganizationQuery(
    { ...context, headersList: requestHeaders() },
    offers,
    unavailable
  );
  expect(mockSso).toHaveBeenCalledTimes(2);
  expect(mockDelegation).toHaveBeenCalledTimes(2);

  const otherUser = { id: 'synthetic-org-member' } as User;
  await createScopedOrganizationQuery({ ...context, user: otherUser }, offers, unavailable);
  expect(mockSso).toHaveBeenCalledTimes(2);
  expect(mockDelegation).toHaveBeenCalledTimes(3);
});

it('evicts rejected SSO and delegation authority promises so failures are not cached', async () => {
  mockSso.mockRejectedValueOnce(new Error('workos unavailable'));
  await expect(createScopedOrganizationQuery(context, offers, unavailable)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  await createScopedOrganizationQuery(context, offers, unavailable);
  expect(mockSso).toHaveBeenCalledTimes(2);

  const headers = requestHeaders();
  const retryContext = { ...context, headersList: headers };
  mockDelegation.mockRejectedValueOnce(new TRPCError({ code: 'SERVICE_UNAVAILABLE' }));
  await expect(
    createScopedOrganizationQuery(retryContext, offers, unavailable)
  ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  await createScopedOrganizationQuery(retryContext, offers, unavailable);
  expect(mockDelegation).toHaveBeenCalledTimes(3);
});

it('starts the Worker query budget when the query is issued, not during grant setup', async () => {
  const timeoutControllers: AbortController[] = [];
  const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    timeoutControllers.push(controller);
    return controller.signal;
  });
  try {
    const query = await createScopedOrganizationQuery(context, offers, unavailable);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    // The grant-setup budget may expire while the ownership check is still running.
    timeoutControllers[0].abort(new DOMException('setup budget elapsed', 'TimeoutError'));

    let requestSignal: AbortSignal | null | undefined;
    fetchSpy.mockImplementationOnce(async (_url, init) => {
      requestSignal = init?.signal;
      return Response.json({ result: { data: {} } });
    });
    await query(
      'getSandboxSelectionOptions',
      {
        kilocodeOrganizationId: org,
        repositoryType: 'github',
        repositoryFullName: 'owner/repo',
      },
      { signal: new AbortController().signal }
    );

    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    expect(timeoutSpy).toHaveBeenLastCalledWith(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(requestSignal).toBeInstanceOf(AbortSignal);
    expect(requestSignal?.aborted).toBe(false);

    timeoutControllers[1].abort(new DOMException('query budget elapsed', 'TimeoutError'));
    expect(requestSignal?.aborted).toBe(true);
  } finally {
    timeoutSpy.mockRestore();
  }
});

it('composes a per-query cancellation signal into the scoped Worker fetch', async () => {
  const query = await createScopedOrganizationQuery(context, offers, unavailable);
  let requestSignal: AbortSignal | null | undefined;
  fetchSpy.mockImplementationOnce(async (_url, init) => {
    requestSignal = init?.signal;
    return Response.json({ result: { data: {} } });
  });
  const controller = new AbortController();
  await query(
    'getSandboxSelectionOptions',
    {
      kilocodeOrganizationId: org,
      repositoryType: 'github',
      repositoryFullName: 'owner/repo',
    },
    { signal: controller.signal }
  );

  expect(requestSignal).toBeInstanceOf(AbortSignal);
  expect(requestSignal).not.toBe(controller.signal);
  expect(requestSignal?.aborted).toBe(false);
  controller.abort();
  expect(requestSignal?.aborted).toBe(true);
});

it('mints organization history hydration for the exact organization and names it in the request', async () => {
  fetchSpy.mockResolvedValueOnce(
    Response.json({
      result: {
        data: {
          kind: 'success',
          info: { id: 'ses_12345678901234567890123456' },
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
          updateCursor: 42,
        },
      },
    })
  );
  const sessionId = 'workspace_77777777-7777-4777-8777-777777777777';
  await expect(
    queryScopedOrganizationSessionMessagesPage(
      context,
      { sessionId, cursor: 'older', limit: 25 },
      org.toUpperCase(),
      unavailable
    )
  ).resolves.toMatchObject({ kind: 'success', nextCursor: null });
  expect(mockMintSession).toHaveBeenCalledWith(
    expect.objectContaining({
      target: { scope: 'cloud-agent-next:org-session-history.hydrate', org },
      userId: user.id,
    })
  );
  const [url, init] = fetchSpy.mock.calls[0];
  const parsed = new URL(new Request(url, init).url);
  expect(parsed.origin + parsed.pathname).toBe('http://localhost:8794/trpc/getSessionMessagesPage');
  expect(JSON.parse(parsed.searchParams.get('input') ?? '{}')).toEqual({
    sessionId,
    cursor: 'older',
    limit: 25,
    organizationId: org,
  });
});
