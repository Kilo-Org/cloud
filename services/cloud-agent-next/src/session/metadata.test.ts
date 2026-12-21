import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';

const { getSandboxSessionStubMock, parseSessionMetadataMock } = vi.hoisted(() => ({
  getSandboxSessionStubMock: vi.fn(),
  parseSessionMetadataMock: vi.fn((metadata: unknown) => metadata),
}));

vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: getSandboxSessionStubMock,
}));

vi.mock('../persistence/session-metadata.js', () => ({
  parseSessionMetadata: parseSessionMetadataMock,
}));

import {
  fetchSessionMetadata,
  InvalidSessionMetadataError,
  parseFetchedSessionMetadata,
} from './metadata.js';

const USER_ID = 'usr_metadata';
const SESSION_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('fetchSessionMetadata transport policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([{ retryable: true }, { retryable: true, overloaded: true }])(
    'makes one attempt for a %j failure',
    async flags => {
      const error = Object.assign(new Error('durable object rpc failed'), flags);
      const getMetadata = vi.fn().mockRejectedValue(error);
      getSandboxSessionStubMock.mockReturnValue({ getMetadata });

      await expect(fetchSessionMetadata({} as never, USER_ID, SESSION_ID)).rejects.toBe(error);
      expect(getMetadata).toHaveBeenCalledTimes(1);
    }
  );

  it('reads once on success', async () => {
    const getMetadata = vi.fn().mockResolvedValue({
      identity: { sessionId: SESSION_ID, userId: USER_ID },
      auth: {},
      workspace: {},
      repository: {},
    });
    getSandboxSessionStubMock.mockReturnValue({ getMetadata });

    await fetchSessionMetadata({} as never, USER_ID, SESSION_ID);

    expect(getMetadata).toHaveBeenCalledTimes(1);
  });

  it.each([
    { remainingMs: 1_000, retry: { timeoutMs: 1_000 } },
    { remainingMs: 400, retry: { maxRetries: 0 } },
  ])('uses the remaining stub retry budget ($remainingMs ms) for a single read', async input => {
    vi.useFakeTimers();
    const deadlineAt = Date.now() + input.remainingMs;
    const error = new Error('Network connection lost.');
    const getMetadata = vi.fn().mockRejectedValue(error);
    getSandboxSessionStubMock.mockReturnValue({ getMetadata });
    const env = {} as never;

    await expect(fetchSessionMetadata(env, USER_ID, SESSION_ID, { deadlineAt })).rejects.toBe(
      error
    );
    expect(getSandboxSessionStubMock).toHaveBeenCalledExactlyOnceWith(env, USER_ID, SESSION_ID, {
      retry: input.retry,
    });
    expect(getMetadata).toHaveBeenCalledTimes(1);
  });

  it.each([
    { value: null, expected: null },
    {
      value: { identity: { sessionId: SESSION_ID } },
      expected: { identity: { sessionId: SESSION_ID } },
    },
  ])('parses fetched metadata shape $value', ({ value, expected }) => {
    expect(parseFetchedSessionMetadata(USER_ID, SESSION_ID, value as never)).toEqual(expected);
    expect(parseSessionMetadataMock).toHaveBeenCalledTimes(expected === null ? 0 : 1);
  });

  it('wraps invalid fetched metadata in InvalidSessionMetadataError', () => {
    parseSessionMetadataMock.mockImplementationOnce(() => {
      throw new Error('bad metadata');
    });

    let caught: unknown;
    try {
      parseFetchedSessionMetadata(USER_ID, SESSION_ID, {} as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InvalidSessionMetadataError);
    expect(caught).toMatchObject({
      name: 'InvalidSessionMetadataError',
      userId: USER_ID,
      sessionId: SESSION_ID,
      details: 'bad metadata',
    });
  });

  it('still uses the supplied API replay budget instead of native retries', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const getMetadata = vi.fn().mockRejectedValueOnce(new Error('Network connection lost.'));
    getMetadata.mockResolvedValueOnce(null);
    getSandboxSessionStubMock.mockReturnValue({ getMetadata });
    const env = {} as never;

    const read = fetchSessionMetadata(env, USER_ID, SESSION_ID, createDOReplayBudget());
    await vi.advanceTimersByTimeAsync(25);

    await expect(read).resolves.toBeNull();
    expect(getMetadata).toHaveBeenCalledTimes(2);
    expect(getSandboxSessionStubMock.mock.calls).toEqual([
      [env, USER_ID, SESSION_ID, { retry: { maxRetries: 0 } }],
      [env, USER_ID, SESSION_ID, { retry: { maxRetries: 0 } }],
    ]);
  });
});
