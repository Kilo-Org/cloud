import { describe, expect, it } from 'vitest';

import {
  buildWebSearchProxyRequestBody,
  formatWebSearchProxyResponse,
  normalizeWebSearchResultEntry,
  WEB_SEARCH_MAX_RESULTS,
  WEB_SEARCH_MAX_SNIPPET_CHARS,
  WEB_SEARCH_MAX_SEARCHES_PER_QUESTION,
  WEB_SEARCH_NO_RESULTS_MESSAGE,
  WEB_SEARCH_PROXY_PATH,
  webSearchProxyResponseSchema,
  webSearchProxyResultItemSchema,
} from './web-search-proxy';

describe('web search proxy contract', () => {
  it('pins the shared proxy path and limits', () => {
    expect(WEB_SEARCH_PROXY_PATH).toBe('/api/exa/search');
    expect(WEB_SEARCH_MAX_RESULTS).toBe(5);
    expect(WEB_SEARCH_MAX_SNIPPET_CHARS).toBe(1200);
    expect(WEB_SEARCH_MAX_SEARCHES_PER_QUESTION).toBe(5);
  });

  it('builds the existing request payload shape', () => {
    expect(buildWebSearchProxyRequestBody('eiffel tower')).toStrictEqual({
      contents: { text: { maxCharacters: 1200 } },
      numResults: 5,
      query: 'eiffel tower',
    });
  });

  it('accepts null, undefined and string for nullable result fields', () => {
    const withNulls = webSearchProxyResultItemSchema.parse({
      url: 'https://example.org/a',
      title: null,
      publishedDate: null,
      text: null,
    });
    const withStrings = webSearchProxyResultItemSchema.parse({
      url: 'https://example.org/b',
      title: 'B',
      publishedDate: '2024-01-01',
      text: 'text',
    });
    const withUndefined = webSearchProxyResultItemSchema.parse({ url: 'https://example.org/c' });

    expect(withNulls.title).toBeNull();
    expect(withNulls.publishedDate).toBeNull();
    expect(withNulls.text).toBeNull();
    expect(withStrings.title).toBe('B');
    expect(withUndefined.title).toBeUndefined();
    expect(webSearchProxyResponseSchema.safeParse({ results: [withNulls] }).success).toBe(true);
  });

  it('normalizes entries by omitting null, undefined and empty titles and truncating text', () => {
    const longText = 'x'.repeat(WEB_SEARCH_MAX_SNIPPET_CHARS + 50);

    expect(
      normalizeWebSearchResultEntry({
        url: 'https://example.org/a',
        title: null,
        publishedDate: null,
        text: longText,
      })
    ).toStrictEqual({ url: 'https://example.org/a', text: 'x'.repeat(1200) });

    expect(
      normalizeWebSearchResultEntry({
        url: 'https://example.org/b',
        title: '',
        publishedDate: undefined,
        text: undefined,
      })
    ).toStrictEqual({ url: 'https://example.org/b' });

    expect(
      normalizeWebSearchResultEntry({
        url: 'https://example.org/c',
        title: 'C',
        publishedDate: '2024-01-01',
        text: 'short',
      })
    ).toStrictEqual({
      url: 'https://example.org/c',
      title: 'C',
      publishedDate: '2024-01-01',
      text: 'short',
    });
  });

  it('caps the metadata of a result', () => {
    const long = 'x'.repeat(10_000);
    const entry = normalizeWebSearchResultEntry({
      url: `https://example.org/${long}`,
      title: long,
      publishedDate: long,
    });
    expect(entry.url).toHaveLength(2048);
    expect(entry.title).toHaveLength(300);
    expect(entry.publishedDate).toHaveLength(64);
  });

  it('caps results and formats an empty result set explicitly', () => {
    const results = Array.from({ length: 8 }, (_, index) => ({
      url: `https://example.org/${String(index)}`,
    }));

    expect(formatWebSearchProxyResponse(results).results).toHaveLength(5);
    expect(formatWebSearchProxyResponse([])).toStrictEqual({
      message: WEB_SEARCH_NO_RESULTS_MESSAGE,
      results: [],
    });
  });
});
