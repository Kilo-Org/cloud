/* eslint-disable sort-keys -- each context mirrors the executor's documented fields */
import { ORGANIZATION_ID_HEADER } from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '@/src/shared/kilo-api-url';
import {
  createWebSearchExecutor,
  executeWebSearchToolCall,
  MAX_SEARCHES_PER_TURN,
} from './agent-web-search-tool-runtime';

vi.mock('@kilocode/uts-contracts', async importOriginal => ({
  ...(await importOriginal<typeof UtsContracts>()),
  ORGANIZATION_ID_HEADER: 'x-test-organization-id',
}));

const webSearchCall = (query?: string) => (query === undefined ? {} : { query });

const jsonResponse = (status: number, body: unknown): Response => Response.json(body, { status });

const context = (fetchMock: FetchLike) => ({
  apiBaseUrl: 'https://app.kilo.ai',
  fetch: fetchMock,
  organizationId: 'org-1',
  getToken: () => Promise.resolve('token-1'),
});

describe('web search tool runtime', () => {
  it('posts the query to the Exa proxy and returns compact results', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      jsonResponse(200, {
        costDollars: { total: 0.005 },
        results: [
          {
            publishedDate: '2020-01-01',
            text: 'The Eiffel Tower was completed in 1889.',
            title: 'Eiffel Tower',
            url: 'https://example.org/eiffel',
          },
        ],
      })
    );

    const result = await executeWebSearchToolCall(webSearchCall('eiffel tower'), {
      ...context(fetchMock),
    });

    expect(result).toStrictEqual({
      ok: true,
      value: {
        results: [
          {
            publishedDate: '2020-01-01',
            text: 'The Eiffel Tower was completed in 1889.',
            title: 'Eiffel Tower',
            url: 'https://example.org/eiffel',
          },
        ],
      },
    });
    expect(fetchMock).toHaveBeenCalledWith('https://app.kilo.ai/api/exa/search', {
      body: JSON.stringify({
        contents: { text: { maxCharacters: 1200 } },
        numResults: 5,
        query: 'eiffel tower',
      }),
      headers: {
        Authorization: 'Bearer token-1',
        'Content-Type': 'application/json',
        [ORGANIZATION_ID_HEADER]: 'org-1',
      },
      method: 'POST',
    });
  });

  it('accepts nullable result fields and omits them from the compact output', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      jsonResponse(200, {
        results: [
          {
            publishedDate: null,
            text: null,
            title: null,
            url: 'https://example.org/nullable',
          },
          {
            publishedDate: '2020-01-01',
            text: 'ok',
            title: '',
            url: 'https://example.org/empty-title',
          },
        ],
      })
    );

    const result = await executeWebSearchToolCall(webSearchCall('nullable'), {
      ...context(fetchMock),
    });

    expect(result).toStrictEqual({
      ok: true,
      value: {
        results: [
          { url: 'https://example.org/nullable' },
          { publishedDate: '2020-01-01', text: 'ok', url: 'https://example.org/empty-title' },
        ],
      },
    });
  });

  it('requires a query', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const result = await executeWebSearchToolCall(webSearchCall('  '), {
      ...context(fetchMock),
    });
    expect(result).toStrictEqual({ error: 'Search query is required.', ok: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces the backend error message on a non-ok response', async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValue(
        jsonResponse(402, { error: 'Exa free allowance exhausted and no credit balance available' })
      );
    const result = await executeWebSearchToolCall(webSearchCall('anything'), {
      ...context(fetchMock),
    });
    expect(result).toStrictEqual({
      error:
        'Web search failed with status 402. Exa free allowance exhausted and no credit balance available',
      ok: false,
    });
  });

  it('reports an empty result set explicitly', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, { results: [] }));
    const result = await executeWebSearchToolCall(webSearchCall('gibberish'), {
      ...context(fetchMock),
    });
    expect(result).toStrictEqual({
      ok: true,
      value: { message: 'No results found. Try a different query.', results: [] },
    });
  });

  it('rejects an invalid response shape', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, { unexpected: true }));
    const result = await executeWebSearchToolCall(webSearchCall('anything'), {
      ...context(fetchMock),
    });
    expect(result).toStrictEqual({ error: 'Web search returned an invalid response.', ok: false });
  });

  it('returns a tool error on network failure', async () => {
    const fetchMock = vi.fn<FetchLike>().mockRejectedValue(new Error('offline'));
    const result = await executeWebSearchToolCall(webSearchCall('anything'), {
      ...context(fetchMock),
    });
    expect(result).toStrictEqual({ error: 'Web search failed: offline', ok: false });
  });
});

describe('web search executor', () => {
  // A Response body reads once, so every call needs a fresh one.
  const okFetch = () =>
    vi.fn<FetchLike>(() => jsonResponse(200, { results: [{ url: 'https://example.org/a' }] }));

  it('forwards the turn abort signal so a stopped turn does not leave a billable request', async () => {
    const controller = new AbortController();
    const fetchMock = okFetch();
    const runSearch = createWebSearchExecutor({
      ...context(fetchMock),
      signal: controller.signal,
    });

    await runSearch({ query: 'anything' });

    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });

  it('caps how many searches one turn may bill', async () => {
    const fetchMock = okFetch();
    const runSearch = createWebSearchExecutor(context(fetchMock));

    for (let index = 0; index < MAX_SEARCHES_PER_TURN; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- the cap is sequential by definition
      const allowed = await runSearch({ query: `query ${String(index)}` });
      expect(allowed.ok).toBe(true);
    }

    const blocked = await runSearch({ query: 'one too many' });

    expect(blocked.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_SEARCHES_PER_TURN);
  });

  it('reserves quota before awaiting so concurrent searches cannot exceed the turn cap', async () => {
    const resolvers: ((response: Response) => void)[] = [];
    const fetchMock = vi.fn<FetchLike>(
      () =>
        // eslint-disable-next-line promise/avoid-new -- the test holds each search response open to exercise concurrent reservation.
        new Promise<Response>(resolve => {
          resolvers.push(resolve);
        })
    );
    const runSearch = createWebSearchExecutor(context(fetchMock));
    const searches = Array.from({ length: MAX_SEARCHES_PER_TURN + 1 }, (_unused, index) =>
      runSearch({ query: `query ${String(index)}` })
    );

    // Let the reserved calls reach fetch without settling any response.
    for (let flush = 0; flush < 5; flush += 1) {
      // eslint-disable-next-line no-await-in-loop -- flush chained microtasks so every reserved call reaches the network layer.
      await Promise.resolve();
    }

    expect(fetchMock).toHaveBeenCalledTimes(MAX_SEARCHES_PER_TURN);
    expect(resolvers).toHaveLength(MAX_SEARCHES_PER_TURN);

    for (const resolve of resolvers) {
      resolve(jsonResponse(200, { results: [{ url: 'https://example.org/a' }] }));
    }

    const settled = await Promise.all(searches);

    expect(settled.filter(result => result.ok)).toHaveLength(MAX_SEARCHES_PER_TURN);
    expect(settled.at(-1)).toMatchObject({ ok: false });
  });

  it('does not spend quota on an empty query', async () => {
    const fetchMock = okFetch();
    const runSearch = createWebSearchExecutor(context(fetchMock));

    const empty = await runSearch({ query: '   ' });
    expect(empty).toStrictEqual({ error: 'Search query is required.', ok: false });

    for (let index = 0; index < MAX_SEARCHES_PER_TURN; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- fill the turn budget sequentially.
      const allowed = await runSearch({ query: `query ${String(index)}` });
      expect(allowed.ok).toBe(true);
    }

    expect(fetchMock).toHaveBeenCalledTimes(MAX_SEARCHES_PER_TURN);
  });
});
