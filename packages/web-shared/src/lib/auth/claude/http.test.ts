import { afterEach, describe, expect, it } from '@jest/globals';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { CLAUDE_RETRY_MAX_ATTEMPTS, fetchClaudeWithRetry } from './http';

jest.mock('@kilocode/web-shared/lib/ai-gateway/compat-hack-log', () => ({
  reportCompatHack: jest.fn(),
}));

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('Claude refusal retries', () => {
  it('retries an explicit overload and creates fresh authorization each time', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    let assertion = 0;
    const response = await fetchClaudeWithRetry(
      'https://example.test',
      async () => ({ headers: { authorization: `assertion-${++assertion}` } }),
      status => status === 503
    );
    expect(await response.text()).toBe('ok');
    expect(fetchMock.mock.calls.map(([, options]) => options?.headers)).toEqual([
      { authorization: 'assertion-1' },
      { authorization: 'assertion-2' },
    ]);
  });

  it.each([402, 403])('does not retry a customer billing refusal (%s)', async status => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('refused', { status }));
    expect(
      (
        await fetchClaudeWithRetry(
          'https://example.test',
          async () => ({}),
          code => code === 503
        )
      ).status
    ).toBe(status);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns a long Retry-After rather than retrying before it elapsed', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('busy', { status: 503, headers: { 'retry-after': '60' } }));
    expect(
      (
        await fetchClaudeWithRetry(
          'https://example.test',
          async () => ({}),
          code => code === 503
        )
      ).status
    ).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never replays inference after an ambiguous network failure', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('connection lost'));
    await expect(
      fetchClaudeWithRetry(
        'https://example.test',
        async () => ({}),
        code => code === 503
      )
    ).rejects.toThrow('connection lost');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops at the attempt cap and returns the last retryable response', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('busy', { status: 503, headers: { 'retry-after': '0' } }));
    expect(
      (
        await fetchClaudeWithRetry(
          'https://example.test',
          async () => ({}),
          code => code === 503
        )
      ).status
    ).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(CLAUDE_RETRY_MAX_ATTEMPTS);
  });

  it('reports the retries it made once the call finishes', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    await fetchClaudeWithRetry(
      'https://example.test',
      async () => ({}),
      status => status === 503
    );
    expect(reportCompatHack).toHaveBeenCalledTimes(1);
    expect(reportCompatHack).toHaveBeenCalledWith('claude-upstream-status-retried', {
      status: 503,
      retries: 2,
      attempts: 3,
    });
  });

  it('does not report a retry aborted during its wait', async () => {
    const controller = new AbortController();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      queueMicrotask(() => controller.abort());
      return new Response('busy', { status: 503, headers: { 'retry-after': '1' } });
    });
    await expect(
      fetchClaudeWithRetry(
        'https://example.test',
        async () => ({}),
        status => status === 503,
        controller.signal
      )
    ).rejects.toThrow();
    expect(reportCompatHack).not.toHaveBeenCalled();
  });

  it('does not report when no retry happened', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    await fetchClaudeWithRetry(
      'https://example.test',
      async () => ({}),
      status => status === 503
    );
    expect(reportCompatHack).not.toHaveBeenCalled();
  });
});
