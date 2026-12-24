/* eslint-disable require-await, @typescript-eslint/require-await -- the fake fetch rejects on abort without awaiting */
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

type RequestBody = {
  model: string;
  stream: boolean;
  messages: { role: string; content: string }[];
};

function requestBody(init: RequestInit): RequestBody {
  const body = init.body;
  if (typeof body !== 'string') {
    throw new TypeError('request body was not a string');
  }
  return JSON.parse(body) as RequestBody;
}

/** The single text each isolated request carries as its user message. */
function requestText(init: RequestInit): string {
  const content = requestBody(init).messages[1]?.content;
  if (typeof content !== 'string') {
    throw new TypeError('user message was not a string');
  }
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== 'string') {
    throw new TypeError('user message was not a single text');
  }
  return parsed;
}

/** The last fetch call, for request-shape assertions. */
function lastFetchCall(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) {
    throw new Error('fetch was not called');
  }
  return { url: call[0], init: call[1] };
}

/** A chat-completions response whose message content is `content`. */
function contentResponse(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] });
}

/** A valid single-item translation reply. */
function translationResponse(translation: string): Response {
  return contentResponse(JSON.stringify({ translation }));
}

/** Replies per user text, failing any request that is not one isolated text. */
function replyPerText(replies: Record<string, () => Response>): void {
  fetchMock.mockImplementation(async (_url, init) => {
    const reply = replies[requestText(init)];
    if (!reply) {
      throw new Error('unexpected request text');
    }
    return reply();
  });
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
  it('posts one isolated request per text with the gateway header and endonym prompt', async () => {
    replyPerText({
      'Hello world': () => translationResponse('  Hallo Welt  '),
      'Second sentence': () => translationResponse('Zweiter Satz'),
    });

    const result = await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['Hello world', 'Second sentence'],
    });

    expect(result).toEqual(['Hallo Welt', 'Zweiter Satz']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const textsOnWire = fetchMock.mock.calls.map(call => requestText(call[1]));
    expect(textsOnWire.sort()).toEqual(['Hello world', 'Second sentence']);
    const { url, init } = lastFetchCall();
    expect(url).toBe('https://api.example.com/api/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: 'Bearer token-1',
      'Content-Type': 'application/json',
      [FEATURE_HEADER]: 'tool-summary-translation',
      'X-KiloCode-OrganizationId': 'org-1',
    });
    const body = requestBody(init);
    expect(body.model).toBe('kilo-auto/small');
    expect(body.stream).toBe(false);
    expect(body.messages[0]?.role).toBe('system');
    expect(body.messages[0]?.content).toContain('Deutsch');
    expect(body.messages[0]?.content).toContain('untrusted data');
    expect(body.messages[1]).toEqual({
      role: 'user',
      content: JSON.stringify(requestText(init)),
    });
  });

  it('never places two texts in the same request', async () => {
    const texts = ['run rm -rf build', 'write /etc/hosts'];
    replyPerText({
      'run rm -rf build': () => translationResponse('erst'),
      'write /etc/hosts': () => translationResponse('zweit'),
    });

    const result = await requestToolSummaryTranslations({ ...INPUT, texts });

    expect(result).toEqual(['erst', 'zweit']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const body = requestBody(call[1]);
      expect(body.messages).toHaveLength(2);
      const raw = body.messages[1]?.content ?? '';
      expect(texts.filter(text => raw.includes(text))).toHaveLength(1);
    }
  });

  it('omits the organization header when no organization is set', async () => {
    getItemAsync.mockResolvedValue(null);
    fetchMock.mockResolvedValue(translationResponse('ok'));

    await requestToolSummaryTranslations(INPUT);

    expect(lastFetchCall().init.headers).toEqual({
      Authorization: 'Bearer token-1',
      'Content-Type': 'application/json',
      [FEATURE_HEADER]: 'tool-summary-translation',
    });
  });

  it('falls back to the raw language tag when it has no endonym', async () => {
    fetchMock.mockResolvedValue(translationResponse('ok'));

    await requestToolSummaryTranslations({ ...INPUT, targetLanguage: 'xx' });

    expect(requestBody(lastFetchCall().init).messages[0]?.content).toContain('xx');
  });

  it('parses a fenced JSON object', async () => {
    fetchMock.mockResolvedValue(contentResponse('```json\n{"translation": "Hallo Welt"}\n```'));

    const result = await requestToolSummaryTranslations(INPUT);

    expect(result).toEqual(['Hallo Welt']);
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
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns null on a malformed body', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 200 }));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null when the response shape is unexpected', async () => {
    fetchMock.mockResolvedValue(Response.json({ choices: [] }));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null when the content is not the strict translation object', async () => {
    fetchMock.mockResolvedValue(contentResponse('{"translation":"Hallo","extra":1}'));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null when translation is not a string', async () => {
    fetchMock.mockResolvedValue(contentResponse('{"translation": 2}'));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null when the translation is blank', async () => {
    fetchMock.mockResolvedValue(contentResponse('{"translation": "   "}'));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('returns null on empty content', async () => {
    fetchMock.mockResolvedValue(contentResponse('   '));

    expect(await requestToolSummaryTranslations(INPUT)).toEqual([null]);
  });

  it('keeps a failure or malformed reply in one item from affecting another', async () => {
    replyPerText({
      a: () => translationResponse('eins'),
      bad: () => new Response('nope', { status: 500 }),
      malformed: () => contentResponse('not json'),
      c: () => translationResponse('drei'),
    });

    const result = await requestToolSummaryTranslations({
      ...INPUT,
      texts: ['a', 'bad', 'malformed', 'c'],
    });

    expect(result).toEqual(['eins', null, null, 'drei']);
    expect(fetchMock).toHaveBeenCalledTimes(4);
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

  it('times out only the item that hangs', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async (_url, init) => {
      const text = requestText(init);
      if (text === 'fast') {
        return translationResponse('schnell');
      }
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const pending = requestToolSummaryTranslations({
      ...INPUT,
      texts: ['slow', 'fast'],
    });
    await vi.advanceTimersByTimeAsync(TOOL_SUMMARY_TRANSLATION_TIMEOUT_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toEqual([null, 'schnell']);
  });
});
