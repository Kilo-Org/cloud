import type {
  ByokPrivateProviderConnection,
  ByokPrivateProviderCredentials,
} from '@kilocode/db/schema-types';
import { getByokPrivateProviderModelsUrl } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';
import type { ImportedByokPrivateModel } from '@/lib/byok/types';
import {
  ANTHROPIC_VERSION,
  resolveByokPrivateProviderUpstreamAuth,
  type ByokPrivateProviderUpstreamAuth,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/direct-provider';
import {
  MAX_LISTED_MODELS,
  field,
  isJsonObject,
  modelEntries,
  parseByokPrivateProviderModelsResponse,
} from '@/lib/byok/private-provider-models';
import {
  privateProviderBaseUrlChanged,
  privateProviderUrlPathIsUnsafeRelativeTo,
} from '@/lib/byok/private-provider-origin';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { signBedrockRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/aws-bedrock-signing';
import {
  findUpstreamUrlViolation,
  isUpstreamUrlPolicyEnforced,
  type UpstreamUrlViolation,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-url-policy';
import {
  fetchWithUpstreamUrlPolicy,
  UpstreamUrlPolicyError,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-policy-fetch';

const REQUEST_TIMEOUT_MS = 15_000;
/** Bounds a model import that follows pages; each request is still limited to `REQUEST_TIMEOUT_MS`. */
const MODEL_LIST_BUDGET_MS = 30_000;
const MAX_MODEL_PAGES = 10;
/** Pages are not requested once less of the budget than this is left. */
const MIN_PAGE_TIMEOUT_MS = 1_000;
/** The page size asked for once an Anthropic-style list says there are more pages. */
const MODEL_PAGE_SIZE = 1_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/** A failure whose message is safe to show to the organization member who configured the private provider. */
export class ByokPrivateProviderRequestError extends Error {}

const URL_POLICY_MESSAGES = {
  invalid_url: 'The private provider URL is not a valid URL.',
  non_https: 'The private provider URL must use HTTPS.',
  non_public_host: 'The private provider URL must point to a public host.',
  non_public_address: 'The private provider URL host resolves to a non-public address.',
  dns_lookup_failed:
    'The private provider host could not be resolved. Check the URL and try again.',
  redirect:
    'The private provider responded with a redirect, which is not followed. Use the final URL.',
} as const satisfies Record<UpstreamUrlViolation | 'redirect', string>;

/** Why `baseUrl` may not be used for a private provider. */
export async function findByokPrivateProviderBaseUrlViolation(
  baseUrl: string
): Promise<string | null> {
  if (!isUpstreamUrlPolicyEnforced()) return null;
  const decision = await findUpstreamUrlViolation(baseUrl);
  return decision.allowed ? null : URL_POLICY_MESSAGES[decision.violation];
}

/** Headers that authorize the request as gateway requests to the private provider do. */
async function authorizedHeaders({
  url,
  method,
  body,
  auth,
  extraHeaders,
}: {
  url: string;
  method: string;
  body: string;
  auth: ByokPrivateProviderUpstreamAuth;
  extraHeaders: Record<string, string>;
}): Promise<Headers> {
  const headers = new Headers({ accept: 'application/json' });
  if (body) headers.set('content-type', 'application/json');
  // Checked first: `Headers` repeats an invalid value in its error, which callers log.
  if (auth.apiKeyHeader === 'x-api-key') {
    headers.set('x-api-key', providerApiKeyHeaderValue(auth.apiKey, 'raw'));
    headers.set('anthropic-version', ANTHROPIC_VERSION);
  } else if (!auth.awsBedrock) {
    headers.set('authorization', providerApiKeyHeaderValue(auth.apiKey, 'bearer'));
  }
  for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
  if (!auth.awsBedrock) return headers;
  return signBedrockRequest({ url, method, headers, body, credentials: auth.awsBedrock });
}

async function readTextWithLimit(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ByokPrivateProviderRequestError('The private provider response is too large.');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export type ByokPrivateProviderResponse = {
  status: number;
  ok: boolean;
  text: string;
};

/**
 * Sends one request to an organization's private provider with its authentication
 * (`resolveByokPrivateProviderUpstreamAuth`), under the upstream URL policy
 * (`fetchWithUpstreamUrlPolicy`). The response is capped.
 */
export async function fetchByokPrivateProvider({
  url,
  method,
  body = '',
  auth,
  headers: extraHeaders = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  signal,
}: {
  url: string;
  method: 'GET' | 'POST';
  body?: string;
  auth: ByokPrivateProviderUpstreamAuth;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ByokPrivateProviderResponse> {
  const headers = await authorizedHeaders({ url, method, body, auth, extraHeaders });
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

  try {
    const response = await fetchWithUpstreamUrlPolicy(url, {
      method,
      headers,
      body: body || undefined,
      signal: requestSignal,
    });
    return {
      status: response.status,
      ok: response.ok,
      text: await readTextWithLimit(response),
    };
  } catch (error) {
    if (error instanceof UpstreamUrlPolicyError) {
      throw new ByokPrivateProviderRequestError(URL_POLICY_MESSAGES[error.rejection]);
    }
    if (error instanceof ByokPrivateProviderRequestError) throw error;
    if (signal?.aborted) throw error;
    if (timeoutSignal.aborted) {
      throw new ByokPrivateProviderRequestError(
        `The private provider did not respond within ${Math.ceil(timeoutMs / 1000)} seconds.`
      );
    }
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new ByokPrivateProviderRequestError(
        `The private provider did not respond within ${Math.ceil(timeoutMs / 1000)} seconds.`
      );
    }
    throw new ByokPrivateProviderRequestError('The private provider could not be reached.');
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function stringField(value: unknown, ...path: string[]): string | undefined {
  const current = field(value, ...path);
  return typeof current === 'string' && current.trim() !== '' ? current.trim() : undefined;
}

/**
 * Where the page after `page` is, if the response says there is one: Anthropic's `has_more` with
 * `last_id` (`?after_id=`), or a `next` link. `null` means this is the last page; `undefined`
 * means there is another page that cannot be followed. A link must stay within the origin and
 * normalized path prefix of the model list, because every request carries the credentials.
 */
function nextModelsPageUrl({
  page,
  currentUrl,
  modelsUrl,
}: {
  page: unknown;
  currentUrl: string;
  modelsUrl: string;
}): string | null | undefined {
  const link =
    stringField(page, 'next') ??
    stringField(page, 'next_page_url') ??
    stringField(page, 'links', 'next');
  if (link) {
    if (privateProviderUrlPathIsUnsafeRelativeTo(link, modelsUrl)) return undefined;
    try {
      const url = new URL(link, currentUrl);
      return privateProviderBaseUrlChanged(modelsUrl, url.href) ? undefined : url.href;
    } catch {
      return undefined;
    }
  }
  if (!isJsonObject(page) || page.has_more !== true) return null;
  const lastId = stringField(page, 'last_id');
  if (!lastId) return undefined;
  // Appended as text, so the base URL's own query is sent as it was entered.
  const pageQuery = new URLSearchParams({ after_id: lastId, limit: String(MODEL_PAGE_SIZE) });
  return `${modelsUrl}${modelsUrl.includes('?') ? '&' : '?'}${pageQuery}`;
}

/**
 * The models the private provider lists at `getByokPrivateProviderModelsUrl`, following
 * pagination within a bounded number of pages, models and time. `truncated` is set when the list
 * is known or likely to hold more models than were read. Amazon Bedrock lists the models of its
 * mantle Chat Completions endpoint, which they are imported on.
 */
export async function fetchByokPrivateProviderModels({
  connection,
  credentials,
}: {
  connection: ByokPrivateProviderConnection;
  credentials: ByokPrivateProviderCredentials;
}): Promise<{ models: ImportedByokPrivateModel[]; truncated: boolean }> {
  const modelsUrl = getByokPrivateProviderModelsUrl(connection);
  if (!modelsUrl) {
    throw new ByokPrivateProviderRequestError('This private provider cannot list its models.');
  }
  const auth = await resolveByokPrivateProviderUpstreamAuth(credentials, connection);
  const deadline = Date.now() + MODEL_LIST_BUDGET_MS;
  const entries: unknown[] = [];
  const visited = new Set<string>();
  let truncated = false;
  let url = modelsUrl;

  for (let pageNumber = 1; ; pageNumber++) {
    visited.add(url);
    const isFirstPage = pageNumber === 1;
    let page: unknown;
    try {
      const response = await fetchByokPrivateProvider({
        url,
        method: 'GET',
        auth,
        timeoutMs: Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()),
      });
      if (!response.ok) {
        throw new ByokPrivateProviderRequestError(
          `The private provider could not list its models: ${describeByokPrivateProviderError(response)}`
        );
      }
      page = parseJson(response.text);
      if (page === undefined) {
        throw new ByokPrivateProviderRequestError(
          'The private provider returned a model list that is not JSON.'
        );
      }
    } catch (error) {
      // The first page decides whether the import works; a later failure only cuts the list short.
      if (isFirstPage || !(error instanceof ByokPrivateProviderRequestError)) throw error;
      truncated = true;
      break;
    }
    entries.push(...modelEntries(page));

    const next = nextModelsPageUrl({ page, currentUrl: url, modelsUrl });
    if (next === null) break;
    if (
      next === undefined ||
      visited.has(next) ||
      pageNumber >= MAX_MODEL_PAGES ||
      entries.length >= MAX_LISTED_MODELS ||
      deadline - Date.now() < MIN_PAGE_TIMEOUT_MS
    ) {
      truncated = true;
      break;
    }
    url = next;
  }

  const parsed = parseByokPrivateProviderModelsResponse(entries);
  const models =
    connection.type === 'bedrock'
      ? parsed.map(model => ({ ...model, endpoint: 'mantle-chat' as const }))
      : parsed;
  return { models, truncated: truncated || models.length >= MAX_LISTED_MODELS };
}

const MAX_ERROR_DETAIL_LENGTH = 300;

/**
 * A short, human-readable reason from an upstream error body: the `error.message` of a JSON body,
 * otherwise the beginning of the text.
 */
export function describeByokPrivateProviderError(response: ByokPrivateProviderResponse): string {
  let detail: string | undefined;
  try {
    const json: unknown = JSON.parse(response.text);
    const error = typeof json === 'object' && json !== null && 'error' in json ? json.error : json;
    const message =
      typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && 'message' in error
          ? error.message
          : undefined;
    if (typeof message === 'string') detail = message;
  } catch {
    detail = response.text.trim() || undefined;
  }
  const status = `HTTP ${response.status}`;
  return detail ? `${status}: ${detail.slice(0, MAX_ERROR_DETAIL_LENGTH)}` : status;
}
