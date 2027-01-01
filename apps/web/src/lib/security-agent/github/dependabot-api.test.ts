import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockPaginate = jest.fn() as jest.MockedFunction<(...args: unknown[]) => Promise<unknown[]>>;
const mockListAlertsForRepo = jest.fn() as jest.MockedFunction<
  (...args: unknown[]) => Promise<unknown>
>;
const mockUpdateAlert = jest.fn() as jest.MockedFunction<(...args: unknown[]) => Promise<unknown>>;
const mockRequest = jest.fn() as jest.MockedFunction<(...args: unknown[]) => Promise<unknown>>;
const mockGenerateGitHubInstallationToken = jest.fn(async () => ({
  token: 'token',
  expires_at: null as string | null,
}));
const mockGenerateGitHubRepositoryInstallationToken = jest.fn<
  (
    installationId: string,
    repositoryId: number
  ) => Promise<{ token: string; expires_at: string | null }>
>(async () => ({ token: 'repo-token', expires_at: null }));
const mockAssertGitHubInstallationRuntimeAuthorized = jest.fn<
  (installationId: string, appType: string) => Promise<void>
>(async () => {});
const mockWarnExceptInTest = jest.fn();
const mockErrorExceptInTest = jest.fn();
const mockSentryLog = jest.fn();
const mockSentryLogger = jest.fn(() => mockSentryLog);
const mockOctokit = jest.fn().mockImplementation(() => ({
  paginate: mockPaginate,
  request: mockRequest,
  rest: {
    dependabot: {
      listAlertsForRepo: mockListAlertsForRepo,
      updateAlert: mockUpdateAlert,
    },
  },
}));

jest.mock('@octokit/rest', () => ({
  Octokit: mockOctokit,
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  generateGitHubInstallationToken: mockGenerateGitHubInstallationToken,
  generateGitHubRepositoryInstallationToken: mockGenerateGitHubRepositoryInstallationToken,
  isGitHubRateLimitError: (
    jest.requireActual('@/tests/setup/__mocks__/lib/integrations/platforms/github/adapter') as {
      isGitHubRateLimitError: (error: unknown) => boolean;
    }
  ).isGitHubRateLimitError,
}));

jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  assertGitHubInstallationRuntimeAuthorized: mockAssertGitHubInstallationRuntimeAuthorized,
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: mockSentryLogger,
  warnExceptInTest: mockWarnExceptInTest,
  errorExceptInTest: mockErrorExceptInTest,
}));

describe('dependabot-api', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('classifies 401 as auth_invalid and preserves existing skip classifications', async () => {
    const { classifyFetchAlertsError } = await import('./dependabot-api');

    expect(classifyFetchAlertsError(401, 'Bad credentials')).toBe('auth_invalid');
    expect(classifyFetchAlertsError(404, 'Not Found')).toBe('repo_not_found');
    expect(classifyFetchAlertsError(451, 'Unavailable For Legal Reasons')).toBe('access_blocked');
    expect(classifyFetchAlertsError(403, 'Repository access blocked')).toBe('access_blocked');
    expect(classifyFetchAlertsError(403, 'Forbidden')).toBe('access_blocked');
    expect(classifyFetchAlertsError(403, 'Resource not accessible by integration')).toBe(
      'access_blocked'
    );
    expect(classifyFetchAlertsError(403, 'API rate limit exceeded')).toBeNull();
    expect(classifyFetchAlertsError(403, 'You have exceeded a secondary rate limit')).toBeNull();
    expect(classifyFetchAlertsError(422, 'Dependabot alerts are disabled')).toBe('alerts_disabled');
    expect(classifyFetchAlertsError(422, 'Unprocessable Entity')).toBeNull();
    expect(classifyFetchAlertsError(403, 'Dependabot alerts are not available')).toBe(
      'alerts_disabled'
    );

    const exhaustedQuota = (status: number, message: string) => ({
      status,
      message,
      response: { headers: { 'x-ratelimit-remaining': '0' } },
    });
    expect(classifyFetchAlertsError(403, 'Forbidden', exhaustedQuota(403, 'Forbidden'))).toBeNull();
    expect(
      classifyFetchAlertsError(401, 'Bad credentials', exhaustedQuota(401, 'Bad credentials'))
    ).toBe('auth_invalid');
    expect(classifyFetchAlertsError(404, 'Not Found', exhaustedQuota(404, 'Not Found'))).toBe(
      'repo_not_found'
    );
    expect(
      classifyFetchAlertsError(
        422,
        'Dependabot alerts are disabled',
        exhaustedQuota(422, 'Dependabot alerts are disabled')
      )
    ).toBe('alerts_disabled');
    expect(
      classifyFetchAlertsError(
        451,
        'Unavailable For Legal Reasons',
        exhaustedQuota(451, 'Unavailable For Legal Reasons')
      )
    ).toBe('access_blocked');
  });

  it('constructs the availability probe client with silenced logging', async () => {
    const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
    mockListAlertsForRepo.mockResolvedValueOnce({ data: [] });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await checkDependabotAlertsAvailability('octokit-log-installation', 'standard', [
        { id: 1, fullName: 'octokit-log/widgets' },
      ]);

      const options = mockOctokit.mock.calls.at(-1)?.[0] as {
        auth?: string;
        log?: Record<string, (...args: unknown[]) => void>;
      };
      expect(options.auth).toBe('token');
      expect(options.log).toEqual({
        debug: expect.any(Function),
        info: expect.any(Function),
        warn: expect.any(Function),
        error: expect.any(Function),
      });
      options.log?.error('expected permission denial');
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('returns access_blocked for forbidden responses and throws rate limits', async () => {
    const { fetchAllDependabotAlerts, fetchOpenDependabotAlerts } =
      await import('./dependabot-api');
    const forbidden = Object.assign(new Error('Forbidden'), { status: 403 });
    mockPaginate.mockRejectedValueOnce(forbidden);
    await expect(fetchAllDependabotAlerts('forbidden', 'acme', 'widgets')).resolves.toEqual({
      status: 'access_blocked',
    });
    mockPaginate.mockRejectedValueOnce(forbidden);
    await expect(fetchOpenDependabotAlerts('forbidden', 'acme', 'widgets')).resolves.toEqual({
      status: 'access_blocked',
    });

    const rateLimited = Object.assign(new Error('Forbidden'), {
      status: 403,
      response: { headers: { 'x-ratelimit-remaining': '0' } },
    });
    mockPaginate.mockRejectedValueOnce(rateLimited);
    await expect(fetchAllDependabotAlerts('rate-limited', 'acme', 'widgets')).rejects.toBe(
      rateLimited
    );
    mockPaginate.mockRejectedValueOnce(rateLimited);
    await expect(fetchOpenDependabotAlerts('rate-limited', 'acme', 'widgets')).rejects.toBe(
      rateLimited
    );

    const exhaustedDisabled = Object.assign(new Error('Dependabot alerts are disabled'), {
      status: 422,
      response: { headers: { 'x-ratelimit-remaining': '0' } },
    });
    mockPaginate.mockRejectedValueOnce(exhaustedDisabled);
    await expect(fetchAllDependabotAlerts('disabled', 'acme', 'widgets')).resolves.toEqual({
      status: 'alerts_disabled',
    });
    mockPaginate.mockRejectedValueOnce(exhaustedDisabled);
    await expect(fetchOpenDependabotAlerts('disabled', 'acme', 'widgets')).resolves.toEqual({
      status: 'alerts_disabled',
    });

    const exhaustedBlocked = Object.assign(new Error('Unavailable For Legal Reasons'), {
      status: 451,
      response: { headers: { 'x-ratelimit-remaining': '0' } },
    });
    mockPaginate.mockRejectedValueOnce(exhaustedBlocked);
    await expect(fetchAllDependabotAlerts('blocked', 'acme', 'widgets')).resolves.toEqual({
      status: 'access_blocked',
    });
    mockPaginate.mockRejectedValueOnce(exhaustedBlocked);
    await expect(fetchOpenDependabotAlerts('blocked', 'acme', 'widgets')).resolves.toEqual({
      status: 'access_blocked',
    });
  });

  it('returns auth_invalid for 401 without throwing or Sentry logging', async () => {
    const { fetchAllDependabotAlerts } = await import('./dependabot-api');
    mockPaginate.mockRejectedValueOnce({ status: 401, message: 'Bad credentials' });

    await expect(fetchAllDependabotAlerts('inst-1', 'acme', 'widgets')).resolves.toEqual({
      status: 'auth_invalid',
    });

    expect(mockWarnExceptInTest).toHaveBeenCalledWith(
      'GitHub App installation auth invalid for acme/widgets, skipping',
      expect.objectContaining({ status: 401, message: 'Bad credentials' })
    );
    expect(mockErrorExceptInTest).not.toHaveBeenCalled();
    expect(mockSentryLog).toHaveBeenCalledWith('Fetching alerts for acme/widgets', {
      installationId: 'inst-1',
    });
    expect(mockSentryLog).toHaveBeenCalledTimes(1);
  });

  it('reports enabled only when the Dependabot alerts endpoint succeeds', async () => {
    const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
    mockListAlertsForRepo.mockResolvedValueOnce({ data: [] });
    mockListAlertsForRepo.mockRejectedValueOnce({
      status: 422,
      message: 'Dependabot alerts are disabled for this repository',
    });
    mockListAlertsForRepo.mockRejectedValueOnce({ status: 403, message: 'Forbidden' });

    await expect(
      checkDependabotAlertsAvailability('inst-1', 'standard', [
        { id: 1, fullName: 'acme/enabled' },
        { id: 2, fullName: 'acme/disabled' },
        { id: 3, fullName: 'acme/unknown' },
      ])
    ).resolves.toEqual([
      { id: 1, status: 'enabled' },
      { id: 2, status: 'disabled' },
      { id: 3, status: 'unknown' },
    ]);

    expect(mockListAlertsForRepo).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'enabled',
      state: 'open',
      per_page: 1,
    });
  });

  it('reuses a recent repository result without another GitHub request', async () => {
    const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
    mockListAlertsForRepo.mockResolvedValue({ data: [] });
    const repositories = [{ id: 1, fullName: 'cache-test/widgets' }];

    await expect(
      checkDependabotAlertsAvailability('cache-installation', 'standard', repositories)
    ).resolves.toEqual([{ id: 1, status: 'enabled' }]);
    await expect(
      checkDependabotAlertsAvailability('cache-installation', 'standard', repositories)
    ).resolves.toEqual([{ id: 1, status: 'enabled' }]);

    expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(1);
    expect(mockListAlertsForRepo).toHaveBeenCalledTimes(1);
  });

  it('keeps every repository unknown when GitHub authentication fails', async () => {
    const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
    mockGenerateGitHubInstallationToken.mockRejectedValueOnce(new Error('auth unavailable'));

    await expect(
      checkDependabotAlertsAvailability('auth-failure-installation', 'standard', [
        { id: 1, fullName: 'auth-failure/widgets' },
      ])
    ).resolves.toEqual([{ id: 1, status: 'unknown' }]);

    expect(mockListAlertsForRepo).not.toHaveBeenCalled();
  });

  it('isolates malformed repository names instead of failing the whole check', async () => {
    const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
    mockListAlertsForRepo.mockResolvedValueOnce({ data: [] });

    await expect(
      checkDependabotAlertsAvailability('malformed-installation', 'standard', [
        { id: 1, fullName: undefined as never },
        { id: 2, fullName: 'acme/valid' },
      ])
    ).resolves.toEqual([
      { id: 1, status: 'unknown' },
      { id: 2, status: 'enabled' },
    ]);
  });

  describe('probing budget', () => {
    const repositoriesNamed = (owner: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: index + 1,
        fullName: `${owner}/repo-${index + 1}`,
      }));

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('returns fast probe results without waiting for the budget', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockResolvedValue({ data: [] });
      const repositories = repositoriesNamed('fast-budget', 30);

      await expect(
        checkDependabotAlertsAvailability('fast-budget-installation', 'standard', repositories)
      ).resolves.toEqual(
        repositories.map(repository => ({ id: repository.id, status: 'enabled' }))
      );

      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(30);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('returns unknown for repositories not checked within the budget', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve({ data: [] }), 1_500))
      );
      const repositories = repositoriesNamed('slow-budget', 30);

      const firstCheck = checkDependabotAlertsAvailability(
        'slow-budget-installation',
        'standard',
        repositories
      );
      await jest.advanceTimersByTimeAsync(5_000);

      // Five concurrent probes of 1.5 s each finish three batches before the 5 s budget.
      await expect(firstCheck).resolves.toEqual(
        repositories.map(repository => ({
          id: repository.id,
          status: repository.id <= 15 ? 'enabled' : 'unknown',
        }))
      );

      // The fourth batch was in flight at the deadline; queued probes never start.
      await jest.advanceTimersByTimeAsync(10_000);
      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(20);

      // In-flight probes still populated the cache, so the next call checks only the rest.
      const secondCheck = checkDependabotAlertsAvailability(
        'slow-budget-installation',
        'standard',
        repositories
      );
      await jest.advanceTimersByTimeAsync(3_000);

      await expect(secondCheck).resolves.toEqual(
        repositories.map(repository => ({ id: repository.id, status: 'enabled' }))
      );
      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(30);
    });
  });

  it('keeps availability cache operations free of full-cache sweeps', async () => {
    const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
    mockListAlertsForRepo.mockResolvedValue({ data: [] });
    const cachedRepository = [{ id: 1, fullName: 'o1-sweep/cached' }];

    await checkDependabotAlertsAvailability('sweep-installation', 'standard', cachedRepository);

    const iteratorSpy = jest.spyOn(Map.prototype, Symbol.iterator);
    try {
      await checkDependabotAlertsAvailability('sweep-installation', 'standard', cachedRepository);
      expect(iteratorSpy).not.toHaveBeenCalled();

      iteratorSpy.mockClear();
      await checkDependabotAlertsAvailability('sweep-installation', 'standard', [
        { id: 2, fullName: 'o1-sweep/probed' },
      ]);
      expect(iteratorSpy).not.toHaveBeenCalled();
    } finally {
      iteratorSpy.mockRestore();
    }
  });

  describe('unknown outcome cache', () => {
    const probedRepositoryName = (args: unknown[]): string | undefined => {
      const request = args[0];
      if (!request || typeof request !== 'object' || !('repo' in request)) return undefined;
      return typeof request.repo === 'string' ? request.repo : undefined;
    };

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('does not probe again inside the retry TTL', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockRejectedValue({ status: 503, message: 'Service Unavailable' });
      const repositories = [{ id: 1, fullName: 'unknown-cache/widgets' }];

      await expect(
        checkDependabotAlertsAvailability('unknown-cache-installation', 'standard', repositories)
      ).resolves.toEqual([{ id: 1, status: 'unknown' }]);
      await expect(
        checkDependabotAlertsAvailability('unknown-cache-installation', 'standard', repositories)
      ).resolves.toEqual([{ id: 1, status: 'unknown' }]);

      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(1);
    });

    it('probes again after the retry TTL', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockRejectedValue({ status: 503, message: 'Service Unavailable' });
      const repositories = [{ id: 1, fullName: 'unknown-retry/widgets' }];

      await checkDependabotAlertsAvailability(
        'unknown-retry-installation',
        'standard',
        repositories
      );
      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(180_000);
      await expect(
        checkDependabotAlertsAvailability('unknown-retry-installation', 'standard', repositories)
      ).resolves.toEqual([{ id: 1, status: 'unknown' }]);

      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(2);
    });

    it('reports a cached non-definitive outcome as unknown, never disabled', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockRejectedValue({ status: 503, message: 'Service Unavailable' });
      const repositories = [{ id: 1, fullName: 'unknown-not-disabled/widgets' }];

      const first = await checkDependabotAlertsAvailability(
        'unknown-not-disabled-installation',
        'standard',
        repositories
      );
      const second = await checkDependabotAlertsAvailability(
        'unknown-not-disabled-installation',
        'standard',
        repositories
      );

      expect(first).toEqual([{ id: 1, status: 'unknown' }]);
      expect(second).toEqual([{ id: 1, status: 'unknown' }]);
      expect([...first, ...second].map(result => result.status)).not.toContain('disabled');
    });

    it('keeps a definitive outcome cached while a non-definitive one expires', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockImplementation((...args: unknown[]) => {
        return probedRepositoryName(args) === 'enabled'
          ? Promise.resolve({ data: [] })
          : Promise.reject({ status: 503, message: 'Service Unavailable' });
      });
      const repositories = [
        { id: 1, fullName: 'ttl-separation/enabled' },
        { id: 2, fullName: 'ttl-separation/unknown' },
      ];
      const probedRepositoryCounts = () => {
        const probed = mockListAlertsForRepo.mock.calls.map(probedRepositoryName);
        return {
          enabled: probed.filter(repo => repo === 'enabled').length,
          unknown: probed.filter(repo => repo === 'unknown').length,
        };
      };

      await expect(
        checkDependabotAlertsAvailability('ttl-separation-installation', 'standard', repositories)
      ).resolves.toEqual([
        { id: 1, status: 'enabled' },
        { id: 2, status: 'unknown' },
      ]);
      expect(probedRepositoryCounts()).toEqual({ enabled: 1, unknown: 1 });

      await jest.advanceTimersByTimeAsync(180_000);
      await expect(
        checkDependabotAlertsAvailability('ttl-separation-installation', 'standard', repositories)
      ).resolves.toEqual([
        { id: 1, status: 'enabled' },
        { id: 2, status: 'unknown' },
      ]);

      expect(probedRepositoryCounts()).toEqual({ enabled: 1, unknown: 2 });
    });

    it('caches non-rate-limit forbidden responses for the availability cache TTL', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockRejectedValue({ status: 403, message: 'Forbidden' });
      const repositories = [{ id: 1, fullName: 'forbidden-cache/widgets' }];

      await expect(
        checkDependabotAlertsAvailability('forbidden-cache-installation', 'standard', repositories)
      ).resolves.toEqual([{ id: 1, status: 'unknown' }]);

      await jest.advanceTimersByTimeAsync(29 * 60_000);
      await expect(
        checkDependabotAlertsAvailability('forbidden-cache-installation', 'standard', repositories)
      ).resolves.toEqual([{ id: 1, status: 'unknown' }]);
      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(2 * 60_000);
      await expect(
        checkDependabotAlertsAvailability('forbidden-cache-installation', 'standard', repositories)
      ).resolves.toEqual([{ id: 1, status: 'unknown' }]);
      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(2);
    });

    it('keeps header-signaled rate-limit 403 responses on the retry TTL', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockRejectedValue({
        status: 403,
        message: 'Forbidden',
        response: { headers: { 'x-ratelimit-remaining': '0' } },
      });
      const repositories = [{ id: 1, fullName: 'rate-limit-cache/widgets' }];

      await expect(
        checkDependabotAlertsAvailability('rate-limit-cache-installation', 'standard', repositories)
      ).resolves.toEqual([{ id: 1, status: 'unknown' }]);

      await jest.advanceTimersByTimeAsync(180_000);
      await expect(
        checkDependabotAlertsAvailability('rate-limit-cache-installation', 'standard', repositories)
      ).resolves.toEqual([{ id: 1, status: 'unknown' }]);
      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(2);
    });

    it('keeps definite skip statuses on the full TTL when quota is exhausted', async () => {
      const { checkDependabotAlertsAvailability } = await import('./dependabot-api');
      mockListAlertsForRepo.mockImplementation((...args: unknown[]) => {
        const repo = probedRepositoryName(args);
        if (repo === 'disabled') {
          return Promise.reject({
            status: 422,
            message: 'Dependabot alerts are disabled',
            response: { headers: { 'x-ratelimit-remaining': '0' } },
          });
        }
        return Promise.reject({
          status: 451,
          message: 'Unavailable For Legal Reasons',
          response: { headers: { 'x-ratelimit-remaining': '0' } },
        });
      });
      const repositories = [
        { id: 1, fullName: 'quota-skip/disabled' },
        { id: 2, fullName: 'quota-skip/blocked' },
      ];

      await expect(
        checkDependabotAlertsAvailability('quota-skip-installation', 'standard', repositories)
      ).resolves.toEqual([
        { id: 1, status: 'disabled' },
        { id: 2, status: 'unknown' },
      ]);
      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(180_000);
      await expect(
        checkDependabotAlertsAvailability('quota-skip-installation', 'standard', repositories)
      ).resolves.toEqual([
        { id: 1, status: 'disabled' },
        { id: 2, status: 'unknown' },
      ]);
      expect(mockListAlertsForRepo).toHaveBeenCalledTimes(2);
    });
  });

  describe('dismissal token cache', () => {
    beforeEach(async () => {
      const { invalidateDependabotDismissTokenCache } = await import('./dependabot-api');
      invalidateDependabotDismissTokenCache();
      mockUpdateAlert.mockResolvedValue({});
      mockRequest.mockResolvedValue({});
    });

    it('truncates long dismissal comments for both alert endpoints', async () => {
      const { dismissDependabotAlert, dismissDependabotAlertByRepositoryId } =
        await import('./dependabot-api');
      const longComment = 'y'.repeat(281);
      const expected = `${'y'.repeat(279)}…`;

      await dismissDependabotAlert(
        'truncate-installation',
        'acme',
        'widgets',
        1,
        'not_used',
        longComment
      );
      expect(mockUpdateAlert).toHaveBeenLastCalledWith(
        expect.objectContaining({ dismissed_comment: expected })
      );

      await dismissDependabotAlertByRepositoryId(
        'truncate-installation',
        404,
        2,
        'not_used',
        longComment
      );
      expect(mockRequest).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ dismissed_comment: expected })
      );
    });

    it('preserves empty dismissal comments for both alert endpoints', async () => {
      const { dismissDependabotAlert, dismissDependabotAlertByRepositoryId } =
        await import('./dependabot-api');

      await dismissDependabotAlert('empty-installation', 'acme', 'widgets', 1, 'not_used', '');
      expect(mockUpdateAlert).toHaveBeenLastCalledWith(
        expect.objectContaining({ dismissed_comment: '' })
      );

      await dismissDependabotAlertByRepositoryId('empty-installation', 405, 2, 'not_used', '');
      expect(mockRequest).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ dismissed_comment: '' })
      );
    });

    it('reuses one installation token across repeated dismissals', async () => {
      const { dismissDependabotAlert } = await import('./dependabot-api');

      await dismissDependabotAlert('reuse-installation', 'acme', 'widgets', 1, 'not_used');
      await dismissDependabotAlert('reuse-installation', 'acme', 'widgets', 2, 'not_used');

      expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(1);
      expect(mockUpdateAlert).toHaveBeenCalledTimes(2);
      expect(mockUpdateAlert).toHaveBeenLastCalledWith({
        owner: 'acme',
        repo: 'widgets',
        alert_number: 2,
        state: 'dismissed',
        dismissed_reason: 'not_used',
        dismissed_comment: undefined,
      });
    });

    it('deduplicates concurrent repository-scoped token minting', async () => {
      const { dismissDependabotAlertByRepositoryId } = await import('./dependabot-api');
      let resolveToken!: (value: { token: string; expires_at: string | null }) => void;
      mockGenerateGitHubRepositoryInstallationToken.mockImplementationOnce(
        () =>
          new Promise<{ token: string; expires_at: string | null }>(resolve => {
            resolveToken = resolve;
          })
      );

      const first = dismissDependabotAlertByRepositoryId(
        'concurrent-installation',
        101,
        1,
        'not_used'
      );
      const second = dismissDependabotAlertByRepositoryId(
        'concurrent-installation',
        101,
        2,
        'not_used'
      );
      await Promise.resolve();
      resolveToken({ token: 'repo-token', expires_at: null });
      await Promise.all([first, second]);

      expect(mockGenerateGitHubRepositoryInstallationToken).toHaveBeenCalledTimes(1);
      expect(mockGenerateGitHubRepositoryInstallationToken).toHaveBeenCalledWith(
        'concurrent-installation',
        101
      );
      expect(mockGenerateGitHubInstallationToken).not.toHaveBeenCalled();
      expect(mockRequest).toHaveBeenCalledTimes(2);
    });

    it('keeps installation-scoped and repository-scoped tokens separate', async () => {
      const { dismissDependabotAlert, dismissDependabotAlertByRepositoryId } =
        await import('./dependabot-api');

      await dismissDependabotAlert('separate-installation', 'acme', 'widgets', 1, 'not_used');
      await dismissDependabotAlertByRepositoryId('separate-installation', 201, 1, 'not_used');
      await dismissDependabotAlertByRepositoryId('separate-installation', 201, 2, 'not_used');
      await dismissDependabotAlertByRepositoryId('separate-installation', 202, 1, 'not_used');
      await dismissDependabotAlert('separate-installation', 'acme', 'widgets', 2, 'not_used');

      expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(1);
      expect(mockGenerateGitHubRepositoryInstallationToken).toHaveBeenCalledTimes(2);
      expect(mockGenerateGitHubRepositoryInstallationToken).toHaveBeenNthCalledWith(
        1,
        'separate-installation',
        201
      );
      expect(mockGenerateGitHubRepositoryInstallationToken).toHaveBeenNthCalledWith(
        2,
        'separate-installation',
        202
      );
    });

    it('invalidates a cached token and retries once on 401', async () => {
      const { dismissDependabotAlert } = await import('./dependabot-api');

      await dismissDependabotAlert('unauthorized-installation', 'acme', 'widgets', 1, 'not_used');
      expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(1);

      mockUpdateAlert.mockRejectedValueOnce({ status: 401, message: 'Bad credentials' });
      await dismissDependabotAlert('unauthorized-installation', 'acme', 'widgets', 2, 'not_used');

      expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(2);
      expect(mockUpdateAlert).toHaveBeenCalledTimes(3);
    });

    it('invalidates cached tokens explicitly', async () => {
      const { dismissDependabotAlert, invalidateDependabotDismissTokenCache } =
        await import('./dependabot-api');

      await dismissDependabotAlert('manual-installation', 'acme', 'widgets', 1, 'not_used');
      invalidateDependabotDismissTokenCache('manual-installation');
      await dismissDependabotAlert('manual-installation', 'acme', 'widgets', 2, 'not_used');

      expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(2);
    });

    it('re-checks runtime authorization before reusing a cached token', async () => {
      const { dismissDependabotAlert } = await import('./dependabot-api');

      await dismissDependabotAlert('revoked-installation', 'acme', 'widgets', 1, 'not_used');
      mockAssertGitHubInstallationRuntimeAuthorized.mockRejectedValueOnce(
        new Error('installation disconnected')
      );

      await expect(
        dismissDependabotAlert('revoked-installation', 'acme', 'widgets', 2, 'not_used')
      ).rejects.toThrow('installation disconnected');

      expect(mockAssertGitHubInstallationRuntimeAuthorized).toHaveBeenCalledWith(
        'revoked-installation',
        'standard'
      );
      expect(mockUpdateAlert).toHaveBeenCalledTimes(1);
    });

    it('clears repository-scoped cached tokens when invalidating an installation', async () => {
      const { dismissDependabotAlertByRepositoryId, invalidateDependabotDismissTokenCache } =
        await import('./dependabot-api');

      await dismissDependabotAlertByRepositoryId('repo-installation', 301, 1, 'not_used');
      invalidateDependabotDismissTokenCache('repo-installation');
      await dismissDependabotAlertByRepositoryId('repo-installation', 301, 2, 'not_used');

      expect(mockGenerateGitHubRepositoryInstallationToken).toHaveBeenCalledTimes(2);
    });

    it('does not cache an in-flight token minted before invalidation', async () => {
      const { dismissDependabotAlert, invalidateDependabotDismissTokenCache } =
        await import('./dependabot-api');
      let resolveToken!: (value: { token: string; expires_at: string | null }) => void;
      mockGenerateGitHubInstallationToken.mockImplementationOnce(
        () =>
          new Promise<{ token: string; expires_at: string | null }>(resolve => {
            resolveToken = resolve;
          })
      );

      const first = dismissDependabotAlert(
        'in-flight-invalidation-installation',
        'acme',
        'widgets',
        1,
        'not_used'
      );
      await Promise.resolve();
      invalidateDependabotDismissTokenCache('in-flight-invalidation-installation');
      resolveToken({ token: 'stale-token', expires_at: null });
      await first;

      await dismissDependabotAlert(
        'in-flight-invalidation-installation',
        'acme',
        'widgets',
        2,
        'not_used'
      );
      expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(2);
    });

    it('coalesces concurrent 401 retries into one fresh token mint', async () => {
      const { dismissDependabotAlert } = await import('./dependabot-api');

      await dismissDependabotAlert('concurrent-401-installation', 'acme', 'widgets', 1, 'not_used');
      mockUpdateAlert
        .mockRejectedValueOnce({ status: 401, message: 'Bad credentials' })
        .mockRejectedValueOnce({ status: 401, message: 'Bad credentials' });

      await Promise.all([
        dismissDependabotAlert('concurrent-401-installation', 'acme', 'widgets', 2, 'not_used'),
        dismissDependabotAlert('concurrent-401-installation', 'acme', 'widgets', 3, 'not_used'),
      ]);

      expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(2);
      expect(mockUpdateAlert).toHaveBeenCalledTimes(5);
    });

    it('expires cached tokens after the cache TTL and token expiry buffer', async () => {
      const { dismissDependabotAlert } = await import('./dependabot-api');
      jest.useFakeTimers();
      try {
        await dismissDependabotAlert('ttl-installation', 'acme', 'widgets', 1, 'not_used');
        await dismissDependabotAlert('ttl-installation', 'acme', 'widgets', 2, 'not_used');
        expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(5 * 60_000 + 1);
        await dismissDependabotAlert('ttl-installation', 'acme', 'widgets', 3, 'not_used');
        expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(2);

        mockGenerateGitHubInstallationToken.mockResolvedValueOnce({
          token: 'expiring-token',
          expires_at: new Date(Date.now() + 90_000).toISOString(),
        });
        await dismissDependabotAlert('buffer-installation', 'acme', 'widgets', 1, 'not_used');
        await dismissDependabotAlert('buffer-installation', 'acme', 'widgets', 2, 'not_used');
        expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(3);

        await jest.advanceTimersByTimeAsync(31_000);
        await dismissDependabotAlert('buffer-installation', 'acme', 'widgets', 3, 'not_used');
        expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledTimes(4);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
