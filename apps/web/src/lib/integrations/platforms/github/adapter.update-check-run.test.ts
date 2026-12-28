/**
 * The GitHub adapter is globally mocked through the `@/` alias in Jest config.
 * Import the relative module path here so this test exercises the real adapter.
 */

process.env.GITHUB_APP_ID = 'test-app-id';
process.env.GITHUB_APP_PRIVATE_KEY = 'test-private-key';
process.env.GITHUB_LITE_APP_ID = 'test-lite-app-id';
process.env.GITHUB_LITE_APP_PRIVATE_KEY = 'test-lite-private-key';

const mockChecksUpdate = jest.fn();
const mockAppAuth = jest.fn();

jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  assertGitHubInstallationRuntimeAuthorized: jest.fn(async () => undefined),
}));

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation(() => ({
    checks: { update: mockChecksUpdate },
  })),
}));

jest.mock('@octokit/auth-app', () => ({
  createAppAuth: jest.fn(() => mockAppAuth),
}));

jest.mock('./egress', () => ({
  gitHubEgressFetchForInstallation: jest.fn(async () => null),
}));

import { updateCheckRun } from './adapter';
import {
  GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON,
  GITHUB_CHECK_RUN_UPDATE_REQUEST,
} from './check-run-update-error';

function httpError(status: number, message = ''): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

const CHECK_RUN_OPTIONS = { status: 'completed', conclusion: 'success' } as const;

describe('updateCheckRun', () => {
  beforeEach(() => {
    mockChecksUpdate.mockReset();
    mockAppAuth.mockReset();
    mockAppAuth.mockResolvedValue({ token: 'mock-token', expiresAt: '2099-01-01' });
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('retries a transient GitHub 5xx and then reports success', async () => {
    mockChecksUpdate.mockRejectedValueOnce(httpError(500)).mockResolvedValueOnce({ data: {} });

    const update = updateCheckRun('42', 'acme', 'widgets', 7, CHECK_RUN_OPTIONS);
    await jest.advanceTimersByTimeAsync(250);
    await expect(update).resolves.toBeUndefined();

    expect(mockChecksUpdate).toHaveBeenCalledTimes(2);
    expect(mockChecksUpdate.mock.calls[0][0]).toEqual(
      expect.objectContaining({ request: { signal: expect.any(AbortSignal) } })
    );
  });

  it('reports a missing check run with its request and status after one attempt', async () => {
    mockChecksUpdate.mockRejectedValue(httpError(404, 'Not Found'));

    await expect(updateCheckRun('42', 'acme', 'widgets', 7, CHECK_RUN_OPTIONS)).rejects.toEqual(
      expect.objectContaining({
        name: 'GitHubCheckRunUpdateError',
        httpStatus: 404,
        attempts: 1,
        message: expect.stringContaining(GITHUB_CHECK_RUN_UPDATE_REQUEST),
      })
    );

    expect(mockChecksUpdate).toHaveBeenCalledTimes(1);
  });

  it('does not wrap a token issuance failure as a check run failure', async () => {
    const tokenError = httpError(404, 'Not Found');
    mockAppAuth.mockRejectedValue(tokenError);

    await expect(updateCheckRun('42', 'acme', 'widgets', 7, CHECK_RUN_OPTIONS)).rejects.toBe(
      tokenError
    );
    expect(mockChecksUpdate).not.toHaveBeenCalled();
  });

  it('stops after the bounded retries and names the final request failure', async () => {
    mockChecksUpdate.mockRejectedValue(httpError(500));

    const update = updateCheckRun('42', 'acme', 'widgets', 7, CHECK_RUN_OPTIONS);
    const rejection = expect(update).rejects.toEqual(
      expect.objectContaining({
        name: 'GitHubCheckRunUpdateError',
        httpStatus: 500,
        attempts: 3,
        message: expect.stringContaining('answered HTTP 500 after 3 attempts'),
      })
    );
    await jest.advanceTimersByTimeAsync(1_000);
    await rejection;

    expect(mockChecksUpdate).toHaveBeenCalledTimes(3);
  });

  it('aborts an in-flight retry at the shared deadline and starts no third attempt', async () => {
    mockChecksUpdate.mockRejectedValueOnce(httpError(500));
    mockChecksUpdate.mockImplementationOnce(
      (params: { request: { signal: AbortSignal } }) =>
        new Promise((_resolve, reject) => {
          params.request.signal.addEventListener('abort', () => {
            const error = new Error('This operation was aborted');
            error.name = 'AbortError';
            reject(error);
          });
        })
    );

    const update = updateCheckRun('42', 'acme', 'widgets', 7, CHECK_RUN_OPTIONS);
    const rejection = expect(update).rejects.toEqual(
      expect.objectContaining({
        name: 'GitHubCheckRunUpdateError',
        httpStatus: undefined,
        reason: GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON,
        attempts: 2,
        message: expect.stringContaining('deadline_exceeded'),
      })
    );

    await jest.advanceTimersByTimeAsync(5_000);
    await rejection;

    expect(mockChecksUpdate).toHaveBeenCalledTimes(2);
  });
});
