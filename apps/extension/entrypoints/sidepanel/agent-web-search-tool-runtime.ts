import type { z } from 'zod';
import {
  buildWebSearchProxyRequestBody,
  formatWebSearchProxyResponse,
  WEB_SEARCH_MAX_SEARCHES_PER_QUESTION,
  WEB_SEARCH_PROXY_PATH,
  webSearchProxyErrorSchema,
  webSearchProxyResponseSchema,
} from '@kilocode/app-shared/tool-detail';
import { ORGANIZATION_ID_HEADER } from '@kilocode/uts-contracts';
import type { FetchLike } from '@/src/shared/kilo-api-url';
import type { EvalTabResult } from '@/src/shared/tab-debugger';

interface WebSearchToolCall {
  readonly query?: string | undefined;
}

export interface WebSearchContext {
  readonly apiBaseUrl: string;
  readonly fetch: FetchLike;
  readonly organizationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly getToken: () => Promise<string>;
}

const QUERY_REQUIRED_ERROR = 'Search query is required.';
/** Each search spends the account's allowance, so one turn gets a small budget. */
export const MAX_SEARCHES_PER_TURN = WEB_SEARCH_MAX_SEARCHES_PER_QUESTION;

type FetchOutcome =
  | { readonly ok: true; readonly response: Response }
  | { readonly ok: false; readonly reason: string };

const postSearch = async (query: string, context: WebSearchContext): Promise<FetchOutcome> => {
  const token = await context.getToken().catch(() => null);
  if (token === null) {
    return { ok: false, reason: 'your Kilo session could not authorize the search' };
  }
  try {
    const response = await context.fetch(`${context.apiBaseUrl}${WEB_SEARCH_PROXY_PATH}`, {
      body: JSON.stringify(buildWebSearchProxyRequestBody(query)),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(context.organizationId === undefined || context.organizationId === ''
          ? {}
          : { [ORGANIZATION_ID_HEADER]: context.organizationId }),
      },
      method: 'POST',
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    return { ok: true, response };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'network error' };
  }
};

const readJson = async <Value>(
  response: Response,
  schema: z.ZodType<Value>
): Promise<Value | undefined> => {
  try {
    const raw: unknown = await response.json();
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Search the web through the Kilo Exa proxy (`/api/exa/search`). The backend
 * owns auth, the monthly free allowance, and per-request billing; the
 * extension only forwards the user's bearer token. Results come back as
 * compact title/url/snippet records — search results are untrusted data.
 */
export const executeWebSearchToolCall = async (
  toolCall: WebSearchToolCall,
  context: WebSearchContext
): Promise<EvalTabResult> => {
  const query = toolCall.query?.trim();

  if (query === undefined || query === '') {
    return { error: QUERY_REQUIRED_ERROR, ok: false };
  }

  const outcome = await postSearch(query, context);

  if (!outcome.ok) {
    return { error: `Web search failed: ${outcome.reason}`, ok: false };
  }

  const { response } = outcome;

  if (!response.ok) {
    // The proxy explains allowance and balance failures in its error body; pass that through so the model can tell the user why.
    const errorBody = await readJson(response, webSearchProxyErrorSchema);
    const detail = errorBody === undefined ? '' : ` ${errorBody.error}`;
    return {
      error: `Web search failed with status ${String(response.status)}.${detail}`,
      ok: false,
    };
  }

  const parsed = await readJson(response, webSearchProxyResponseSchema);

  if (parsed === undefined) {
    return { error: 'Web search returned an invalid response.', ok: false };
  }

  return {
    ok: true,
    value: formatWebSearchProxyResponse(parsed.results),
  };
};

/**
 * One executor per turn: it carries the turn's abort signal so a stopped turn
 * does not leave a billable search in flight, and it caps how many searches
 * one turn may spend from the account's allowance.
 */
export const createWebSearchExecutor = (
  context: WebSearchContext
): ((toolCall: WebSearchToolCall) => Promise<EvalTabResult>) => {
  let searchCount = 0;

  return async (toolCall: WebSearchToolCall): Promise<EvalTabResult> => {
    if (searchCount >= MAX_SEARCHES_PER_TURN) {
      return {
        error: `Web search limit reached for this turn (${String(MAX_SEARCHES_PER_TURN)} searches). Answer with what you have, or ask the user to continue.`,
        ok: false,
      };
    }

    const query = toolCall.query?.trim();

    // A rejected argument never reaches the network and bills nothing, so it must not spend the budget.
    if (query === undefined || query === '') {
      return { error: QUERY_REQUIRED_ERROR, ok: false };
    }

    // Reserve synchronously before awaiting network I/O so concurrent searches cannot overspend the turn budget.
    searchCount += 1;
    const result = await executeWebSearchToolCall(toolCall, context);
    return result;
  };
};
