import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getSandboxSessionStubMock } = vi.hoisted(() => ({
  getSandboxSessionStubMock: vi.fn(),
}));

vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: getSandboxSessionStubMock,
}));

vi.mock('../persistence/session-metadata.js', () => ({
  parseSessionMetadata: (metadata: unknown) => metadata,
}));

import { fetchSessionMetadata } from './metadata.js';

const USER_ID = 'usr_metadata';
const SESSION_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('fetchSessionMetadata transport policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
});
