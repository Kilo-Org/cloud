import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { getNamedPolicyV2MemberSnapshot } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { getUserFromAccountBearerOrUts } from '@kilocode/web-shared/lib/user/server';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getUserFromAccountBearerOrUts: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server',
  () => ({ getNamedPolicyV2MemberSnapshot: jest.fn() })
);
jest.mock('@kilocode/web-shared/lib/tokens', () => ({ readNextAuthSecret: jest.fn() }));

const ROUTE = '/api/organizations/[id]/policy/permission';
const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = 'sensitive-user-id';
const BEARER_TOKEN = 'sensitive-bearer-token';
const SIGNING_SECRET = 'sensitive-nextauth-secret';

const mockedAuth = jest.mocked(getUserFromAccountBearerOrUts);
const mockedSnapshot = jest.mocked(getNamedPolicyV2MemberSnapshot);
const mockedSecret = jest.mocked(readNextAuthSecret);
const mockedCapture = jest.mocked(captureException);

function request(headers: Record<string, string> = {}): Request {
  return new Request(`https://app.example.test/api/organizations/${ORG_ID}/policy/permission`, {
    headers: { authorization: `Bearer ${BEARER_TOKEN}`, ...headers },
  });
}

function callGet(req: Request = request()): Promise<Response> {
  return GET(req, { params: Promise.resolve({ id: ORG_ID }) });
}

function configureAuth(): void {
  mockedAuth.mockResolvedValue({
    user: { id: USER_ID },
    organizationId: ORG_ID,
    userBearerFamily: 'uts',
  } as Awaited<ReturnType<typeof getUserFromAccountBearerOrUts>>);
}

function errorEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(call => {
    const parsed = JSON.parse(String(call[0]));
    return parsed?.event === 'organization_permission_policy.error' ? [parsed] : [];
  });
}

describe('GET /api/organizations/[id]/policy/permission observability', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    configureAuth();
    mockedSecret.mockResolvedValue(SIGNING_SECRET);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('reports unexpected authentication failures with bounded metadata and redacted telemetry', async () => {
    const error = new Error(`auth failed for ${BEARER_TOKEN}`);
    mockedAuth.mockRejectedValue(error);

    const response = await callGet();

    expect(response.status).toBe(500);
    expect(response.headers.get('etag')).toBeNull();
    expect(await response.json()).toEqual({
      error: 'Organization permission policy is unavailable',
    });
    const events = errorEvents(consoleError);
    expect(events).toEqual([
      {
        event: 'organization_permission_policy.error',
        route: ROUTE,
        operation: 'authenticate',
        errorName: 'Error',
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(BEARER_TOKEN);
    expect(JSON.stringify(events)).not.toContain(ORG_ID);
    expect(mockedCapture).toHaveBeenCalledTimes(1);
    const [capturedError, options] = mockedCapture.mock.calls[0];
    expect(capturedError).toBeInstanceOf(Error);
    expect((capturedError as Error).message).not.toContain(BEARER_TOKEN);
    expect((capturedError as Error).message).toContain('[redacted]');
    expect(options).toEqual({ tags: { route: ROUTE, operation: 'authenticate' } });
  });

  it('reports policy resolution database failures with SQLSTATE attribution', async () => {
    const dbError = Object.assign(new Error('query timeout'), {
      code: '57014',
      query: 'select * from policies where org_id = $1',
      params: [ORG_ID],
    });
    mockedSnapshot.mockRejectedValue(dbError);

    const response = await callGet();

    expect(response.status).toBe(500);
    expect(errorEvents(consoleError)).toEqual([
      {
        event: 'organization_permission_policy.error',
        route: ROUTE,
        operation: 'resolve_policy',
        errorName: 'Error',
        errorCode: '57014',
      },
    ]);
    expect(mockedCapture).toHaveBeenCalledTimes(1);
    const [capturedError, options] = mockedCapture.mock.calls[0];
    expect((capturedError as { params?: unknown[] }).params).toEqual(['[redacted]']);
    expect(options).toEqual({ tags: { route: ROUTE, operation: 'resolve_policy' } });
  });

  it('reports signing secret failures and redacts the loaded signing secret', async () => {
    mockedSecret.mockRejectedValue(new Error('secret store unavailable'));

    const response = await callGet();

    expect(response.status).toBe(500);
    expect(errorEvents(consoleError)).toEqual([
      {
        event: 'organization_permission_policy.error',
        route: ROUTE,
        operation: 'sign_etag',
        errorName: 'Error',
      },
    ]);
    expect(mockedCapture).toHaveBeenCalledWith(expect.any(Error), {
      tags: { route: ROUTE, operation: 'sign_etag' },
    });
  });

  it('redacts the NextAuth signing secret after it has been read', async () => {
    mockedSnapshot.mockResolvedValue({
      toJSON() {
        throw new Error(`signing failed with ${SIGNING_SECRET}`);
      },
    } as unknown as Awaited<ReturnType<typeof getNamedPolicyV2MemberSnapshot>>);

    const response = await callGet();

    expect(response.status).toBe(500);
    expect(errorEvents(consoleError)).toEqual([
      {
        event: 'organization_permission_policy.error',
        route: ROUTE,
        operation: 'sign_etag',
        errorName: 'Error',
      },
    ]);
    const [capturedError] = mockedCapture.mock.calls[0];
    expect((capturedError as Error).message).not.toContain(SIGNING_SECRET);
    expect((capturedError as Error).message).toContain('[redacted]');
  });

  it('reports non-Error throws without an error code', async () => {
    mockedSnapshot.mockRejectedValue('raw failure');

    const response = await callGet();

    expect(response.status).toBe(500);
    expect(errorEvents(consoleError)).toEqual([
      {
        event: 'organization_permission_policy.error',
        route: ROUTE,
        operation: 'resolve_policy',
        errorName: 'NonError',
      },
    ]);
    expect(mockedCapture).toHaveBeenCalledTimes(1);
  });

  it('bounds malformed error names and rejects non-SQLSTATE codes', async () => {
    const error = new Error('bad name');
    error.name = 'bad name with spaces and user-id';
    Object.assign(error, { code: 'ENOTFOUND' });
    mockedSnapshot.mockRejectedValue(error);

    await callGet();

    expect(errorEvents(consoleError)).toEqual([
      {
        event: 'organization_permission_policy.error',
        route: ROUTE,
        operation: 'resolve_policy',
        errorName: 'Error',
      },
    ]);
    expect(JSON.stringify(errorEvents(consoleError))).not.toContain(USER_ID);
  });

  it('reports unexpected TRPC failures instead of treating them as access refusals', async () => {
    mockedSnapshot.mockRejectedValue(new TRPCError({ code: 'INTERNAL_SERVER_ERROR' }));

    const response = await callGet();

    expect(response.status).toBe(500);
    expect(errorEvents(consoleError)).toEqual([
      {
        event: 'organization_permission_policy.error',
        route: ROUTE,
        operation: 'resolve_policy',
        errorName: 'TRPCError',
      },
    ]);
    expect(mockedCapture).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['UNAUTHORIZED', 403, 'Organization access denied'],
    ['NOT_FOUND', 404, 'Organization not found'],
  ] as const)('keeps expected %s TRPC refusals quiet', async (code, status, message) => {
    mockedSnapshot.mockRejectedValue(new TRPCError({ code }));

    const response = await callGet();

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: message });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(errorEvents(consoleError)).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(mockedCapture).not.toHaveBeenCalled();
  });

  it('preserves successful ETag and 304 revalidation behavior', async () => {
    mockedSnapshot.mockResolvedValue({ members: [] } as unknown as Awaited<
      ReturnType<typeof getNamedPolicyV2MemberSnapshot>
    >);

    const first = await callGet();
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(consoleError).not.toHaveBeenCalled();

    const second = await callGet(request({ 'If-None-Match': etag! }));
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
  });
});
