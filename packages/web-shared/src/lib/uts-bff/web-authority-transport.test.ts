import { readBoundedAuthorityJson } from './web-authority-transport';

function responseWithReader(reader: {
  read: () => Promise<{ done: boolean; value?: Uint8Array }>;
  cancel: () => Promise<void>;
  releaseLock: () => void;
}): Response {
  return {
    headers: { get: () => null },
    body: { getReader: () => reader },
    json: async () => {
      throw new Error('json fallback must not run when a reader exists');
    },
  } as unknown as Response;
}

describe('readBoundedAuthorityJson', () => {
  it('returns null and releases the lock when the body read rejects mid-stream', async () => {
    const abort = new Error('The operation was aborted');
    abort.name = 'AbortError';
    const reader = {
      read: jest
        .fn()
        .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('{"hel') })
        .mockRejectedValueOnce(abort),
      cancel: jest.fn().mockResolvedValue(undefined),
      releaseLock: jest.fn(),
    };

    await expect(readBoundedAuthorityJson(responseWithReader(reader))).resolves.toBeNull();
    expect(reader.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('parses a complete body and releases the lock', async () => {
    const reader = {
      read: jest
        .fn()
        .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('{"ok":') })
        .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('true}') })
        .mockResolvedValueOnce({ done: true, value: undefined }),
      cancel: jest.fn().mockResolvedValue(undefined),
      releaseLock: jest.fn(),
    };

    await expect(readBoundedAuthorityJson(responseWithReader(reader))).resolves.toEqual({
      ok: true,
    });
    expect(reader.releaseLock).toHaveBeenCalledTimes(1);
  });
});
