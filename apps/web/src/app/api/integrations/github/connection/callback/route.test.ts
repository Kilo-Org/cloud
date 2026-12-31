import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  consumeGitHubConnectionOAuthState,
  verifyGitHubConnectionOAuthState,
} from '@/lib/integrations/github/connection-state';
import {
  completeGitHubConnectionAttempt,
  getGitHubConnectionCallbackAttempt,
  recordGitHubConnectionDiscovery,
} from '@/lib/integrations/github/connection-service';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { exchangeGitHubOAuthCode } from '@/lib/integrations/platforms/github/adapter';
import {
  discoverAuthorizedGitHubInstallations,
  verifyGitHubInstallationAuthorization,
} from '@/lib/integrations/github/installation-authorization';
import {
  GITHUB_INSTALLATION_ADMINISTRATION_LISTING,
  GitHubListingBudgetExceededError,
} from '@/lib/integrations/platforms/github/listing-budget';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  OrganizationSsoRequiredError,
  assertOAuthOrganizationSso,
  buildInteractiveOrganizationSsoContext,
} from '@/lib/integrations/oauth/common';

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/integrations/github/connection-state');
jest.mock('@/lib/integrations/github/connection-service');
jest.mock('@/lib/integrations/platforms/github/adapter');
jest.mock('@/lib/integrations/github/installation-authorization');
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@/lib/integrations/oauth/common', () => ({
  ...jest.requireActual('@/lib/integrations/oauth/common'),
  assertOAuthOrganizationSso: jest.fn(),
  buildInteractiveOrganizationSsoContext: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/github/app-selector', () => ({
  getGitHubAppCredentials: () => ({ appId: '7' }),
}));

const attemptId = '00000000-0000-4000-8000-000000000001';
const organizationId = '00000000-0000-4000-8000-000000000002';
const candidate = {
  installationId: '44',
  accountId: '99',
  accountLogin: 'acme',
  accountType: 'Organization' as const,
};
const attempt = {
  id: attemptId,
  kilo_user_id: 'oauth/user',
  owner_type: 'org' as const,
  owner_id: organizationId,
  github_app_type: 'standard' as const,
  selected_installation_id: '44' as string | null,
  github_user_id: '12',
  eligible_installations: [candidate],
  completed_integration_id: null,
  return_to: null,
  expires_at: '2099-01-01T00:00:00.000Z',
  consumed_at: null,
  created_at: '2026-09-05T00:00:00.000Z',
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [] }),
      }),
    }),
  },
}));

const mockedGetUser = jest.mocked(getUserFromAuth);
const mockedVerifyState = jest.mocked(verifyGitHubConnectionOAuthState);
const mockedConsumeState = jest.mocked(consumeGitHubConnectionOAuthState);
const mockedExchange = jest.mocked(exchangeGitHubOAuthCode);
const mockedDiscover = jest.mocked(discoverAuthorizedGitHubInstallations);
const mockedVerify = jest.mocked(verifyGitHubInstallationAuthorization);
const mockedRecordDiscovery = jest.mocked(recordGitHubConnectionDiscovery);
const mockedComplete = jest.mocked(completeGitHubConnectionAttempt);
const mockedGetCallbackAttempt = jest.mocked(getGitHubConnectionCallbackAttempt);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedAssertOAuthOrganizationSso = jest.mocked(assertOAuthOrganizationSso);
const mockedBuildInteractiveOrganizationSsoContext = jest.mocked(
  buildInteractiveOrganizationSsoContext
);
const mockedCaptureException = jest.mocked(captureException);
const mockedCaptureMessage = jest.mocked(captureMessage);
const ssoContext = { browserSso: {} };
let consoleErrorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.resetAllMocks();
  consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  attempt.selected_installation_id = '44';
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
  } as never);
  mockedVerifyState.mockResolvedValue({
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
  });
  mockedGetCallbackAttempt.mockResolvedValue(attempt);
  mockedExchange.mockResolvedValue({ id: '12', login: 'owner', accessToken: 'token' });
  mockedEnsureMemberOrganizationAccess.mockResolvedValue('admin');
  mockedBuildInteractiveOrganizationSsoContext.mockReturnValue(ssoContext as never);
  mockedAssertOAuthOrganizationSso.mockResolvedValue(undefined);
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
});

test('records only server-authorized discovery candidates', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedDiscover.mockResolvedValue({
    identity: { id: '12', login: 'owner' },
    candidates: [candidate],
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(mockedRecordDiscovery).toHaveBeenCalledWith({
    attemptId,
    userId: 'oauth/user',
    githubUserId: '12',
    candidates: [candidate],
  });
  expect(response.headers.get('location')).toContain(`github_connection_attempt=${attemptId}`);
  expect(mockedExchange).toHaveBeenCalledWith(
    'code',
    'standard',
    'verifier',
    new URL('/api/integrations/github/connection/callback', APP_URL).toString()
  );
});

test('rejects a missing, expired, or consumed-incomplete attempt before consuming OAuth state', async () => {
  mockedGetCallbackAttempt.mockResolvedValue(null);
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest('https://example.test/callback?state=state&code=code') as never
  );

  expect(mockedGetCallbackAttempt).toHaveBeenCalledWith(attemptId, 'oauth/user');
  expect(mockedConsumeState).not.toHaveBeenCalled();
  expect(mockedExchange).not.toHaveBeenCalled();
  expect(response.headers.get('location')).toContain('github_connection_error=invalid_attempt');
});

test('allows a completed consumed attempt to replay idempotently', async () => {
  mockedGetCallbackAttempt.mockResolvedValue({
    ...attempt,
    consumed_at: '2026-09-05T00:05:00.000Z',
    completed_integration_id: '00000000-0000-4000-8000-000000000003',
  } as never);
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedVerify.mockResolvedValue({ identity: { id: '12', login: 'owner' }, candidate });
  mockedComplete.mockResolvedValue({
    ok: true,
    integrationId: '00000000-0000-4000-8000-000000000003',
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest('https://example.test/callback?state=state&code=code') as never
  );

  expect(mockedComplete).toHaveBeenCalledWith(
    expect.objectContaining({
      attemptId,
      userId: 'oauth/user',
      githubUserId: '12',
      candidate,
    })
  );
  expect(response.headers.get('location')).toContain('github_connection=success');
});

test('refuses an organization attempt when the credential is bound to another tenant', async () => {
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    signedOrganizationId: '00000000-0000-4000-8000-000000000099',
  } as never);
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest('https://example.test/callback?state=state&code=code') as never
  );

  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
  expect(mockedVerifyState).toHaveBeenCalledWith('state', 'oauth/user');
  expect(mockedConsumeState).not.toHaveBeenCalled();
  expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
  expect(mockedAssertOAuthOrganizationSso).not.toHaveBeenCalled();
  expect(mockedExchange).not.toHaveBeenCalled();
  expect(mockedRecordDiscovery).not.toHaveBeenCalled();
  expect(mockedComplete).not.toHaveBeenCalled();
});

test('refuses an organization attempt when the credential is personal-scope-only', async () => {
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    utsPersonalScopeOnly: true,
  } as never);
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest('https://example.test/callback?state=state&code=code') as never
  );

  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
  expect(mockedVerifyState).toHaveBeenCalledWith('state', 'oauth/user');
  expect(mockedConsumeState).not.toHaveBeenCalled();
  expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
  expect(mockedAssertOAuthOrganizationSso).not.toHaveBeenCalled();
  expect(mockedExchange).not.toHaveBeenCalled();
});

test('rechecks GitHub and Kilo authority before completing confirmation', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedVerify.mockResolvedValue({ identity: { id: '12', login: 'owner' }, candidate });
  mockedComplete.mockImplementation(async input => {
    await input.authorizeOwner({ type: 'org', id: organizationId });
    return { ok: true, integrationId: '00000000-0000-4000-8000-000000000003' };
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledTimes(2);
  expect(mockedAssertOAuthOrganizationSso).toHaveBeenCalledTimes(2);
  expect(mockedAssertOAuthOrganizationSso).toHaveBeenNthCalledWith(1, ssoContext, organizationId);
  expect(mockedAssertOAuthOrganizationSso).toHaveBeenNthCalledWith(2, ssoContext, organizationId);
  expect(response.headers.get('location')).toContain('github_connection=success');
  expect(consoleErrorSpy).not.toHaveBeenCalled();
  expect(mockedCaptureException).not.toHaveBeenCalled();
});

test('enforces organization SSO policy before exchanging the discovery OAuth code', async () => {
  const auth = {
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    browserSessionSsoOrganization: 'workos-org',
    ssoSourceOrganizationId: organizationId,
  };
  mockedGetUser.mockResolvedValue(auth as never);
  mockedBuildInteractiveOrganizationSsoContext.mockReturnValue({
    browserSso: { workosOrganizationId: 'workos-org', ssoOrganizationId: organizationId },
  } as never);
  mockedAssertOAuthOrganizationSso.mockRejectedValue(new OrganizationSsoRequiredError());
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'secret-verifier',
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest('https://example.test/callback?state=state&code=secret-code') as never
  );

  expect(mockedBuildInteractiveOrganizationSsoContext).toHaveBeenCalledWith(auth);
  expect(mockedAssertOAuthOrganizationSso).toHaveBeenCalledWith(
    { browserSso: { workosOrganizationId: 'workos-org', ssoOrganizationId: organizationId } },
    organizationId
  );
  expect(mockedExchange).not.toHaveBeenCalled();
  expect(mockedRecordDiscovery).not.toHaveBeenCalled();
  expect(mockedComplete).not.toHaveBeenCalled();
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain('github_connection_error=sso_required');
  expect(mockedCaptureException).not.toHaveBeenCalled();
});

test('rechecks organization SSO policy before completing the connection', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedVerify.mockResolvedValue({ identity: { id: '12', login: 'owner' }, candidate });
  mockedComplete.mockImplementation(async input => {
    await input.authorizeOwner({ type: 'org', id: organizationId });
    return { ok: true, integrationId: '00000000-0000-4000-8000-000000000003' };
  });
  mockedAssertOAuthOrganizationSso
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new OrganizationSsoRequiredError());
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest('https://example.test/callback?state=state&code=code') as never
  );

  expect(mockedAssertOAuthOrganizationSso).toHaveBeenCalledTimes(2);
  expect(mockedAssertOAuthOrganizationSso).toHaveBeenNthCalledWith(2, ssoContext, organizationId);
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain('github_connection_error=sso_required');
  expect(response.headers.get('location')).not.toContain('github_connection=success');
  expect(mockedCaptureException).not.toHaveBeenCalled();
});

test('fails closed on non-policy SSO lookup errors before exchanging the OAuth code', async () => {
  mockedAssertOAuthOrganizationSso.mockRejectedValue(new Error('SERVICE_UNAVAILABLE internal'));
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest('https://example.test/callback?state=state&code=code') as never
  );

  expect(mockedExchange).not.toHaveBeenCalled();
  expect(mockedRecordDiscovery).not.toHaveBeenCalled();
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain(
    'github_connection_error=authorization_revoked'
  );
  expect(mockedCaptureException).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain('SERVICE_UNAVAILABLE internal');
});

test('logs and captures a sanitized authorization failure', async () => {
  const rawState = 'raw-sensitive-state';
  const rawCode = 'secret-oauth-code';
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'secret-verifier',
  });
  mockedEnsureMemberOrganizationAccess.mockRejectedValue(new Error('revoked internal detail'));
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=${rawState}&code=${rawCode}`) as never
  );

  expect(response.headers.get('location')).toContain(
    'github_connection_error=authorization_revoked'
  );
  const stateHash = createHash('sha256').update(rawState).digest('hex').slice(0, 8);
  const tags = {
    endpoint: 'github/connection/callback',
    stage: 'authorize_owner',
    reason: 'authorization_revoked',
    flowStage: 'discover',
    ownerType: 'org',
    githubAppType: 'standard',
  };
  const extra = {
    hasCode: true,
    hasState: true,
    stateHash,
    hasProviderError: false,
    attemptId,
    errorName: 'Error',
  };
  expect(consoleErrorSpy).toHaveBeenCalledWith('GitHub connection callback failed', {
    ...tags,
    ...extra,
  });
  expect(mockedCaptureException).toHaveBeenCalledTimes(1);
  const [capturedError, captureOptions] = mockedCaptureException.mock.calls[0];
  expect(capturedError).toBeInstanceOf(Error);
  expect((capturedError as Error).message).toBe('GitHub connection callback failed');
  expect(captureOptions).toEqual({ tags, extra });
  const captured = JSON.stringify({
    console: consoleErrorSpy.mock.calls,
    sentry: [captureOptions],
  });
  for (const secret of [rawState, rawCode, 'secret-verifier', 'revoked internal detail']) {
    expect(captured).not.toContain(secret);
  }
});

test('logs a sanitized storage failure and redirects to connection_failed', async () => {
  const rawState = 'raw-sensitive-state';
  const rawCode = 'secret-oauth-code';
  mockedConsumeState.mockResolvedValue({ status: 'storage_error', reason: 'storage_unavailable' });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=${rawState}&code=${rawCode}`) as never
  );

  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain('github_connection_error=connection_failed');
  expect(response.headers.get('location')).not.toContain('invalid_state');
  expect(mockedExchange).not.toHaveBeenCalled();
  expect(mockedRecordDiscovery).not.toHaveBeenCalled();
  expect(mockedComplete).not.toHaveBeenCalled();
  const stateHash = createHash('sha256').update(rawState).digest('hex').slice(0, 8);
  const tags = {
    endpoint: 'github/connection/callback',
    stage: 'consume_state',
    reason: 'storage_unavailable',
  };
  const extra = {
    hasCode: true,
    hasState: true,
    stateHash,
    hasProviderError: false,
    attemptId,
  };
  expect(consoleErrorSpy).toHaveBeenCalledWith('GitHub connection callback storage failed', {
    ...tags,
    ...extra,
  });
  expect(mockedCaptureMessage).toHaveBeenCalledWith('GitHub connection callback storage failure', {
    level: 'error',
    tags,
    extra,
  });
  expect(mockedCaptureException).not.toHaveBeenCalled();
  const telemetry = JSON.stringify({
    console: consoleErrorSpy.mock.calls,
    sentry: mockedCaptureMessage.mock.calls,
  });
  for (const secret of [rawState, rawCode]) {
    expect(telemetry).not.toContain(secret);
  }
});

test('captures sanitized OAuth exchange failures', async () => {
  const rawState = 'raw-sensitive-state';
  const rawCode = 'secret-oauth-code';
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'secret-verifier',
  });
  mockedExchange.mockRejectedValue(new Error('upstream token failure'));
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=${rawState}&code=${rawCode}`) as never
  );

  expect(response.headers.get('location')).toContain('github_connection_error=connection_failed');
  expect(consoleErrorSpy).toHaveBeenCalledWith(
    'GitHub connection callback failed',
    expect.objectContaining({
      endpoint: 'github/connection/callback',
      stage: 'exchange_oauth_code',
      reason: 'connection_failed',
      flowStage: 'discover',
      ownerType: 'org',
      githubAppType: 'standard',
      attemptId,
      errorName: 'Error',
    })
  );
  expect(mockedCaptureException).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'GitHub connection callback failed' }),
    {
      tags: {
        endpoint: 'github/connection/callback',
        stage: 'exchange_oauth_code',
        reason: 'connection_failed',
        flowStage: 'discover',
        ownerType: 'org',
        githubAppType: 'standard',
      },
      extra: expect.objectContaining({ attemptId, errorName: 'Error' }),
    }
  );
  expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain('upstream token failure');
});

test('captures database failures while recording discovery', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedDiscover.mockResolvedValue({
    identity: { id: '12', login: 'owner' },
    candidates: [candidate],
  });
  mockedRecordDiscovery.mockRejectedValue(new Error('database unavailable'));
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );

  expect(response.headers.get('location')).toContain('github_connection_error=connection_failed');
  expect(consoleErrorSpy).toHaveBeenCalledWith(
    'GitHub connection callback failed',
    expect.objectContaining({
      stage: 'record_discovery',
      reason: 'connection_failed',
      flowStage: 'discover',
    })
  );
  expect(mockedCaptureException).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({
      tags: expect.objectContaining({
        endpoint: 'github/connection/callback',
        stage: 'record_discovery',
        reason: 'connection_failed',
      }),
      extra: expect.objectContaining({ attemptId, errorName: 'Error' }),
    })
  );
});

test('fails closed when destination administration was revoked', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedEnsureMemberOrganizationAccess.mockRejectedValue(new Error('revoked'));
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(mockedExchange).not.toHaveBeenCalled();
  expect(response.headers.get('location')).toContain(
    'github_connection_error=authorization_revoked'
  );
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
});

test('rejects confirmation when the attempt has no selected installation', async () => {
  attempt.selected_installation_id = null;
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(response.headers.get('location')).toContain('github_connection_error=invalid_selection');
  expect(mockedVerify).not.toHaveBeenCalled();
  expect(mockedComplete).not.toHaveBeenCalled();
});

test('redirects a known organization attempt failure to its integration page', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedExchange.mockRejectedValue(new Error('transport failure'));
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain('github_connection_error=connection_failed');
});

test('reports the discovery listing outcome at the page bound', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedDiscover.mockRejectedValue(
    new GitHubListingBudgetExceededError(
      'GitHub pagination limit exceeded: installation administration listing returned more than 100 pages',
      GITHUB_INSTALLATION_ADMINISTRATION_LISTING
    )
  );
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(mockedRecordDiscovery).not.toHaveBeenCalled();
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain(
    'github_connection_error=installation_listing_too_large'
  );
  expect(consoleErrorSpy).toHaveBeenCalledWith(
    'GitHub connection callback failed',
    expect.objectContaining({
      endpoint: 'github/connection/callback',
      stage: 'discover_installations',
      reason: 'installation_listing_too_large',
      flowStage: 'discover',
      ownerType: 'org',
      githubAppType: 'standard',
    })
  );
  expect(mockedCaptureException).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({
      tags: expect.objectContaining({
        stage: 'discover_installations',
        reason: 'installation_listing_too_large',
      }),
    })
  );
});

test('reports the confirmation listing outcome at the page bound', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedVerify.mockRejectedValue(
    new GitHubListingBudgetExceededError(
      'GitHub pagination limit exceeded: installation administration listing returned more than 100 pages',
      GITHUB_INSTALLATION_ADMINISTRATION_LISTING
    )
  );
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(mockedComplete).not.toHaveBeenCalled();
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain(
    'github_connection_error=installation_listing_too_large'
  );
});

test('reports a membership read at the bound as a generic connection failure', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedDiscover.mockRejectedValue(
    new GitHubListingBudgetExceededError(
      'GitHub pagination limit exceeded: GitHub organization membership listing returned more than 100 pages',
      'GitHub organization membership listing'
    )
  );
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(mockedRecordDiscovery).not.toHaveBeenCalled();
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain('github_connection_error=connection_failed');
});

test.each([
  ['?state=state&error=access_denied', 'access_denied'],
  ['?state=state', 'missing_code'],
])('redirects known OAuth failure %s to the organization destination', async (query, error) => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  const { GET } = await import('./route');
  const response = await GET(new NextRequest(`https://example.test/callback${query}`) as never);
  expect(response.headers.get('location')).toContain(
    `/organizations/${organizationId}/integrations/github`
  );
  expect(response.headers.get('location')).toContain(`github_connection_error=${error}`);
});
