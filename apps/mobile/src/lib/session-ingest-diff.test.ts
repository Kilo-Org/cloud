import { CONTROL_PLANE_DEADLINE_MS, RequestDeadlineError } from '@kilocode/event-service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setSignOutActive } from './auth/sign-out-state';
import { MobileUtsError } from './auth/uts-error';
import { fetchPersonalSessionDiff, SessionDiffRetryableError } from './session-ingest-diff';
import { SessionDiffReauthorizationRequiredError } from './session-ingest-diff-errors';

const deps = vi.hoisted(() => ({ fetch: vi.fn(), credential: vi.fn() }));
vi.mock('expo/fetch', () => ({ fetch: deps.fetch }));
vi.mock('./auth/uts-session-ingest', () => ({
  mobileSessionIngestDiffCredential: deps.credential,
}));

const ORIGIN = 'http://localhost:8821';
const SESSION_ID = 'ses_0123456789abcdefghijklmnop';
const FILE = { file: 'src/a.ts', additions: 2, deletions: 1, status: 'modified', patch: '@@' };

function answer(status: number, body: unknown) {
  return Response.json(body, { status });
}

afterEach(() => {
  deps.fetch.mockReset();
  deps.credential.mockReset();
  vi.useRealTimers();
  setSignOutActive(false);
});

describe('the personal session diff read', () => {
  it('reads the diff route of the pinned origin with the app credential', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(
      answer(200, {
        success: true,
        kiloSessionId: SESSION_ID,
        diff: { kind: 'value', files: [FILE] },
      })
    );

    await expect(fetchPersonalSessionDiff(SESSION_ID)).resolves.toEqual({
      kind: 'files',
      files: [FILE],
    });
    expect(deps.fetch).toHaveBeenCalledExactlyOnceWith(
      `${ORIGIN}/api/session/${SESSION_ID}/diff`,
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'error',
        headers: { Accept: 'application/json', Authorization: 'Bearer diff-token' },
      })
    );
  });

  it('reports an oversized diff as the one typed answer', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(
      answer(200, {
        success: true,
        kiloSessionId: SESSION_ID,
        diff: { kind: 'too_large', maximumBytes: 8 * 1024 * 1024 },
      })
    );

    await expect(fetchPersonalSessionDiff(SESSION_ID)).resolves.toEqual({ kind: 'too_large' });
  });

  it('treats a missing or unsupported diff as a terminal result', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(answer(404, { success: false, error: 'session_not_found' }));

    await expect(fetchPersonalSessionDiff(SESSION_ID)).resolves.toEqual({ kind: 'unavailable' });
  });

  it('fails a read the receiver refused', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(
      answer(401, { success: false, error: 'Invalid or expired token' })
    );

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toThrow(
      'Session diff read failed: 401'
    );
  });

  it('fails a body that is not the diff contract', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(answer(200, { success: true, kiloSessionId: SESSION_ID }));

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toThrow(
      'Session diff read returned an unexpected response'
    );
  });

  it('fails a diff response that omits the session identity', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(
      answer(200, { success: true, diff: { kind: 'value', files: [FILE] } })
    );

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toThrow(
      'Session diff read returned an unexpected response'
    );
  });

  it('fails a diff response for a different session', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(
      answer(200, {
        success: true,
        kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaa',
        diff: { kind: 'value', files: [FILE] },
      })
    );

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toThrow(
      'Session diff read returned an unexpected response'
    );
  });

  it('fails a pending diff publication as a retryable read', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(
      answer(200, {
        success: true,
        kiloSessionId: SESSION_ID,
        diff: { kind: 'retryable_failure' },
      })
    );

    const pending = fetchPersonalSessionDiff(SESSION_ID);
    await expect(pending).rejects.toBeInstanceOf(SessionDiffRetryableError);
    await expect(pending).rejects.toThrow('Session diff read failed: retryable_failure');
  });

  it('fails a stored answer the contract has no rendering for', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(
      answer(200, {
        success: true,
        kiloSessionId: SESSION_ID,
        diff: { kind: 'invalid_data' },
      })
    );

    const malformed = fetchPersonalSessionDiff(SESSION_ID);
    await expect(malformed).rejects.toThrow('Session diff read failed: invalid_data');
    await expect(malformed).rejects.not.toBeInstanceOf(SessionDiffRetryableError);
  });

  it('treats a grant that cannot mint the diff scope as needing a new authorization', async () => {
    deps.credential.mockRejectedValue(new MobileUtsError('invalid_scope'));

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toBeInstanceOf(
      SessionDiffReauthorizationRequiredError
    );
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('reads no diff when the build holds no credential for the origin', async () => {
    deps.credential.mockRejectedValue(new Error('resource_not_available'));

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toThrow('resource_not_available');
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('does not dispatch after the caller aborts while credentials are pending', async () => {
    const entered = Promise.withResolvers<undefined>();
    const credential = Promise.withResolvers<{ origin: string; token: string }>();
    deps.credential.mockImplementation(() => {
      entered.resolve(undefined);
      return credential.promise;
    });
    const controller = new AbortController();
    const aborted = new Error('caller cancelled');
    const pending = fetchPersonalSessionDiff(SESSION_ID, controller.signal);
    const outcome = expect(pending).rejects.toBe(aborted);
    await entered.promise;
    controller.abort(aborted);
    credential.resolve({ origin: ORIGIN, token: 'diff-token' });
    await outcome;
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('does not dispatch when sign-out starts without first changing the auth epoch', async () => {
    const entered = Promise.withResolvers<undefined>();
    const credential = Promise.withResolvers<{ origin: string; token: string }>();
    deps.credential.mockImplementation(() => {
      entered.resolve(undefined);
      return credential.promise;
    });
    const pending = fetchPersonalSessionDiff(SESSION_ID);
    const outcome = expect(pending).rejects.toMatchObject({ code: 'superseded' });
    await entered.promise;
    setSignOutActive(true);
    credential.resolve({ origin: ORIGIN, token: 'diff-token' });
    await outcome;
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('times out a credential lookup without reaching HTTP', async () => {
    vi.useFakeTimers();
    deps.credential.mockReturnValue(Promise.withResolvers<unknown>().promise);
    const outcome = expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toBeInstanceOf(
      RequestDeadlineError
    );
    await vi.advanceTimersByTimeAsync(CONTROL_PLANE_DEADLINE_MS);
    await outcome;
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it.each(['deadline', 'caller'] as const)('cancels the response body on %s', async mode => {
    vi.useFakeTimers();
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    const body = Promise.withResolvers<AbortSignal>();
    deps.fetch.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      await Promise.resolve();
      return {
        ok: true,
        json: () => {
          if (!init.signal) {
            throw new Error('missing signal');
          }
          body.resolve(init.signal);
          return Promise.withResolvers<unknown>().promise;
        },
      };
    });
    const controller = new AbortController();
    const cancelled = new Error('caller cancelled');
    const pending = fetchPersonalSessionDiff(SESSION_ID, controller.signal);
    const outcome =
      mode === 'caller'
        ? expect(pending).rejects.toBe(cancelled)
        : expect(pending).rejects.toBeInstanceOf(RequestDeadlineError);
    const signal = await body.promise;
    if (mode === 'caller') {
      controller.abort(cancelled);
    } else {
      await vi.advanceTimersByTimeAsync(CONTROL_PLANE_DEADLINE_MS);
    }
    await outcome;
    expect(signal.aborted).toBe(true);
  });
});
