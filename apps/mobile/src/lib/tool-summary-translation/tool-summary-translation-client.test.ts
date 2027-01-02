/* eslint-disable max-lines, require-await, @typescript-eslint/require-await -- the request-shape, parsing, timeout and fence cases share one fetch mock harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FEATURE_HEADER } from '@kilocode/app-shared/platforms';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { writeOrganizationSelection } from '@/lib/organization-selection-storage';
import { ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import {
  requestToolSummaryTranslations,
  TOOL_SUMMARY_TRANSLATION_TIMEOUT_MS,
} from './tool-summary-translation-client';

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));

const {
  gatewayAccessToken,
  getItemAsync,
  reportSecureStoreFailure,
  setAccountMetadata,
  deleteAccountMetadata,
} = vi.hoisted(() => ({
  gatewayAccessToken: vi.fn<(epoch?: number) => Promise<string>>(),
  getItemAsync: vi.fn(),
  reportSecureStoreFailure: vi.fn(),
  setAccountMetadata: vi.fn(),
  deleteAccountMetadata: vi.fn(),
}));

vi.mock('@/lib/auth/uts-api', () => ({
  gatewayAccessToken,
  gatewayOrigin: () => 'https://api.example.com',
}));
vi.mock('@/lib/auth/account-metadata-write', () => ({
  setAccountMetadata,
  deleteAccountMetadata,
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

/** The chat-completions envelope around the JSON array content. */
function arrayEnvelope(translations: string[]): { choices: { message: { content: string } }[] } {
  return { choices: [{ message: { content: JSON.stringify(translations) } }] };
}

/** A valid chat-completions envelope carrying one successful translation. */
function okEnvelope(): { choices: { message: { content: string } }[] } {
  return arrayEnvelope(['ok']);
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
  setAccountMetadata.mockReset();
  deleteAccountMetadata.mockReset();
  gatewayAccessToken.mockResolvedValue('token-1');
  getItemAsync.mockResolvedValue('org-1');
  setAccountMetadata.mockResolvedValue(undefined);
  deleteAccountMetadata.mockResolvedValue(undefined);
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

  it('waits for an in-flight organization selection write before reading the scope', async () => {
    const stored = new Map<string, string>([[ORGANIZATION_STORAGE_KEY, 'org-old']]);
    const gate = Promise.withResolvers<undefined>();
    getItemAsync.mockImplementation((key: string) => Promise.resolve(stored.get(key) ?? null));
    setAccountMetadata.mockImplementation(async (key: string, value: string) => {
      await gate.promise;
      stored.set(key, value);
    });
    deleteAccountMetadata.mockImplementation((key: string) => {
      stored.delete(key);
      return Promise.resolve();
    });
    fetchMock.mockResolvedValue(arrayContent(['ok']));

    const write = writeOrganizationSelection('org-new', () => true);
    await vi.waitFor(() => {
      expect(setAccountMetadata).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY, 'org-new');
    });
    const pending = requestToolSummaryTranslations(INPUT);
    for (let index = 0; index < 10; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- let the client reach its selection read
      await Promise.resolve();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    gate.resolve(undefined);
    await write;

    expect(await pending).toEqual(['ok']);
    expect(lastFetchCall().init.headers).toMatchObject({
      'X-KiloCode-OrganizationId': 'org-new',
    });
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

  it('rejects an oversized content-length without pulling the stream and preserves siblings', async () => {
    let pulled = false;
    let canceled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.enqueue(
            new TextEncoder().encode(
              JSON.stringify({ ...okEnvelope(), padding: 'x'.repeat(70_000) })
            )
          );
          controller.close();
        },
        cancel() {
          canceled = true;
        },
      },
      { highWaterMark: 0 }
    );
    respondPerText(text =>
      text === 'big'
        ? new Response(body, {
            status: 200,
            headers: { 'content-length': String(70_000) },
          })
        : arrayContent([`T:${text}`])
    );

    const result = await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['big', 'small'],
    });

    expect(result).toEqual([null, 'T:small']);
    expect(canceled).toBe(true);
    expect(pulled).toBe(false);
  });

  it('cancels an oversized streamed reply with missing content-length and preserves siblings', async () => {
    let canceled = false;
    const payload = JSON.stringify({ ...okEnvelope(), padding: 'x'.repeat(70_000) });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
      },
      cancel() {
        canceled = true;
      },
    });
    respondPerText(text =>
      text === 'big' ? new Response(body, { status: 200 }) : arrayContent([`T:${text}`])
    );

    const result = await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['small', 'big', 'other'],
    });

    expect(result).toEqual(['T:small', null, 'T:other']);
    expect(canceled).toBe(true);
  });

  it('rejects an oversized non-streamed reply without buffering it for parsing', async () => {
    const payload = JSON.stringify({ ...okEnvelope(), padding: 'x'.repeat(70_000) });
    const response = new Response(null, { status: 200 });
    Object.defineProperty(response, 'body', { value: null });
    const text = vi.spyOn(response, 'text').mockResolvedValue(payload);
    fetchMock.mockResolvedValue(response);

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
    expect(text).toHaveBeenCalledTimes(1);
  });

  it('cancels non-2xx response bodies without buffering them', async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('nope'));
        controller.close();
      },
      cancel() {
        canceled = true;
      },
    });
    fetchMock.mockResolvedValue(new Response(body, { status: 500 }));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
    expect(canceled).toBe(true);
  });

  it('accepts a valid reply at or under the cap with multi-byte UTF-8 split across chunks', async () => {
    const expected = 'Grüße 日本語';
    const encoder = new TextEncoder();
    const payload = encoder.encode(JSON.stringify(arrayEnvelope([expected])));
    const umlautLeadByte = encoder.encode('ü').at(0);
    if (umlautLeadByte === undefined) {
      throw new Error('expected a UTF-8 lead byte');
    }
    const split = payload.indexOf(umlautLeadByte) + 1;
    const chunks = [payload.subarray(0, split), payload.subarray(split)];
    let index = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = chunks[index];
          index += 1;
          if (chunk === undefined) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 }
    );
    fetchMock.mockResolvedValue(new Response(body, { status: 200 }));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([expected]);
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

  it('dispatches every request in a full batch concurrently and preserves order', async () => {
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

    const texts = Array.from({ length: 20 }, (_unused, index) => `text ${index}`);
    const pending = requestToolSummaryTranslations({ ...INPUT, texts });

    await vi.waitFor(() => {
      expect(gates.size).toBe(20);
    });
    expect(inFlight).toBe(20);
    expect(fetchMock).toHaveBeenCalledTimes(20);

    for (let index = texts.length - 1; index >= 0; index -= 1) {
      const text = texts[index] as string;
      gates.get(text)?.resolve(arrayContent([`T:${text}`]));
    }

    expect(await pending).toEqual(texts.map(text => `T:${text}`));
    expect(maxInFlight).toBe(20);
    expect(fetchMock).toHaveBeenCalledTimes(20);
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

  it('checks the fence before each dispatch and skips remaining items once fenced', async () => {
    let current = true;
    const gate = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async () => {
      // The account changes while the first request is being dispatched.
      current = false;
      return gate.promise;
    });

    const pending = requestToolSummaryTranslations({
      ...INPUT,
      texts: ['text 0', 'text 1', 'text 2'],
      scope: { signal: new AbortController().signal, isCurrent: () => current },
    });

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    gate.resolve(arrayContent(['T:text 0']));

    expect(await pending).toEqual(['T:text 0', null, null]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
