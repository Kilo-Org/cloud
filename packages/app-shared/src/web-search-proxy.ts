import { z } from 'zod';

/**
 * Wire contract for the Kilo Exa web-search proxy (`/api/exa/search`). Both
 * the browser extension and the mobile app talk to this endpoint, so the
 * limits, request payload, response schemas and result formatting live here.
 */

export const WEB_SEARCH_PROXY_PATH = '/api/exa/search';

/** Maximum number of results requested from (and accepted from) the proxy. */
export const WEB_SEARCH_MAX_RESULTS = 5;

/** Maximum snippet length in characters, requested and enforced locally. */
export const WEB_SEARCH_MAX_SNIPPET_CHARS = 1200;

/** Maximum lengths of the result metadata the model sees, enforced locally. */
export const WEB_SEARCH_MAX_URL_CHARS = 2048;
export const WEB_SEARCH_MAX_TITLE_CHARS = 300;
export const WEB_SEARCH_MAX_DATE_CHARS = 64;

/**
 * How many web searches one turn or question may spend. Each search draws on
 * the account's allowance, so both clients stop the model at the same cap.
 */
export const WEB_SEARCH_MAX_SEARCHES_PER_QUESTION = 5;

export const WEB_SEARCH_NO_RESULTS_MESSAGE = 'No results found. Try a different query.';

export const webSearchProxyResultItemSchema = z.object({
  url: z.string(),
  title: z.string().nullish(),
  publishedDate: z.string().nullish(),
  text: z.string().nullish(),
});

export type WebSearchProxyResultItem = z.infer<typeof webSearchProxyResultItemSchema>;

export const webSearchProxyResponseSchema = z.object({
  results: z.array(webSearchProxyResultItemSchema),
});

export const webSearchProxyErrorSchema = z.object({ error: z.string() });

export type WebSearchProxyResult = {
  readonly url: string;
  readonly title?: string;
  readonly publishedDate?: string;
  readonly text?: string;
};

export type WebSearchProxyResponse = {
  readonly results: readonly WebSearchProxyResult[];
  readonly message?: string;
};

export type WebSearchProxyRequestBody = {
  readonly contents: { readonly text: { readonly maxCharacters: number } };
  readonly numResults: number;
  readonly query: string;
};

export const buildWebSearchProxyRequestBody = (query: string): WebSearchProxyRequestBody => ({
  contents: { text: { maxCharacters: WEB_SEARCH_MAX_SNIPPET_CHARS } },
  numResults: WEB_SEARCH_MAX_RESULTS,
  query,
});

/**
 * Normalizes one proxy result into the compact record the model sees. Proxy
 * responses can carry `null` for optional fields, so they are omitted along
 * with empty titles; every string is truncated to its cap.
 */
export const normalizeWebSearchResultEntry = (
  result: WebSearchProxyResultItem
): WebSearchProxyResult => ({
  url: result.url.slice(0, WEB_SEARCH_MAX_URL_CHARS),
  ...(result.title !== undefined && result.title !== null && result.title !== ''
    ? { title: result.title.slice(0, WEB_SEARCH_MAX_TITLE_CHARS) }
    : {}),
  ...(result.publishedDate === undefined || result.publishedDate === null
    ? {}
    : { publishedDate: result.publishedDate.slice(0, WEB_SEARCH_MAX_DATE_CHARS) }),
  ...(result.text === undefined || result.text === null
    ? {}
    : { text: result.text.slice(0, WEB_SEARCH_MAX_SNIPPET_CHARS) }),
});

/** Caps, normalizes and formats parsed proxy results for the model. */
export const formatWebSearchProxyResponse = (
  results: readonly WebSearchProxyResultItem[]
): WebSearchProxyResponse => {
  const normalized = results.slice(0, WEB_SEARCH_MAX_RESULTS).map(normalizeWebSearchResultEntry);
  return normalized.length === 0
    ? { message: WEB_SEARCH_NO_RESULTS_MESSAGE, results: [] }
    : { results: normalized };
};
