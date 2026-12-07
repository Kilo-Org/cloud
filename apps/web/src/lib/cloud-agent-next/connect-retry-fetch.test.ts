import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createConnectRetryFetch } from './connect-retry-fetch';

const READ_URL = 'http://cloud-agent-next.test/trpc/getWakeup?input=%7B%7D';
const PREPARE_URL = 'http://cloud-agent-next.test/trpc/prepareSession';
const PREPARE_BODY = JSON.stringify({
  autoInitiate: true,
  operationKey: 'operation-1',
  model: 'kilo/test-model',
});

function connectFailure(code = 'UND_ERR_CONNECT_TIMEOUT') {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Connect Timeout Error'), { code }),
  });
}

describe('createConnectRetryFetch', () => {
  let log: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
    jest.restoreAllMocks();
  });

  function retryLines() {
    return log.mock.calls
      .map(call => {
        try {
          return JSON.parse(String(call[0])) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .filter(line => line?.type === 'worker_connect_retry');
  }

  it('recovers an eligible read with one replay of the same request', async () => {
    const response = new Response('{"wakeup":null}', { status: 200 });
    const fetchMock = jest
      .fn<typeof fetch>()
      .mockRejectedValueOnce(connectFailure())
      .mockResolvedValueOnce(response);
    const wrapped = createConnectRetryFetch(fetchMock);
    const init: RequestInit = { method: 'GET', headers: { authorization: 'Bearer token-1' } };

    const result = await wrapped(READ_URL, init);

    expect(result).toBe(response);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(READ_URL);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(READ_URL);
    expect(fetchMock.mock.calls[0]?.[1]).toHaveProperty('dispatcher');
    // A redirect is refused before it can be followed, so a redirect can never
    // turn into a replay of the original request.
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('error');
    expect(retryLines()).toEqual([
      {
        type: 'worker_connect_retry',
        destination: 'cloud-agent-next',
        procedure: 'getWakeup',
        attempts: 2,
        outcome: 'recovered',
      },
    ]);
  });

  it('replays prepareSession only with autoInitiate and the original operationKey', async () => {
    const created: string[] = [];
    const fetchMock = jest.fn<typeof fetch>(async (_input, init) => {
      const input = JSON.parse(String(init?.body)) as { operationKey: string };
      if (!created.includes(input.operationKey)) created.push(input.operationKey);
      return new Response(
        JSON.stringify({ cloudAgentSessionId: 'workspace-1', kiloSessionId: 'kilo-1' }),
        { status: 200 }
      );
    });
    fetchMock.mockRejectedValueOnce(connectFailure());
    const wrapped = createConnectRetryFetch(fetchMock);

    await wrapped(PREPARE_URL, { method: 'POST', body: PREPARE_BODY });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The replay carries the same operationKey, so the Worker's operation
    // ledger settles one create for this intent instead of starting a second.
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(PREPARE_BODY);
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(PREPARE_BODY);
    expect(created).toEqual(['operation-1']);
  });

  const ineligibleCalls: Array<[string, string, string | undefined]> = [
    [
      'prepareSession without an operationKey',
      PREPARE_URL,
      JSON.stringify({ autoInitiate: true, model: 'kilo/test-model' }),
    ],
    [
      'prepareSession without autoInitiate',
      PREPARE_URL,
      JSON.stringify({ operationKey: 'operation-1', model: 'kilo/test-model' }),
    ],
    [
      'a non-eligible mutation',
      'http://cloud-agent-next.test/trpc/deleteSession',
      JSON.stringify({ sessionId: 'session-1' }),
    ],
    ['a non-eligible read', 'http://cloud-agent-next.test/trpc/getSession', undefined],
  ];

  it.each(ineligibleCalls)('does not replay %s', async (_label, url, body) => {
    const fetchMock = jest.fn<typeof fetch>().mockRejectedValueOnce(connectFailure());
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(wrapped(url, { method: 'POST', body })).rejects.toMatchObject({
      cause: { code: 'UND_ERR_CONNECT_TIMEOUT' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(retryLines()).toEqual([]);
  });

  it('does not replay an ambiguous failure that may have reached the Worker', async () => {
    const socketFailure = connectFailure('UND_ERR_SOCKET');
    const fetchMock = jest.fn<typeof fetch>().mockRejectedValueOnce(socketFailure);
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(wrapped(READ_URL, { method: 'GET' })).rejects.toBe(socketFailure);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(retryLines()).toEqual([]);
  });

  it('does not replay a rejected redirect', async () => {
    const redirectFailure = new TypeError('fetch failed');
    const fetchMock = jest.fn<typeof fetch>().mockRejectedValueOnce(redirectFailure);
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(wrapped(READ_URL, { method: 'GET', redirect: 'error' })).rejects.toBe(
      redirectFailure
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(retryLines()).toEqual([]);
  });

  it('leaves an ineligible call untouched, without a connect-limited dispatcher', async () => {
    const response = new Response('{}', { status: 200 });
    const fetchMock = jest.fn<typeof fetch>().mockResolvedValueOnce(response);
    const wrapped = createConnectRetryFetch(fetchMock);

    await expect(
      wrapped('http://cloud-agent-next.test/trpc/deleteSession', { method: 'POST' })
    ).resolves.toBe(response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1] ?? {}).not.toHaveProperty('dispatcher');
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBeUndefined();
  });
});
