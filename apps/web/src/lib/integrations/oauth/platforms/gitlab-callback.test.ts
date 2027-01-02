jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  resetCodeReviewConfigForOwner: jest.fn(),
}));
jest.mock('@/lib/integrations/gitlab-service', () => ({
  repairGitLabForgeGrantEnrollment: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/oauth-state', () => ({
  verifyGitLabOAuthState: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  exchangeGitLabOAuthCode: jest.fn(),
  fetchGitLabUser: jest.fn(),
  fetchGitLabProjects: jest.fn(),
  calculateTokenExpiry: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/oauth-credentials', () => ({
  getGitLabOAuthCredentials: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/oauth-integration-writer', () => ({
  storeGitLabOAuthIntegration: jest.fn(),
}));
jest.mock('@/lib/integrations/oauth/common', () => ({
  resolveOAuthCallbackActor: jest.fn(),
  oauthCallbackActorSsoContext: jest.fn(() => ({})),
  signedOrganizationScopeMismatchResponse: jest.fn(() => null),
  assertOAuthOrganizationSso: jest.fn(async () => undefined),
  oauthCallbackRedirectPath: jest.fn((_request: unknown, path: string) => path),
  organizationAccessDenialErrorCode: jest.fn(() => null),
  buildIntegrationOAuthRedirectPath: jest.fn(
    (
      platform: string,
      owner: { type: string; id: string } | null | undefined,
      query: string,
      returnTo?: string
    ) => {
      if (returnTo) {
        return returnTo.includes('?') ? `${returnTo}&${query}` : `${returnTo}?${query}`;
      }
      if (owner?.type === 'org') {
        return `/organizations/${owner.id}/integrations/${platform}?${query}`;
      }
      if (owner?.type === 'user') return `/integrations/${platform}?${query}`;
      return `/integrations?${query}`;
    }
  ),
}));
jest.mock('@/lib/integrations/oauth/callback-safety', () => ({
  oauthStateHash: jest.fn(() => 'state-hash'),
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import { DrizzleQueryError } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { captureException, captureMessage } from '@sentry/nextjs';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { verifyGitLabOAuthState } from '@/lib/integrations/platforms/gitlab/oauth-state';
import {
  calculateTokenExpiry,
  exchangeGitLabOAuthCode,
  fetchGitLabProjects,
  fetchGitLabUser,
} from '@/lib/integrations/platforms/gitlab/adapter';
import { getGitLabOAuthCredentials } from '@/lib/integrations/platforms/gitlab/oauth-credentials';
import { storeGitLabOAuthIntegration } from '@/lib/integrations/platforms/gitlab/oauth-integration-writer';
import {
  oauthCallbackActorSsoContext,
  oauthCallbackRedirectPath,
  organizationAccessDenialErrorCode,
  resolveOAuthCallbackActor,
  signedOrganizationScopeMismatchResponse,
} from '@/lib/integrations/oauth/common';
import { handleGitLabOAuthCallback } from './gitlab-callback';

const mockedCaptureException = jest.mocked(captureException);
const mockedCaptureMessage = jest.mocked(captureMessage);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedVerifyGitLabOAuthState = jest.mocked(verifyGitLabOAuthState);
const mockedGetGitLabOAuthCredentials = jest.mocked(getGitLabOAuthCredentials);
const mockedExchangeGitLabOAuthCode = jest.mocked(exchangeGitLabOAuthCode);
const mockedFetchGitLabUser = jest.mocked(fetchGitLabUser);
const mockedFetchGitLabProjects = jest.mocked(fetchGitLabProjects);
const mockedCalculateTokenExpiry = jest.mocked(calculateTokenExpiry);
const mockedStoreGitLabOAuthIntegration = jest.mocked(storeGitLabOAuthIntegration);
const mockedOAuthCallbackActorSsoContext = jest.mocked(oauthCallbackActorSsoContext);
const mockedOAuthCallbackRedirectPath = jest.mocked(oauthCallbackRedirectPath);
const mockedOrganizationAccessDenialErrorCode = jest.mocked(organizationAccessDenialErrorCode);
const mockedResolveOAuthCallbackActor = jest.mocked(resolveOAuthCallbackActor);
const mockedSignedOrganizationScopeMismatchResponse = jest.mocked(
  signedOrganizationScopeMismatchResponse
);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-000000000002';
const CANARY_WEBHOOK_SECRET = 'canary-webhook-secret-7f3a9c1d';
const CANARY_CLIENT_SECRET = 'canary-client-secret-2b8d4e6f';
const CANARY_ACCESS_TOKEN = 'canary-access-token-9c1e5a7b';
const CANARY_REFRESH_TOKEN = 'canary-refresh-token-4d2f8a6c';
const CANARIES = [
  CANARY_WEBHOOK_SECRET,
  CANARY_CLIENT_SECRET,
  CANARY_ACCESS_TOKEN,
  CANARY_REFRESH_TOKEN,
];

function makeRequest() {
  return new NextRequest(
    'https://example.test/api/integrations/gitlab/callback?code=oauth-code&state=signed-state'
  );
}

function errorStrings(value: unknown, seen = new Set<unknown>()): string[] {
  if (value === null || value === undefined || seen.has(value)) return [];
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object') return [String(value)];
  seen.add(value);
  const strings: string[] = [];
  for (const key of Object.getOwnPropertyNames(value)) {
    strings.push(...errorStrings((value as Record<string, unknown>)[key], seen));
  }
  return strings;
}

function makeDrizzleFailure(): DrizzleQueryError {
  const cause = Object.assign(new Error(`duplicate key for ${CANARY_CLIENT_SECRET}`), {
    code: '23505',
  });
  const failure = new DrizzleQueryError(
    'insert into "platform_integrations" ("metadata") values ($1)',
    [
      JSON.stringify({ webhook_secret: CANARY_WEBHOOK_SECRET }),
      CANARY_ACCESS_TOKEN,
      CANARY_REFRESH_TOKEN,
    ],
    cause
  );
  Object.assign(failure, {
    requestBody: {
      authorization: `Bearer ${CANARY_ACCESS_TOKEN}`,
      refreshToken: CANARY_REFRESH_TOKEN,
    },
  });
  return failure;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedResolveOAuthCallbackActor.mockResolvedValue({
    status: 'web_session',
    user: { id: USER_ID },
    auth: {},
  } as never);
  mockedOAuthCallbackActorSsoContext.mockReturnValue({} as never);
  mockedSignedOrganizationScopeMismatchResponse.mockReturnValue(null);
  mockedOAuthCallbackRedirectPath.mockImplementation((_request, path) => path);
  mockedOrganizationAccessDenialErrorCode.mockReturnValue(null);
  mockedVerifyGitLabOAuthState.mockResolvedValue({
    owner: { type: 'user', id: USER_ID },
    instanceUrl: 'https://gitlab.com',
    customCredentialsRef: 'credential-ref',
    userId: USER_ID,
  });
  mockedGetGitLabOAuthCredentials.mockResolvedValue({
    clientId: 'canary-client-id',
    clientSecret: CANARY_CLIENT_SECRET,
  });
  mockedExchangeGitLabOAuthCode.mockResolvedValue({
    access_token: CANARY_ACCESS_TOKEN,
    refresh_token: CANARY_REFRESH_TOKEN,
    token_type: 'bearer',
    created_at: 1,
    expires_in: 3600,
    scope: 'api read_user',
  });
  mockedFetchGitLabUser.mockResolvedValue({
    id: 42,
    username: 'canary-user',
    name: 'Canary User',
    email: 'canary-user@example.com',
    avatar_url: 'https://example.test/avatar.png',
    web_url: 'https://example.test/canary-user',
  });
  mockedFetchGitLabProjects.mockResolvedValue([]);
  mockedCalculateTokenExpiry.mockReturnValue('2030-01-01T00:00:00.000Z');
});

describe('handleGitLabOAuthCallback error sanitization', () => {
  test('keeps Drizzle bound parameters and OAuth secrets out of logs and telemetry', async () => {
    const failure = makeDrizzleFailure();
    mockedStoreGitLabOAuthIntegration.mockRejectedValue(failure);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await handleGitLabOAuthCallback(makeRequest());

      const url = new URL(response.headers.get('location') ?? '');
      expect(url.pathname).toBe('/integrations/gitlab');
      expect(url.searchParams.get('error')).toBe('connection_failed');

      const logged = JSON.stringify(consoleError.mock.calls);
      for (const canary of CANARIES) {
        expect(logged).not.toContain(canary);
      }
      expect(consoleError).toHaveBeenCalledWith('Error handling GitLab OAuth callback:', {
        errorName: 'Error',
        code: '23505',
      });

      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
      const [captured] = mockedCaptureException.mock.calls[0];
      expect(captured).toBeInstanceOf(Error);
      const capturedError = captured as Error & {
        cause?: { code?: string };
        query?: string;
        params?: unknown[];
      };
      expect(capturedError.cause?.code).toBe('23505');
      expect(capturedError.query).toBe(
        'insert into "platform_integrations" ("metadata") values ($1)'
      );
      expect(capturedError.params).toEqual(['[redacted]', '[redacted]', '[redacted]']);
      for (const text of errorStrings(captured)) {
        for (const canary of CANARIES) {
          expect(text).not.toContain(canary);
        }
      }
      expect(captured).not.toBe(failure);
      expect('requestBody' in capturedError).toBe(false);
    } finally {
      consoleError.mockRestore();
    }
  });

  test('skips telemetry and redirects with the denial code for organization access failures', async () => {
    mockedVerifyGitLabOAuthState.mockResolvedValue({
      owner: { type: 'org', id: ORG_ID },
      instanceUrl: 'https://gitlab.com',
      userId: USER_ID,
    });
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(new Error('organization denied'));
    mockedOrganizationAccessDenialErrorCode.mockReturnValue('organization_access_denied');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await handleGitLabOAuthCallback(makeRequest());

      const url = new URL(response.headers.get('location') ?? '');
      expect(url.pathname).toBe(`/organizations/${ORG_ID}/integrations/gitlab`);
      expect(url.searchParams.get('error')).toBe('organization_access_denied');
      expect(mockedCaptureException).not.toHaveBeenCalled();
      expect(mockedCaptureMessage).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith('Error handling GitLab OAuth callback:', {
        errorName: 'Error',
        code: null,
      });
    } finally {
      consoleError.mockRestore();
    }
  });
});
