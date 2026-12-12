// The real adapter and validation run here; only the integration row, the
// credential and the network transport are replaced. This is the path the
// production failure took: an HTTP answer from the adapter becomes the failure
// the helper classifies.
jest.mock('dns/promises', () => ({
  lookup: jest.fn(),
}));
jest.mock('https', () => ({
  request: jest.fn(),
}));

import { EventEmitter } from 'events';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type * as GitLabIntegrationHelpersModule from './gitlab-integration-helpers';
import { INTEGRATION_STATUS } from '@/lib/integrations/core/constants';

type ValidateGitLabRepoAccessForOrganization =
  typeof GitLabIntegrationHelpersModule.validateGitLabRepoAccessForOrganization;
let validateGitLabRepoAccessForOrganization: ValidateGitLabRepoAccessForOrganization;

const mockGetIntegrationForOrganization =
  jest.fn<(organizationId: string, platform: string) => Promise<PlatformIntegration | null>>();
const mockGetValidGitLabToken =
  jest.fn<
    (
      integration: PlatformIntegration,
      actor: { userId: string; organizationId?: string }
    ) => Promise<string>
  >();
const mockUpdateRepositoriesForIntegration =
  jest.fn<(integrationId: string, repositories: unknown[]) => Promise<void>>();
const mockLogExceptInTest = jest.fn<(message: string) => void>();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: mockLogExceptInTest,
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getGitLabIntegration: jest.fn(),
  getValidGitLabToken: mockGetValidGitLabToken,
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOrganization: mockGetIntegrationForOrganization,
  getIntegrationForOwner: jest.fn(),
  updateRepositoriesForIntegration: mockUpdateRepositoriesForIntegration,
}));

const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;
type MockLookup = (
  hostname: string,
  options: { all: boolean; verbatim: boolean }
) => Promise<Array<{ address: string; family: number }>>;

const mockLookup = jest.requireMock<{ lookup: jest.Mock<MockLookup> }>('dns/promises').lookup;
const mockHttpsRequest = jest.requireMock<{
  request: jest.Mock<(...args: unknown[]) => unknown>;
}>('https').request;

const buildIntegration = (overrides: Partial<PlatformIntegration> = {}): PlatformIntegration =>
  ({
    id: '11111111-1111-4111-8111-111111111111',
    platform: 'gitlab',
    integration_status: INTEGRATION_STATUS.ACTIVE,
    suspended_at: null,
    auth_invalid_at: null,
    auth_invalid_reason: null,
    github_disconnected_at: null,
    metadata: {},
    repositories: [],
    repositories_synced_at: null,
    ...overrides,
  }) as PlatformIntegration;

function mockSelfHostedError(error: Error): void {
  mockHttpsRequest.mockImplementationOnce(() => {
    const request = new EventEmitter() as EventEmitter & {
      write: jest.Mock;
      end: jest.Mock;
      destroy: jest.Mock;
      setTimeout: jest.Mock;
    };
    request.write = jest.fn();
    request.destroy = jest.fn();
    request.setTimeout = jest.fn();
    request.end = jest.fn(() => request.emit('error', error));
    return request as never;
  });
}

function errorChainMessages(error: unknown): string[] {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    messages.push(current.message);
    current = current.cause;
  }
  return messages;
}

function loggedFailureLines(): unknown[] {
  return jest.mocked(mockLogExceptInTest).mock.calls.flatMap(([message]) => {
    if (typeof message !== 'string') return [];
    try {
      const parsed: unknown = JSON.parse(message);
      return typeof parsed === 'object' &&
        parsed !== null &&
        'event' in parsed &&
        parsed.event === 'gitlab.repositories_fetch_failed'
        ? [parsed]
        : [];
    } catch {
      return [];
    }
  });
}

describe('organization GitLab project validation', () => {
  beforeAll(async () => {
    ({ validateGitLabRepoAccessForOrganization } = await import('./gitlab-integration-helpers'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
    mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
  });

  it('classifies a real adapter HTTP 429 through validation as retryable', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 429 }));

    const error = await validateGitLabRepoAccessForOrganization(
      'organization-1',
      'actor-1',
      'group/project'
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: 'GitLabRepositoriesFetchError',
      failure: { kind: 'gitlab_status', gitlabStatus: 429 },
    });
    expect(errorChainMessages(error)).toContain('GitLab project listing failed with status 429');
    expect(loggedFailureLines()).toEqual([
      {
        event: 'gitlab.repositories_fetch_failed',
        kind: 'gitlab_status',
        gitlabStatus: 429,
        retryable: true,
      },
    ]);
  });

  it('names an invalid project listing without logging its body', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ marker: 'private-project-name' }), { status: 200 })
    );

    const error = await validateGitLabRepoAccessForOrganization(
      'organization-1',
      'actor-1',
      'group/project'
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      failure: { kind: 'other', errorName: 'GitLabProjectsResponseError', reason: 'invalid_response' },
    });
    expect(loggedFailureLines()).toEqual([
      {
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'GitLabProjectsResponseError',
        reason: 'invalid_response',
        retryable: false,
      },
    ]);
    expect(JSON.stringify(loggedFailureLines())).not.toContain('private-project-name');
  });

  it('keeps a self-managed certificate error out of the linked exception', async () => {
    mockGetIntegrationForOrganization.mockResolvedValue(
      buildIntegration({ metadata: { gitlab_instance_url: 'https://gitlab.example.test' } })
    );
    const certificateError = Object.assign(new Error('unable to verify the first certificate'), {
      hostname: 'gitlab.example.test',
      cert: { subject: { CN: 'private-ca.example.test' } },
    });
    mockSelfHostedError(certificateError);

    const error = await validateGitLabRepoAccessForOrganization(
      'organization-1',
      'actor-1',
      'group/project'
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      failure: { kind: 'other', errorName: 'Error' },
    });
    const chain = errorChainMessages(error).join(' | ');
    expect(chain).toContain('GitLab repository read failed with Error');
    expect(chain).not.toContain('private-ca.example.test');
    expect(chain).not.toContain('gitlab.example.test');
    expect(JSON.stringify(loggedFailureLines())).not.toContain('private-ca.example.test');
  });
});
