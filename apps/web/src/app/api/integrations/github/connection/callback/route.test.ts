import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { consumeGitHubConnectionOAuthState } from '@/lib/integrations/github/connection-state';
import {
  completeGitHubConnectionAttempt,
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
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  setTag: jest.fn(),
  trpcMiddleware: jest.fn(() => (opts: { next: () => unknown }) => opts.next()),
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
const otherOrganizationId = '00000000-0000-4000-8000-000000000004';
const candidate = {
  installationId: '44',
  accountId: '99',
  accountLogin: 'acme',
  accountType: 'Organization' as const,
};
const attempt = {
  id: attemptId,
  kilo_user_id: 'oauth/user',
  owner_type: 'org' as 'org' | 'user',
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
        where: () => ({ limit: async () => [attempt] }),
      }),
    }),
  },
}));

const mockedGetUser = jest.mocked(getUserFromAuth);
const mockedConsumeState = jest.mocked(consumeGitHubConnectionOAuthState);
const mockedExchange = jest.mocked(exchangeGitHubOAuthCode);
const mockedDiscover = jest.mocked(discoverAuthorizedGitHubInstallations);
const mockedVerify = jest.mocked(verifyGitHubInstallationAuthorization);
const mockedRecordDiscovery = jest.mocked(recordGitHubConnectionDiscovery);
const mockedComplete = jest.mocked(completeGitHubConnectionAttempt);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedAssertOAuthOrganizationSso = jest.mocked(assertOAuthOrganizationSso);
const mockedBuildInteractiveOrganizationSsoContext = jest.mocked(
  buildInteractiveOrganizationSsoContext
);
const mockedCaptureException = jest.mocked(captureException);
const ssoContext = { browserSso: {} };
let consoleErrorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.resetAllMocks();
  consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  attempt.selected_installation_id = '44';
  attempt.owner_type = 'org';
  attempt.owner_id = organizationId;
  attempt.kilo_user_id = 'oauth/user';
  attempt.consumed_at = null;
  attempt.expires_at = '2099-01-01T00:00:00.000Z';
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
  } as never);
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

test('rejects a mismatched organization credential before exchanging the OAuth code', async () => {
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    signedOrganizationId: otherOrganizationId,
  } as never);
  mockedConsumeState.mockResolvedValue({
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
  expect(mockedExchange).not.toHaveBeenCalled();
  expect(mockedRecordDiscovery).not.toHaveBeenCalled();
  expect(mockedComplete).not.toHaveBeenCalled();
});

test('rejects a mismatched organization credential before OAuth query errors', async () => {
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    utsSignedOrganizationId: otherOrganizationId,
  } as never);
  mockedConsumeState.mockResolvedValue({
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest('https://example.test/callback?state=state&error=access_denied') as never
  );
  expect(response.status).toBe(403);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
  expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
});

test('rejects a personal-scope-only credential targeting an organization attempt', async () => {
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    utsPersonalScopeOnly: true,
  } as never);
  mockedConsumeState.mockResolvedValue({
    attemptId,
    stage: 'confirm',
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
  expect(mockedExchange).not.toHaveBeenCalled();
  expect(mockedComplete).not.toHaveBeenCalled();
});

test('rejects an organization-scoped credential targeting a personal attempt', async () => {
  attempt.owner_type = 'user';
  attempt.owner_id = 'oauth/user';
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    signedOrganizationId: organizationId,
  } as never);
  mockedConsumeState.mockResolvedValue({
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
  expect(mockedExchange).not.toHaveBeenCalled();
  expect(mockedRecordDiscovery).not.toHaveBeenCalled();
});

test('admits a personal-scope-only credential targeting a personal attempt', async () => {
  attempt.owner_type = 'user';
  attempt.owner_id = 'oauth/user';
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    utsPersonalScopeOnly: true,
  } as never);
  mockedConsumeState.mockResolvedValue({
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
    new NextRequest('https://example.test/callback?state=state&code=code') as never
  );
  expect(mockedRecordDiscovery).toHaveBeenCalledTimes(1);
  expect(response.headers.get('location')).toContain(`github_connection_attempt=${attemptId}`);
});

test.each([
  ['signedOrganizationId', organizationId],
  ['utsSignedOrganizationId', organizationId],
  ['signedOrganizationId', organizationId.toUpperCase()],
])('admits a matching %s organization credential', async (field, value) => {
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    [field]: value,
  } as never);
  mockedConsumeState.mockResolvedValue({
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
    new NextRequest('https://example.test/callback?state=state&code=code') as never
  );
  expect(response.headers.get('location')).toContain('github_connection=success');
  expect(mockedComplete).toHaveBeenCalledTimes(1);
});

test('rechecks the signed organization scope when completing the connection', async () => {
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
    signedOrganizationId: organizationId,
  } as never);
  mockedConsumeState.mockResolvedValue({
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
  });
  mockedVerify.mockResolvedValue({ identity: { id: '12', login: 'owner' }, candidate });
  const authorizationErrors: unknown[] = [];
  mockedComplete.mockImplementation(async input => {
    try {
      await input.authorizeOwner({ type: 'org', id: otherOrganizationId });
    } catch (error) {
      authorizationErrors.push(error);
    }
    return { ok: true, integrationId: '00000000-0000-4000-8000-000000000003' };
  });
  const { GET } = await import('./route');
  await GET(new NextRequest('https://example.test/callback?state=state&code=code') as never);
  expect(authorizationErrors).toHaveLength(1);
  expect((authorizationErrors[0] as Error).message).toBe(
    'Organization does not match the credential'
  );
  expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledTimes(1);
});

test('rechecks GitHub and Kilo authority before completing confirmation', async () => {
  mockedConsumeState.mockResolvedValue({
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

test('captures sanitized OAuth exchange failures', async () => {
  const rawState = 'raw-sensitive-state';
  const rawCode = 'secret-oauth-code';
  mockedConsumeState.mockResolvedValue({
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
