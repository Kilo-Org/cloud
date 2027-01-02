import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as BotUserService from '@/lib/bot-users/bot-user-service';
import type * as GitLabService from '@/lib/integrations/gitlab-service';
import type * as GitLabAdapter from '@/lib/integrations/platforms/gitlab/adapter';
import type * as LiveRepositoryAccess from './live-repository-access';
import { buildGitLabPlatformRepositoryId } from '@/lib/integrations/platforms/gitlab/instance-url';

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  verifyGitHubInstallationRepository: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  fetchGitLabProjectAccessLevel: jest.fn(),
  GITLAB_ACCESS_LEVELS: jest.requireActual<typeof GitLabAdapter>(
    '@/lib/integrations/platforms/gitlab/adapter'
  ).GITLAB_ACCESS_LEVELS,
  GitLabAuthenticationError: jest.requireActual<typeof GitLabAdapter>(
    '@/lib/integrations/platforms/gitlab/adapter'
  ).GitLabAuthenticationError,
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getValidGitLabToken: jest.fn(),
}));

jest.mock('@/lib/bot-users/bot-user-service', () => ({
  getBotUserId: jest.fn(),
}));

const instanceUrl = 'https://gitlab.example.test/company';
const projectId = 987654321;
const providerRepositoryId = buildGitLabPlatformRepositoryId({ instanceUrl, projectId });

const candidate = {
  integrationId: '00000000-0000-4000-8000-000000000001',
  organizationId: '00000000-0000-4000-8000-000000000002',
  ownerUserId: null,
  instanceUrl,
  projectId,
  providerRepositoryId,
};

let GITLAB_ACCESS_LEVELS: typeof GitLabAdapter.GITLAB_ACCESS_LEVELS;
let GitLabAuthenticationError: typeof GitLabAdapter.GitLabAuthenticationError;
let GITLAB_LIVE_REPOSITORY_TIMEOUT_MS: typeof LiveRepositoryAccess.GITLAB_LIVE_REPOSITORY_TIMEOUT_MS;
let hasLiveGitLabProject: typeof LiveRepositoryAccess.hasLiveGitLabProject;
let tokenMock: jest.MockedFunction<typeof GitLabService.getValidGitLabToken>;
let accessMock: jest.MockedFunction<typeof GitLabAdapter.fetchGitLabProjectAccessLevel>;
let botUserMock: jest.MockedFunction<typeof BotUserService.getBotUserId>;

function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

beforeAll(async () => {
  ({ getValidGitLabToken: tokenMock } =
    (await import('@/lib/integrations/gitlab-service')) as unknown as {
      getValidGitLabToken: typeof tokenMock;
    });
  ({
    fetchGitLabProjectAccessLevel: accessMock,
    GITLAB_ACCESS_LEVELS,
    GitLabAuthenticationError,
  } = (await import('@/lib/integrations/platforms/gitlab/adapter')) as unknown as {
    fetchGitLabProjectAccessLevel: typeof accessMock;
    GITLAB_ACCESS_LEVELS: typeof GITLAB_ACCESS_LEVELS;
    GitLabAuthenticationError: typeof GitLabAuthenticationError;
  });
  ({ getBotUserId: botUserMock } =
    (await import('@/lib/bot-users/bot-user-service')) as unknown as {
      getBotUserId: typeof botUserMock;
    });
  ({ GITLAB_LIVE_REPOSITORY_TIMEOUT_MS, hasLiveGitLabProject } =
    await import('./live-repository-access'));
});

beforeEach(() => {
  jest.clearAllMocks();
  botUserMock.mockResolvedValue('bot-user');
  tokenMock.mockResolvedValue('provider-token');
  accessMock.mockResolvedValue(GITLAB_ACCESS_LEVELS.REPORTER);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('hasLiveGitLabProject', () => {
  it('rejects an already-aborted caller signal without starting lookups', async () => {
    const controller = new AbortController();
    const reason = new Error('admission deadline exceeded');
    controller.abort(reason);

    await expect(hasLiveGitLabProject(candidate, controller.signal)).rejects.toBe(reason);
    expect(botUserMock).not.toHaveBeenCalled();
    expect(tokenMock).not.toHaveBeenCalled();
    expect(accessMock).not.toHaveBeenCalled();
  });

  it('forwards one effective signal to both credential and access lookups', async () => {
    const controller = new AbortController();

    await expect(hasLiveGitLabProject(candidate, controller.signal)).resolves.toBe(true);

    const tokenSignal = tokenMock.mock.calls[0]?.[2];
    const accessSignal = accessMock.mock.calls[0]?.[3];
    expect(tokenSignal).toBeInstanceOf(AbortSignal);
    expect(tokenSignal).not.toBe(controller.signal);
    expect(accessSignal).toBe(tokenSignal);
    expect(accessSignal?.aborted).toBe(false);
  });

  it('propagates an in-flight caller abort during credential lookup', async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>(resolve => {
      started = resolve;
    });
    tokenMock.mockImplementation((_integration, _actor, signal) => {
      receivedSignal = signal;
      started?.();
      return waitForAbort(signal);
    });

    const pending = hasLiveGitLabProject(candidate, controller.signal);
    await startedPromise;
    controller.abort(new Error('caller cancelled'));

    await expect(pending).rejects.toBeDefined();
    expect(receivedSignal?.aborted).toBe(true);
    expect(accessMock).not.toHaveBeenCalled();
  });

  it('propagates an in-flight caller abort during project access lookup', async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>(resolve => {
      started = resolve;
    });
    accessMock.mockImplementation((_token, _project, _instance, signal) => {
      receivedSignal = signal;
      started?.();
      return waitForAbort(signal);
    });

    const pending = hasLiveGitLabProject(candidate, controller.signal);
    await startedPromise;
    controller.abort(new Error('caller cancelled'));

    await expect(pending).rejects.toBeDefined();
    expect(receivedSignal?.aborted).toBe(true);
  });

  it('bounds signal-less checks with the admission deadline', async () => {
    const timeoutController = new AbortController();
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal);
    let receivedSignal: AbortSignal | undefined;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>(resolve => {
      started = resolve;
    });
    accessMock.mockImplementation((_token, _project, _instance, signal) => {
      receivedSignal = signal;
      started?.();
      return waitForAbort(signal);
    });

    const pending = hasLiveGitLabProject(candidate);
    await startedPromise;
    timeoutController.abort(new Error('deadline exceeded'));

    await expect(pending).rejects.toBeDefined();
    expect(timeoutSpy).toHaveBeenCalledWith(GITLAB_LIVE_REPOSITORY_TIMEOUT_MS);
    expect(receivedSignal).toBe(timeoutController.signal);
  });

  it('maps refused credentials to false but propagates unexpected provider faults', async () => {
    accessMock.mockRejectedValueOnce(
      new GitLabAuthenticationError(String(projectId), 403, 'denied')
    );
    await expect(hasLiveGitLabProject(candidate)).resolves.toBe(false);

    const fault = new Error('credential broker unavailable');
    tokenMock.mockRejectedValueOnce(fault);
    await expect(hasLiveGitLabProject(candidate)).rejects.toBe(fault);
  });
});
