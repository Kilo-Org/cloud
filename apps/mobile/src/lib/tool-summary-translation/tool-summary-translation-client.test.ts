/* eslint-disable max-lines, require-await, @typescript-eslint/require-await -- the request-shape, parsing, timeout and fence cases share one fetch mock harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FEATURE_HEADER } from '@kilocode/app-shared/platforms';
import { MobileUtsError } from '@/lib/auth/uts-error';

import {
  requestToolSummaryTranslations,
  TOOL_SUMMARY_TRANSLATION_TIMEOUT_MS,
} from './tool-summary-translation-client';

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));

const { gatewayAccessToken, getItemAsync } = vi.hoisted(() => ({
  gatewayAccessToken: vi.fn<(epoch?: number) => Promise<string>>(),
  getItemAsync: vi.fn(),
}));

vi.mock('@/lib/auth/uts-api', () => ({
  gatewayAccessToken,
  gatewayOrigin: () => 'https://api.example.com',
}));
vi.mock('expo-secure-store', () => ({ getItemAsync }));

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

/** A live dispatch fence: the account and configuration have not changed. */
function liveScope(): { signal: AbortSignal; isCurrent: () => boolean } {
  return { signal: new AbortController().signal, isCurrent: () => true };
}

const INPUT = {
  texts: ['Hello world'],
  targetLanguage: 'de',
  model: 'kilo-auto/small',
  scope: liveScope(),
};

/** The last fetch call, for request-shape assertions. */
function lastFetchCall(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) {
    throw new Error('fetch was not called');
  }
  return { url: call[0], init: call[1] };
}

/** The parsed JSON request body. */
function lastRequestBody(): {
  model: string;
  stream: boolean;
  max_tokens: number;
  messages: { role: string; content: string }[];
} {
  const body = lastFetchCall().init.body;
  if (typeof body !== 'string') {
    throw new TypeError('request body was not a string');
  }
  return JSON.parse(body) as {
    model: string;
    stream: boolean;
    max_tokens: number;
    messages: { role: string; content: string }[];
  };
}

/** A chat-completions response whose message content is `content`. */
function contentResponse(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] });
}

/** The gateway reply an N-text batch expects: a JSON array of translations. */
function arrayContent(translations: string[]): Response {
  return contentResponse(JSON.stringify(translations));
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  gatewayAccessToken.mockReset();
  getItemAsync.mockReset();
  gatewayAccessToken.mockResolvedValue('token-1');
  getItemAsync.mockResolvedValue('org-1');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('requestToolSummaryTranslations', () => {
  it('posts ONE request for the batch with the gateway header and endonym prompt', async () => {
    fetchMock.mockResolvedValue(arrayContent(['  Hallo Welt  ', 'Zweiter Satz']));

    const result = await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['Hello world', 'Second sentence'],
    });

    expect(result).toEqual(['Hallo Welt', 'Zweiter Satz']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, init } = lastFetchCall();
    expect(url).toBe('https://api.example.com/api/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: 'Bearer token-1',
      'Content-Type': 'application/json',
      [FEATURE_HEADER]: 'tool-summary-translation',
      'X-KiloCode-OrganizationId': 'org-1',
    });
    const body = lastRequestBody();
    expect(body.model).toBe('kilo-auto/small');
    expect(body.stream).toBe(false);
    expect(body.max_tokens).toBe(128);
    expect(body.messages[0]?.role).toBe('system');
    expect(body.messages[0]?.content).toContain('Deutsch');
    expect(body.messages[1]).toEqual({
      role: 'user',
      content: JSON.stringify(['Hello world', 'Second sentence']),
    });
  });

  it('omits the organization header when no organization is set', async () => {
    getItemAsync.mockResolvedValue(null);
    fetchMock.mockResolvedValue(arrayContent(['ok']));

    await requestToolSummaryTranslations(INPUT);

    expect(lastFetchCall().init.headers).toEqual({
      Authorization: 'Bearer token-1',
      'Content-Type': 'application/json',
      [FEATURE_HEADER]: 'tool-summary-translation',
    });
  });

  it('falls back to the raw language tag when it has no endonym', async () => {
    fetchMock.mockResolvedValue(arrayContent(['ok']));

    await requestToolSummaryTranslations({ ...INPUT, targetLanguage: 'xx' });

    expect(lastRequestBody().messages[0]?.content).toContain('xx');
  });

  it('parses a fenced JSON array', async () => {
    fetchMock.mockResolvedValue(contentResponse('```json\n["Hallo Welt", "Zweiter Satz"]\n```'));

    const result = await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['Hello world', 'Second sentence'],
    });

    expect(result).toEqual(['Hallo Welt', 'Zweiter Satz']);
  });

  it('makes no fetch and returns an empty array for no texts', async () => {
    expect(await requestToolSummaryTranslations({ ...INPUT, texts: [] })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns one null per text without calling the gateway when there is no token', async () => {
    gatewayAccessToken.mockRejectedValue(new MobileUtsError('not_authenticated'));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      null,
      null,
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns one null per text on a non-2xx response', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 500 }));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      null,
      null,
    ]);
  });

  it('returns one null per text on a malformed body', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 200 }));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns one null per text when the response shape is unexpected', async () => {
    fetchMock.mockResolvedValue(Response.json({ choices: [] }));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns one null per text when the content is not a JSON array', async () => {
    fetchMock.mockResolvedValue(contentResponse('{"translation":"Hallo"}'));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      null,
      null,
    ]);
  });

  it('returns one null per text when the array length does not match the batch', async () => {
    fetchMock.mockResolvedValue(arrayContent(['Hallo']));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      null,
      null,
    ]);
  });

  it('returns null at a position whose entry is not a string', async () => {
    fetchMock.mockResolvedValue(contentResponse('["eins", 2, "drei"]'));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b', 'c'] })).toEqual([
      'eins',
      null,
      'drei',
    ]);
  });

  it('returns null at a position whose entry is blank', async () => {
    fetchMock.mockResolvedValue(contentResponse('["eins", "   " ]'));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      'eins',
      null,
    ]);
  });

  it('returns one null per text on empty content', async () => {
    fetchMock.mockResolvedValue(contentResponse('   '));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('aborts on the 15s timeout and returns one null per text', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );

    const pending = requestToolSummaryTranslations(INPUT);
    await vi.advanceTimersByTimeAsync(TOOL_SUMMARY_TRANSLATION_TIMEOUT_MS);

    expect(await pending).toEqual([null]);
  });

  it('scales the abort timeout with the batch size', async () => {
    vi.useFakeTimers();
    let aborted = false;
    fetchMock.mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );

    const pending = requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b', 'c'] });
    const scaled = TOOL_SUMMARY_TRANSLATION_TIMEOUT_MS + 2000 * 2;
    await vi.advanceTimersByTimeAsync(scaled - 1);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toEqual([null, null, null]);
  });

  it('scales the abort timeout to the largest allowed batch', async () => {
    vi.useFakeTimers();
    let aborted = false;
    fetchMock.mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );

    const texts = Array.from({ length: 20 }, (_unused, index) => `text ${index}`);
    const pending = requestToolSummaryTranslations({ ...INPUT, texts });
    // 15s + 2s per extra text = 53s, under the 60s cap.
    await vi.advanceTimersByTimeAsync(52_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toEqual(texts.map(() => null));
  });

  it('rejects an oversized text without fetching', async () => {
    const oversized = 'a'.repeat(501);

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: [oversized] })).toEqual([null]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(gatewayAccessToken).not.toHaveBeenCalled();
  });

  it('rejects a batch over the character or count budget without fetching', async () => {
    const overChars = Array.from({ length: 9 }, () => 'a'.repeat(500));
    const overCount = Array.from({ length: 21 }, () => 'a');

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: overChars })).toEqual(
      overChars.map(() => null)
    );
    expect(await requestToolSummaryTranslations({ ...INPUT, texts: overCount })).toEqual(
      overCount.map(() => null)
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a bounded max_tokens scaled to the batch length', async () => {
    fetchMock.mockResolvedValue(arrayContent(['ok', 'ok', 'ok', 'ok']));
    await requestToolSummaryTranslations({
      ...INPUT,
      texts: Array.from({ length: 4 }, () => 'a'.repeat(500)),
    });
    expect(lastRequestBody().max_tokens).toBe(4128);

    const fullBatch = Array.from({ length: 8 }, () => 'a'.repeat(500));
    fetchMock.mockResolvedValue(arrayContent(fullBatch.map(() => 'ok')));
    await requestToolSummaryTranslations({ ...INPUT, texts: fullBatch });
    expect(lastRequestBody().max_tokens).toBe(8192);
  });

  it('scales max_tokens with the entry count for short summaries', async () => {
    const texts = Array.from({ length: 20 }, (_unused, index) => `summary ${index}`);
    fetchMock.mockResolvedValue(arrayContent(texts.map(() => 'ok')));
    await requestToolSummaryTranslations({ ...INPUT, texts });

    expect(lastRequestBody().max_tokens).toBeGreaterThan(128);
  });

  it('rejects a translated entry longer than the maximum', async () => {
    fetchMock.mockResolvedValue(contentResponse(JSON.stringify(['ok', 'b'.repeat(2001)])));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      'ok',
      null,
    ]);
  });
});

describe('requestToolSummaryTranslations batch fence', () => {
  it('sends nothing when the batch was fenced before it dispatched', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['a', 'b'],
      scope: { signal: controller.signal, isCurrent: () => false },
    });

    expect(result).toEqual([null, null]);
    expect(gatewayAccessToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing when the account changed while the token was read', async () => {
    const gate = Promise.withResolvers<string>();
    gatewayAccessToken.mockReturnValue(gate.promise);
    let current = true;
    const scope = { signal: new AbortController().signal, isCurrent: () => current };

    const pending = requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'], scope });
    // A sign-out or profile switch lands while the store read is pending.
    current = false;
    gate.resolve('token-of-the-next-account');

    expect(await pending).toEqual([null, null]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing when the account changed while the organization was read', async () => {
    const gate = Promise.withResolvers<string | null>();
    getItemAsync.mockReturnValue(gate.promise);
    let current = true;
    const scope = { signal: new AbortController().signal, isCurrent: () => current };

    const pending = requestToolSummaryTranslations({ ...INPUT, scope });
    current = false;
    gate.resolve('org-of-the-next-account');

    expect(await pending).toEqual([null]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancels a request in flight when the batch is fenced', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async (_url, init) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
      return promise;
    });

    const pending = requestToolSummaryTranslations({
      ...INPUT,
      texts: ['a', 'b'],
      scope: { signal: controller.signal, isCurrent: () => !controller.signal.aborted },
    });
    // The token and organization reads settle first; then the request is out.
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    controller.abort();
    expect(await pending).toEqual([null, null]);
  });
});
