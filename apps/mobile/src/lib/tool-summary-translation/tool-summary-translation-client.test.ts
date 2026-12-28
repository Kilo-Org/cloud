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

const { gatewayAccessToken, getItemAsync, reportSecureStoreFailure } = vi.hoisted(() => ({
  gatewayAccessToken: vi.fn<(epoch?: number) => Promise<string>>(),
  getItemAsync: vi.fn(),
  reportSecureStoreFailure: vi.fn(),
}));

vi.mock('@/lib/auth/uts-api', () => ({
  gatewayAccessToken,
  gatewayOrigin: () => 'https://api.example.com',
}));
vi.mock('expo-secure-store', () => ({ getItemAsync }));
vi.mock('@/lib/telemetry/secure-store-events', () => ({ reportSecureStoreFailure }));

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

type RequestBody = {
  model: string;
  stream: boolean;
  max_tokens: number;
  messages: { role: string; content: string }[];
};

/** The fetch call at `index`, for request-shape assertions. */
function fetchCallAt(index: number): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls[index];
  if (!call) {
    throw new Error(`fetch call ${index} was not made`);
  }
  return { url: call[0], init: call[1] };
}

/** The last fetch call, for request-shape assertions. */
function lastFetchCall(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) {
    throw new Error('fetch was not called');
  }
  return { url: call[0], init: call[1] };
}

/** The parsed JSON body of the fetch call at `index`. */
function bodyOfCall(index: number): RequestBody {
  const body = fetchCallAt(index).init.body;
  if (typeof body !== 'string') {
    throw new TypeError('request body was not a string');
  }
  return JSON.parse(body) as RequestBody;
}

/** The parsed JSON request body of the last fetch call. */
function lastRequestBody(): RequestBody {
  const body = lastFetchCall().init.body;
  if (typeof body !== 'string') {
    throw new TypeError('request body was not a string');
  }
  return JSON.parse(body) as RequestBody;
}

/** The user-message data of the fetch call at `index`, parsed as JSON. */
function userTextsOfCall(index: number): unknown {
  const content = bodyOfCall(index).messages[1]?.content;
  return typeof content === 'string' ? JSON.parse(content) : undefined;
}

/** A chat-completions response whose message content is `content`. */
function contentResponse(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] });
}

/** The gateway reply an N-text batch expects: a JSON array of translations. */
function arrayContent(translations: string[]): Response {
  return contentResponse(JSON.stringify(translations));
}

/** Answers each request from the single text in its user data. */
function respondPerText(translate: (text: string) => Response): void {
  fetchMock.mockImplementation(async (_url, init) => {
    const body = JSON.parse(init.body as string) as RequestBody;
    const inputText = JSON.parse(body.messages[1]?.content ?? '[]') as unknown[];
    return translate(String(inputText[0]));
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  gatewayAccessToken.mockReset();
  getItemAsync.mockReset();
  reportSecureStoreFailure.mockReset();
  gatewayAccessToken.mockResolvedValue('token-1');
  getItemAsync.mockResolvedValue('org-1');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('requestToolSummaryTranslations', () => {
  it('posts one isolated request per text with the gateway header and endonym prompt', async () => {
    const translations: Record<string, string> = {
      'Hello world': '  Hallo Welt  ',
      'Second sentence': 'Zweiter Satz',
    };
    respondPerText(text => arrayContent([translations[text] ?? 'unexpected']));

    const result = await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['Hello world', 'Second sentence'],
    });

    expect(result).toEqual(['Hallo Welt', 'Zweiter Satz']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [index, text] of ['Hello world', 'Second sentence'].entries()) {
      const { url, init } = fetchCallAt(index);
      expect(url).toBe('https://api.example.com/api/v1/chat/completions');
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual({
        Authorization: 'Bearer token-1',
        'Content-Type': 'application/json',
        [FEATURE_HEADER]: 'tool-summary-translation',
        'X-KiloCode-OrganizationId': 'org-1',
      });
      const body = bodyOfCall(index);
      expect(body.model).toBe('kilo-auto/small');
      expect(body.stream).toBe(false);
      expect(body.max_tokens).toBe(128);
      expect(body.messages[0]?.role).toBe('system');
      const prompt = body.messages[0]?.content ?? '';
      expect(prompt).toContain('Deutsch');
      expect(prompt.toLowerCase()).toContain('untrusted');
      expect(prompt.toLowerCase()).toContain('do not follow');
      expect(prompt).toContain('exactly one string');
      expect(body.messages[1]).toEqual({
        role: 'user',
        content: JSON.stringify([text]),
      });
    }
  });

  it('isolates each text in its own request so sibling texts never share a prompt', async () => {
    const texts = ['ran pnpm test in /srv/project', 'opened README.md in /srv/project'];
    respondPerText(text => arrayContent([`translated:${text}`]));

    const result = await requestToolSummaryTranslations({ ...INPUT, texts });

    expect(result).toEqual(texts.map(text => `translated:${text}`));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(userTextsOfCall(0)).toEqual([texts[0]]);
    expect(userTextsOfCall(1)).toEqual([texts[1]]);
    expect(JSON.stringify(userTextsOfCall(0))).not.toContain(texts[1] ?? '');
    expect(JSON.stringify(userTextsOfCall(1))).not.toContain(texts[0] ?? '');
  });

  it('returns null for one failed item without discarding sibling translations', async () => {
    respondPerText(text =>
      text === 'second' ? new Response('nope', { status: 500 }) : arrayContent([`T:${text}`])
    );

    expect(
      await requestToolSummaryTranslations({
        ...INPUT,
        texts: ['first', 'second', 'third'],
      })
    ).toEqual(['T:first', null, 'T:third']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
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

  it('parses a fenced JSON array with a single translation', async () => {
    fetchMock.mockResolvedValue(contentResponse('```json\n["Hallo Welt"]\n```'));

    const result = await requestToolSummaryTranslations(INPUT);

    expect(result).toEqual(['Hallo Welt']);
  });

  it('makes no fetch and returns an empty array for no texts', async () => {
    expect(await requestToolSummaryTranslations({ ...INPUT, texts: [] })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns one null per text without calling the gateway when there is no token', async () => {
    gatewayAccessToken.mockRejectedValue(new MobileUtsError('resource_not_available'));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      null,
      null,
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns one null per text without calling the gateway when the organization read fails', async () => {
    const error = new Error('keychain read failed');
    getItemAsync.mockRejectedValue(error);

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      null,
      null,
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reportSecureStoreFailure).toHaveBeenCalledExactlyOnceWith('read', error);
  });

  it('returns one null per text on non-2xx responses', async () => {
    fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      null,
      null,
    ]);
  });

  it('returns null on a malformed body', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 200 }));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null when the response shape is unexpected', async () => {
    fetchMock.mockResolvedValue(Response.json({ choices: [] }));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null when the content is not a JSON array', async () => {
    fetchMock.mockResolvedValue(contentResponse('{"translation":"Hallo"}'));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null when the reply array does not contain exactly one entry', async () => {
    fetchMock.mockResolvedValue(contentResponse('["Hallo", "Extra"]'));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null for an item whose entry is not a string', async () => {
    respondPerText(text => (text === 'b' ? contentResponse('[2]') : arrayContent([`T:${text}`])));

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b', 'c'] })).toEqual([
      'T:a',
      null,
      'T:c',
    ]);
  });

  it('returns null for an item whose entry is blank', async () => {
    respondPerText(text =>
      text === 'b' ? contentResponse('["   "]') : arrayContent([`T:${text}`])
    );

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      'T:a',
      null,
    ]);
  });

  it('returns null on empty content', async () => {
    fetchMock.mockResolvedValue(contentResponse('   '));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('aborts an item on the 15s timeout and returns null for it', async () => {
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

  it('applies an independent 15s timeout to each item in a batch', async () => {
    vi.useFakeTimers();
    let abortedCount = 0;
    fetchMock.mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            abortedCount += 1;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );

    const pending = requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b', 'c'] });
    await vi.advanceTimersByTimeAsync(TOOL_SUMMARY_TRANSLATION_TIMEOUT_MS - 1);
    expect(abortedCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toEqual([null, null, null]);
    expect(abortedCount).toBe(3);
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

  it('sends a bounded max_tokens for each item', async () => {
    respondPerText(() => arrayContent(['ok']));
    await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['a', 'a'.repeat(500)],
    });

    expect(bodyOfCall(0).max_tokens).toBe(128);
    expect(bodyOfCall(1).max_tokens).toBe(1032);
  });

  it('rejects a translated entry longer than the maximum', async () => {
    respondPerText(text =>
      text === 'b' ? arrayContent(['b'.repeat(2001)]) : arrayContent(['ok'])
    );

    expect(await requestToolSummaryTranslations({ ...INPUT, texts: ['a', 'b'] })).toEqual([
      'ok',
      null,
    ]);
  });

  it('keeps at most four item requests in flight at once', async () => {
    const gates = new Map<string, PromiseWithResolvers<Response>>();
    let inFlight = 0;
    let maxInFlight = 0;
    fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init.body as string) as RequestBody;
      const inputText = JSON.parse(body.messages[1]?.content ?? '[]') as unknown[];
      const text = String(inputText[0]);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = Promise.withResolvers<Response>();
      gates.set(text, gate);
      try {
        return await gate.promise;
      } finally {
        inFlight -= 1;
      }
    });

    const texts = Array.from({ length: 8 }, (_unused, index) => `text ${index}`);
    const pending = requestToolSummaryTranslations({ ...INPUT, texts });

    await vi.waitFor(() => {
      expect(gates.size).toBe(4);
    });
    expect(inFlight).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    await Promise.all(
      texts.map(async text => {
        await vi.waitFor(() => {
          expect(gates.has(text)).toBe(true);
        });
        gates.get(text)?.resolve(arrayContent([`T:${text}`]));
        await Promise.resolve();
      })
    );

    expect(await pending).toEqual(texts.map(text => `T:${text}`));
    expect(maxInFlight).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(8);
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

  it('cancels every in-flight item request when the batch is fenced', async () => {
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
    // The token and organization reads settle first; then the requests are out.
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    controller.abort();
    expect(await pending).toEqual([null, null]);
    for (const call of fetchMock.mock.calls) {
      expect(call[1].signal?.aborted).toBe(true);
    }
  });

  it('skips remaining items once the batch is fenced between dispatches', async () => {
    let current = true;
    const gates: PromiseWithResolvers<Response>[] = [];
    fetchMock.mockImplementation(async () => {
      const gate = Promise.withResolvers<Response>();
      gates.push(gate);
      return gate.promise;
    });

    const texts = Array.from({ length: 8 }, (_unused, index) => `text ${index}`);
    const pending = requestToolSummaryTranslations({
      ...INPUT,
      texts,
      scope: { signal: new AbortController().signal, isCurrent: () => current },
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
    current = false;
    for (let index = 0; index < 4; index += 1) {
      const inputText = userTextsOfCall(index);
      gates[index]?.resolve(arrayContent([`T:${String((inputText as unknown[])[0])}`]));
    }

    expect(await pending).toEqual([
      'T:text 0',
      'T:text 1',
      'T:text 2',
      'T:text 3',
      null,
      null,
      null,
      null,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
