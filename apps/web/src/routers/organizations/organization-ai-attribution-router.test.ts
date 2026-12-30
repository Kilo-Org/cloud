import { TRPCError } from '@trpc/server';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type { User } from '@kilocode/db/schema';
import type * as OrganizationUtils from '@kilocode/web-shared/routers/organizations/utils';
import { AIAttributionServiceError } from '@/lib/ai-attribution-service';
import { organizationAiAttributionRouter } from './organization-ai-attribution-router';

type MembershipRole = 'owner' | 'member' | 'admin' | 'billing_manager';

const mockEnsureMemberOrganizationAccess = jest.fn<
  Promise<MembershipRole>,
  [{ id: string }, string, readonly MembershipRole[] | undefined]
>();
const mockAssertOrganizationSso = jest.fn<Promise<void>, [unknown, string]>();
const mockTrackAIAttribution = jest.fn<Promise<unknown>, [unknown]>();

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<typeof OrganizationUtils>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureMemberOrganizationAccess: (
      user: { id: string },
      organizationId: string,
      roles?: readonly MembershipRole[]
    ) => mockEnsureMemberOrganizationAccess(user, organizationId, roles),
    assertOrganizationSso: (ctx: unknown, organizationId: string) =>
      mockAssertOrganizationSso(ctx, organizationId),
  };
});

jest.mock('@/lib/ai-attribution-service', () => ({
  ...jest.requireActual('@/lib/ai-attribution-service'),
  trackAIAttribution: (params: unknown) => mockTrackAIAttribution(params),
}));

const createCaller = createCallerFactory(organizationAiAttributionRouter);

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const USER_ID = 'user-1';

const trackPayload = {
  organizationId: ORGANIZATION_ID,
  project_id: 'my-project',
  branch: 'main',
  file_path: 'src/index.ts',
  status: 'accepted' as const,
  task_id: null,
  lines_added: [{ line_number: 0, line_hash: 'a'.repeat(40) }],
  lines_removed: [],
};

function caller(overrides: { signedOrganizationId?: string; utsPersonalScopeOnly?: true } = {}) {
  return createCaller({ user: { id: USER_ID } as User, ...overrides });
}

function allowMembership(role: MembershipRole | null) {
  mockEnsureMemberOrganizationAccess.mockImplementation(async (_user, _organizationId, roles) => {
    if (role === null) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      });
    }
    if (roles !== undefined && !roles.includes(role)) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role to access this feature',
      });
    }
    return role;
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  allowMembership('member');
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockTrackAIAttribution.mockResolvedValue({ id: 1 });
});

describe('organizations.aiAttribution.whoami', () => {
  it('returns the signed-in identity and organization role for an owner', async () => {
    allowMembership('owner');

    await expect(caller().whoami({ organizationId: ORGANIZATION_ID })).resolves.toEqual({
      user_id: USER_ID,
      organization_id: ORGANIZATION_ID,
      organization_role: 'owner',
    });
    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      { id: USER_ID },
      ORGANIZATION_ID,
      ['owner', 'member']
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: USER_ID } }),
      ORGANIZATION_ID
    );
  });

  it('rejects a credential signed for another organization before reading membership', async () => {
    await expect(
      caller({ signedOrganizationId: OTHER_ORGANIZATION_ID }).whoami({
        organizationId: ORGANIZATION_ID,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  });

  it('rejects a personal-only credential targeting an organization', async () => {
    await expect(
      caller({ utsPersonalScopeOnly: true }).whoami({ organizationId: ORGANIZATION_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
  });

  it('rejects a non-member or soft-deleted organization without reading identity', async () => {
    allowMembership(null);

    await expect(caller().whoami({ organizationId: ORGANIZATION_ID })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      { id: USER_ID },
      ORGANIZATION_ID,
      ['owner', 'member']
    );
  });

  it.each(['admin', 'billing_manager'] as const)('rejects the %s organization role', async role => {
    allowMembership(role);

    await expect(caller().whoami({ organizationId: ORGANIZATION_ID })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      { id: USER_ID },
      ORGANIZATION_ID,
      ['owner', 'member']
    );
  });

  it('surfaces a live SSO policy refusal', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(caller().whoami({ organizationId: ORGANIZATION_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
  });

  it('starts membership and SSO lookups before either settles', async () => {
    const membership = Promise.withResolvers<MembershipRole>();
    const sso = Promise.withResolvers<void>();
    mockEnsureMemberOrganizationAccess.mockReturnValue(membership.promise);
    mockAssertOrganizationSso.mockReturnValue(sso.promise);

    const read = caller().whoami({ organizationId: ORGANIZATION_ID });
    for (let i = 0; i < 100; i++) {
      if (
        mockEnsureMemberOrganizationAccess.mock.calls.length > 0 &&
        mockAssertOrganizationSso.mock.calls.length > 0
      ) {
        break;
      }
      await Promise.resolve();
    }

    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledTimes(1);
    expect(mockAssertOrganizationSso).toHaveBeenCalledTimes(1);

    sso.resolve();
    membership.resolve('member');
    await expect(read).resolves.toMatchObject({ organization_role: 'member' });
  });

  it('reports a membership refusal ahead of an SSO refusal when both lookups reject', async () => {
    mockEnsureMemberOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'Membership refused' })
    );
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'SSO sign-in required' })
    );

    await expect(caller().whoami({ organizationId: ORGANIZATION_ID })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Membership refused',
    });
  });
});

describe('organizations.aiAttribution.track', () => {
  it('tracks with the server-derived user and organization identity', async () => {
    const result = { id: 42 };
    mockTrackAIAttribution.mockResolvedValue(result);

    await expect(caller().track(trackPayload)).resolves.toEqual(result);
    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      { id: USER_ID },
      ORGANIZATION_ID,
      ['owner', 'member']
    );
    const { organizationId, ...payload } = trackPayload;
    expect(organizationId).toBe(ORGANIZATION_ID);
    expect(mockTrackAIAttribution).toHaveBeenCalledWith({
      ...payload,
      user_id: USER_ID,
      organization_id: ORGANIZATION_ID,
    });
  });

  it('rejects a cross-tenant credential without writing attribution', async () => {
    await expect(
      caller({ signedOrganizationId: OTHER_ORGANIZATION_ID }).track(trackPayload)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockTrackAIAttribution).not.toHaveBeenCalled();
  });

  it('rejects a billing_manager role without writing attribution', async () => {
    allowMembership('billing_manager');

    await expect(caller().track(trackPayload)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockTrackAIAttribution).not.toHaveBeenCalled();
  });

  it('rejects a non-member or soft-deleted organization without writing attribution', async () => {
    allowMembership(null);

    await expect(caller().track(trackPayload)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockTrackAIAttribution).not.toHaveBeenCalled();
  });

  test.each([
    { failure: 'too_many_requests', status: 429, code: 'TOO_MANY_REQUESTS' },
    { failure: 'payload_too_large', status: 413, code: 'PAYLOAD_TOO_LARGE' },
    { failure: 'bad_request', status: 400, code: 'BAD_REQUEST' },
    { failure: 'upstream_error', status: 500, code: 'INTERNAL_SERVER_ERROR' },
  ] as const)('maps a $failure worker refusal to $code', async ({ failure, status, code }) => {
    mockTrackAIAttribution.mockRejectedValue(
      new AIAttributionServiceError(failure, status, 'safe attribution error')
    );

    await expect(caller().track(trackPayload)).rejects.toMatchObject({
      code,
      message: 'safe attribution error',
    });
  });

  it('sanitizes an unexpected worker error', async () => {
    mockTrackAIAttribution.mockRejectedValue(new Error('raw upstream detail'));

    await expect(caller().track(trackPayload)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to track AI attribution',
    });
  });

  it('rejects an SSO policy refusal without writing attribution', async () => {
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(caller().track(trackPayload)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockTrackAIAttribution).not.toHaveBeenCalled();
  });

  it('rejects an invalid tracking payload before accessing membership or the worker', async () => {
    await expect(
      caller().track({
        ...trackPayload,
        lines_added: [{ line_number: 0, line_hash: 'not-a-sha1' }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockTrackAIAttribution).not.toHaveBeenCalled();
  });
});
