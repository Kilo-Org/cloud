import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchPersonalSessionDiff } from './session-ingest-diff';

const deps = vi.hoisted(() => ({ fetch: vi.fn(), credential: vi.fn() }));
vi.mock('expo/fetch', () => ({ fetch: deps.fetch }));
vi.mock('./auth/uts-session-ingest', () => ({
  mobileSessionIngestDiffCredential: deps.credential,
}));

const ORIGIN = 'http://localhost:8821';
const SESSION_ID = 'ses_0123456789abcdefghijklmnop';
const FILE = { file: 'src/a.ts', additions: 2, deletions: 1, status: 'modified', patch: '@@' };

function answer(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  deps.fetch.mockReset();
  deps.credential.mockReset();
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

  it('treats a session it may not read as a read that found nothing', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(answer(404, { success: false, error: 'session_not_found' }));

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toThrow('Session not found');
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

  it('fails a stored answer the contract has no rendering for', async () => {
    deps.credential.mockResolvedValue({ origin: ORIGIN, token: 'diff-token' });
    deps.fetch.mockResolvedValue(
      answer(200, {
        success: true,
        kiloSessionId: SESSION_ID,
        diff: { kind: 'retryable_failure' },
      })
    );

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toThrow(
      'Session diff read failed: retryable_failure'
    );
  });

  it('reads no diff when the build holds no credential for the origin', async () => {
    deps.credential.mockRejectedValue(new Error('resource_not_available'));

    await expect(fetchPersonalSessionDiff(SESSION_ID)).rejects.toThrow('resource_not_available');
    expect(deps.fetch).not.toHaveBeenCalled();
  });
});
