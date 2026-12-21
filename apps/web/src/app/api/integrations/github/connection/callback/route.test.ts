import { NextRequest } from 'next/server';
import { captureMessage } from '@sentry/nextjs';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { consumeGitHubConnectionOAuthState } from '@/lib/integrations/github/connection-state';
import {
  completeGitHubConnectionAttempt,
  recordGitHubConnectionDiscovery,
} from '@/lib/integrations/github/connection-service';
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

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/integrations/github/connection-state');
jest.mock('@/lib/integrations/github/connection-service');
jest.mock('@/lib/integrations/platforms/github/adapter');
jest.mock('@/lib/integrations/github/installation-authorization');
jest.mock('@kilocode/web-shared/routers/organizations/utils');
jest.mock('@/lib/integrations/platforms/github/app-selector', () => ({
  getGitHubAppCredentials: () => ({ appId: '7' }),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureMessage: jest.fn(),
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
  selected_installation_id: '44',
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
const mockedCaptureMessage = jest.mocked(captureMessage);
const mockedExchange = jest.mocked(exchangeGitHubOAuthCode);
const mockedDiscover = jest.mocked(discoverAuthorizedGitHubInstallations);
const mockedVerify = jest.mocked(verifyGitHubInstallationAuthorization);
const mockedRecordDiscovery = jest.mocked(recordGitHubConnectionDiscovery);
const mockedComplete = jest.mocked(completeGitHubConnectionAttempt);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);

beforeEach(() => {
  jest.resetAllMocks();
  mockedGetUser.mockResolvedValue({
    user: { id: 'oauth/user' },
    authFailedResponse: null,
  } as never);
  mockedExchange.mockResolvedValue({ id: '12', login: 'owner', accessToken: 'token' });
  mockedEnsureMemberOrganizationAccess.mockResolvedValue('admin');
});

test('records only server-authorized discovery candidates', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'discover',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
    selectedInstallationId: candidate.installationId,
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
});

test('rechecks GitHub and Kilo authority before completing confirmation', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
    selectedInstallationId: candidate.installationId,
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
  expect(response.headers.get('location')).toContain('github_connection=success');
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
    selectedInstallationId: candidate.installationId,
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
});

test('reports the confirmation listing outcome at the page bound', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'consumed',
    attemptId,
    stage: 'confirm',
    verifierRef: 'ref',
    codeVerifier: 'verifier',
    selectedInstallationId: candidate.installationId,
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
    selectedInstallationId: candidate.installationId,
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

test('logs a storage failure safely and redirects as a connection failure', async () => {
  mockedConsumeState.mockResolvedValue({
    status: 'storage_error',
    reason: 'storage_unavailable',
  });
  const { GET } = await import('./route');
  const state = 'synthetic-sensitive-state';
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=${state}&code=synthetic-code`) as never
  );
  expect(response.headers.get('location')).toContain('github_connection_error=connection_failed');
  expect(mockedCaptureMessage).toHaveBeenCalledTimes(1);
  expect(mockedCaptureMessage).toHaveBeenCalledWith(
    'GitHub connection callback storage failure',
    expect.objectContaining({
      level: 'error',
      tags: {
        endpoint: 'github/connection/callback',
        stage: 'consume_state',
        reason: 'storage_unavailable',
      },
      extra: expect.objectContaining({ hasCode: true, hasState: true }),
    })
  );
  const telemetry = JSON.stringify(mockedCaptureMessage.mock.calls);
  for (const sensitive of [state, 'synthetic-code', 'oauth/user']) {
    expect(telemetry).not.toContain(sensitive);
  }
});

test('redirects invalid state as invalid_state without storage diagnostic', async () => {
  mockedConsumeState.mockResolvedValue({ status: 'invalid', reason: 'payload_invalid' });
  const { GET } = await import('./route');
  const response = await GET(
    new NextRequest(`https://example.test/callback?state=state&code=code`) as never
  );
  expect(response.headers.get('location')).toContain('github_connection_error=invalid_state');
  expect(mockedCaptureMessage).not.toHaveBeenCalled();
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
