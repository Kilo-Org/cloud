// @jest-needs-db
process.env.NEXTAUTH_SECRET ||= 'test-nextauth-secret';

const mockEnsureMemberOrganizationAccess = jest.fn();
const mockConsumeProviderOAuthAttempt = jest.fn();
const mockUpsertSlackInstallation = jest.fn();
const mockInvalidateSlackBotTokenCache = jest.fn();
const mockReconcileSlackAdapterInstallation = jest.fn(async (..._args: unknown[]) => 'synced');
const mockExchangeSlackOAuthCode = jest.fn();
const mockCaptureException = jest.fn();
const mockCaptureMessage = jest.fn();
const mockAssertOrganizationSso = jest.fn(
  async (_context: unknown, _organizationId: unknown) => undefined
);

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/organizations/organization-sso-policy'),
  assertOrganizationSso: (context: unknown, organizationId: unknown) =>
    mockAssertOrganizationSso(context, organizationId),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: (...args: unknown[]) =>
    mockEnsureMemberOrganizationAccess(...args),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));
jest.mock('@/lib/bot', () => {
  const bot = {
    initialize: jest.fn(async () => {}),
    getAdapter: () => ({
      getInstallation: jest.fn(async () => null),
      setInstallation: jest.fn(async () => {}),
      deleteInstallation: jest.fn(async () => {}),
    }),
  };
  return { getBot: async () => bot };
});
jest.mock('@/lib/slack-bot/model-allow-list', () => ({
  getDefaultAllowedModel: jest.fn(async () => 'test/default-model'),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(),
  cancelProviderOAuthAttempt: jest.fn(),
  consumeProviderOAuthAttempt: (...args: unknown[]) => mockConsumeProviderOAuthAttempt(...args),
}));
jest.mock('@/lib/integrations/slack-service', () => {
  class SlackWorkspaceAlreadyConnectedError extends Error {
    constructor(teamName: string) {
      super(`${teamName} is already connected to another Kilo account or organization.`);
      this.name = 'SlackWorkspaceAlreadyConnectedError';
    }
  }
  return {
    SlackWorkspaceAlreadyConnectedError,
    exchangeSlackOAuthCode: (...args: unknown[]) => mockExchangeSlackOAuthCode(...args),
    getConflictingSlackInstallation: jest.fn(async () => null),
    invalidateSlackBotTokenCache: (...args: unknown[]) => mockInvalidateSlackBotTokenCache(...args),
    prepareSlackInstallation: jest.fn(async () => ({
      integrationId: 'integration-1',
      integrationExisted: false,
      credential: {},
    })),
    reconcileSlackAdapterInstallation: (...args: unknown[]) =>
      mockReconcileSlackAdapterInstallation(...args),
    SLACK_ADAPTER_SYNC_DEADLINE_MESSAGE: 'Slack adapter installation sync exceeded its deadline',
    upsertSlackInstallation: (...args: unknown[]) => mockUpsertSlackInstallation(...args),
  };
});

import { TRPCError } from '@trpc/server';
import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { createOAuthState } from '@/lib/integrations/oauth-state';
import { handleSlackOAuthCallback } from './slack-callback';

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const ORGANIZATION_ID = '7e3011af-e99d-444f-8171-54c2225b87dc';
const installation = { botToken: 'xoxb-token', botUserId: 'U_BOT', teamName: 'Kilo Team' };

const permissionDeniedError = new TRPCError({
  code: 'UNAUTHORIZED',
  message: 'You do not have the required organizational role to access this feature',
});

async function callCallback(
  owner: string,
  statePurpose: 'provider_install' | null = 'provider_install'
) {
  const state = await createOAuthState(owner, USER_ID, undefined, {
    provider: 'slack',
    ...(statePurpose ? { purpose: statePurpose } : {}),
  });
  const request = new NextRequest(
    `http://localhost:3000/api/integrations/slack/callback?code=code-1&state=${encodeURIComponent(state)}`
  );
  const response = await handleSlackOAuthCallback(request);
  return { response, state };
}

function makeCallbackRequest(query: string) {
  return new NextRequest(`http://localhost:3000/api/integrations/slack/callback?${query}`);
}

/** Every captured diagnostic carries the shared callback context and nothing raw. */
function expectRedactedDiagnostic(state: string, code?: string) {
  const calls = [...mockCaptureMessage.mock.calls, ...mockCaptureException.mock.calls];
  expect(calls).toHaveLength(1);
  const context = calls[0]![1] as { extra?: Record<string, unknown> };
  expect(context.extra).toEqual(
    expect.objectContaining({
      hasState: true,
      stateHash: expect.stringMatching(/^[0-9a-f]{8}$/),
    })
  );
  expect(context.extra).not.toHaveProperty('state');
  expect(context.extra).not.toHaveProperty('code');
  const serialized = JSON.stringify(context);
  expect(serialized).not.toContain(state);
  if (code) expect(serialized).not.toContain(code);
}

describe('handleSlackOAuthCallback organization authority', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID, is_admin: false },
      authFailedResponse: null,
    } as never);
    mockEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockConsumeProviderOAuthAttempt.mockResolvedValue(true);
    mockUpsertSlackInstallation.mockResolvedValue({ id: 'integration-1' });
    mockExchangeSlackOAuthCode.mockResolvedValue({ installationId: 'T123', installation });
  });

  it('refuses an organization completion by a plain member', async () => {
    mockEnsureMemberOrganizationAccess.mockRejectedValue(permissionDeniedError);

    const { response } = await callCallback(`org_${ORGANIZATION_ID}`);

    expect(response.status).toBe(307);
    expect(new URL(response.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'permission_required'
    );
    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockUpsertSlackInstallation).not.toHaveBeenCalled();
    expect(mockExchangeSlackOAuthCode).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('refuses a member completion that carries no install purpose', async () => {
    mockEnsureMemberOrganizationAccess.mockRejectedValue(permissionDeniedError);

    const { response, state } = await callCallback(`org_${ORGANIZATION_ID}`, null);

    expect(JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString())).not.toHaveProperty(
      'purpose'
    );
    expect(new URL(response.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'permission_required'
    );
    expect(mockUpsertSlackInstallation).not.toHaveBeenCalled();
    expect(mockExchangeSlackOAuthCode).not.toHaveBeenCalled();
  });

  it('refuses an organization completion when the live SSO policy denies a non-SSO session', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const { response } = await callCallback(`org_${ORGANIZATION_ID}`);

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'sso_required'
    );
    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORGANIZATION_ID
    );
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockExchangeSlackOAuthCode).not.toHaveBeenCalled();
    expect(mockUpsertSlackInstallation).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('fails closed without side effects when the SSO policy lookup is unavailable', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const { response } = await callCallback(`org_${ORGANIZATION_ID}`);

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'installation_failed'
    );
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockExchangeSlackOAuthCode).not.toHaveBeenCalled();
    expect(mockUpsertSlackInstallation).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalled();
  });

  it('completes an organization installation', async () => {
    mockEnsureMemberOrganizationAccess.mockResolvedValue('owner');

    const { response } = await callCallback(`org_${ORGANIZATION_ID}`);

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('success')).toBe(
      'installed'
    );
    expect(mockInvalidateSlackBotTokenCache).toHaveBeenCalledWith('integration-1');
    expect(mockReconcileSlackAdapterInstallation).toHaveBeenCalledWith(
      'T123',
      expect.objectContaining({
        getInstallation: expect.any(Function),
        setInstallation: expect.any(Function),
        deleteInstallation: expect.any(Function),
      }),
      expect.objectContaining({ deadline: expect.any(Number) })
    );
  });

  it('does not invalidate a cached token when the installation write fails', async () => {
    mockUpsertSlackInstallation.mockRejectedValueOnce(new Error('write failed'));

    const { response } = await callCallback(`user_${USER_ID}`);

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'installation_failed'
    );
    expect(mockInvalidateSlackBotTokenCache).not.toHaveBeenCalled();
  });

  it('does not require organization authority for a personal completion', async () => {
    const { response } = await callCallback(`user_${USER_ID}`);

    expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/integrations/slack');
    expect(new URL(response.headers.get('location') ?? '').searchParams.get('success')).toBe(
      'installed'
    );
    expect(mockEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
  });

  it('refuses an organization-scoped bearer token completing a personal flow before consuming the attempt', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID, is_admin: false },
      authFailedResponse: null,
      signedOrganizationId: ORGANIZATION_ID,
    } as never);

    const { response } = await callCallback(`user_${USER_ID}`);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockExchangeSlackOAuthCode).not.toHaveBeenCalled();
    expect(mockUpsertSlackInstallation).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('refuses a personal-scope-only bearer token completing an organization flow', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID, is_admin: false },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const { response } = await callCallback(`org_${ORGANIZATION_ID}`);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
  });
});

describe('handleSlackOAuthCallback diagnostics', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID, is_admin: false },
      authFailedResponse: null,
    } as never);
    mockEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockConsumeProviderOAuthAttempt.mockResolvedValue(true);
    mockUpsertSlackInstallation.mockResolvedValue({ id: 'integration-1' });
    mockExchangeSlackOAuthCode.mockResolvedValue({ installationId: 'T123', installation });
  });

  it('reports a provider error with the shared callback context', async () => {
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'slack',
      purpose: 'provider_install',
    });

    const response = await handleSlackOAuthCallback(
      makeCallbackRequest(`error=access_denied&state=${encodeURIComponent(state)}`)
    );

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'access_denied'
    );
    expectRedactedDiagnostic(state);
    expect(mockCaptureMessage.mock.calls[0]![1]).toEqual(
      expect.objectContaining({ extra: expect.objectContaining({ error: 'access_denied' }) })
    );
  });

  it('reports a missing code with the shared callback context', async () => {
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'slack',
      purpose: 'provider_install',
    });

    const response = await handleSlackOAuthCallback(
      makeCallbackRequest(`state=${encodeURIComponent(state)}`)
    );

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'missing_code'
    );
    expectRedactedDiagnostic(state);
  });

  it('reports a rejected state signature with the shared callback context', async () => {
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'slack',
      purpose: 'provider_install',
    });
    const tampered = `${state.slice(0, -1)}${state.endsWith('A') ? 'B' : 'A'}`;

    const response = await handleSlackOAuthCallback(
      makeCallbackRequest(`code=code-1&state=${encodeURIComponent(tampered)}`)
    );

    const redirect = new URL(response.headers.get('location') ?? '');
    expect(`${redirect.pathname}${redirect.search}`).toBe('/integrations?error=invalid_state');
    expectRedactedDiagnostic(tampered, 'code-1');
  });

  it('reports an installation failure with the shared callback context', async () => {
    mockExchangeSlackOAuthCode.mockRejectedValue(new Error('slack exchange failed'));

    const { response, state } = await callCallback(`user_${USER_ID}`);

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('error')).toBe(
      'installation_failed'
    );
    expectRedactedDiagnostic(state, 'code-1');
  });

  it('returns the redirect promptly when the adapter sync exceeds its deadline', async () => {
    jest.useFakeTimers();
    try {
      let syncStarted: () => void = () => {};
      const started = new Promise<void>(resolve => {
        syncStarted = resolve;
      });
      mockReconcileSlackAdapterInstallation.mockImplementationOnce(() => {
        syncStarted();
        return new Promise<string>(() => {});
      });

      const pending = callCallback(`user_${USER_ID}`);
      await started;
      await jest.advanceTimersByTimeAsync(10_000);
      const { response } = await pending;

      expect(new URL(response.headers.get('location') ?? '').searchParams.get('success')).toBe(
        'installed'
      );
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Slack adapter installation sync exceeded its deadline',
        }),
        expect.objectContaining({
          tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
          extra: { stage: 'sync_adapter_installation', attempts: 1 },
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports the adapter error when a retry would exhaust the deadline', async () => {
    jest.useFakeTimers();
    try {
      mockReconcileSlackAdapterInstallation.mockImplementationOnce(async () => {
        await jest.advanceTimersByTimeAsync(3_950);
        throw new Error('adapter store unavailable');
      });

      const { response } = await callCallback(`user_${USER_ID}`);

      expect(new URL(response.headers.get('location') ?? '').searchParams.get('success')).toBe(
        'installed'
      );
      expect(mockReconcileSlackAdapterInstallation).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'adapter store unavailable' }),
        expect.objectContaining({
          tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
          extra: { stage: 'sync_adapter_installation', attempts: 1 },
        })
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
