import {
  fetchMetadata,
  readStoredMetadata,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { FAILURE_BACKOFF_MS } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { OPENAI_CHATGPT_API_URL, readOpenAiChatGptPartnerKey } from './upstream';

/**
 * Which models the partner project can actually serve.
 *
 * The gateway addresses OpenAI models as `openai/<id>`, and the delegated route
 * sends the bare `<id>` to the delegated upstream. Not every id the catalog
 * lists is served there. A `-pro` slug such as `openai/gpt-5.6-luna-pro` is a
 * reasoning mode on the base model, not an API model id, and the plain API
 * answers it with `404 The model does not exist or you do not have access to
 * it`. Routing one of those to the delegated upstream fails the request instead
 * of leaving it on its existing route, so eligibility asks the project for the
 * served list first.
 *
 * The lookup uses the same base URL as the inference request, so a stub or an
 * alternate host answers both.
 */
const MODELS_URL = `${OPENAI_CHATGPT_API_URL}/models`;

/** How long a fetched list is reused. Model access changes slowly. */
const CACHE_TTL_SECONDS = 60 * 60;
const CACHE_TTL_MS = CACHE_TTL_SECONDS * 1000;

/** A slow list must not hold up a request. */
const REQUEST_TIMEOUT_MS = 2_000;

// This unit hand-rolls the cache instead of using `createCachedFetch` on
// purpose: that helper serves the last-known-good value after a failed
// refresh, while this lookup must report unknown on failure and never serve an
// expired list. Only the failure-window length is shared: `FAILURE_BACKOFF_MS`
// keeps the "a failure is remembered for a short window" contract with the
// other cached fetchers.
let cachedModelIds: Set<string> | null = null;
let cacheExpiresAt = 0;
let failureExpiresAt = 0;
let inFlight: Promise<Set<string> | null> | null = null;

/**
 * `Array.isArray` narrows to `any[]`, which would make every element read unsafe; this guard keeps
 * the elements `unknown` so each one is narrowed where it is read.
 */
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/**
 * The served ids in a `/models` body, or null when the body carries no usable
 * list. A 200 whose shape is unrecognizable — an error envelope, a proxy stub, a
 * body without `data` — is a failed lookup, not an empty catalog: caching it as
 * an empty set would hide every model, and with it the delegated route, for the
 * whole `CACHE_TTL_SECONDS`. Entries without a string id are skipped, so a
 * partially readable list still answers for the ids it did list.
 */
function readServedModelIds(body: unknown): Set<string> | null {
  if (typeof body !== 'object' || body === null || !('data' in body)) return null;
  const { data } = body;
  if (!isUnknownArray(data) || data.length === 0) return null;

  const ids: string[] = [];
  for (const entry of data) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      'id' in entry &&
      typeof entry.id === 'string'
    ) {
      ids.push(entry.id);
    }
  }
  return ids.length === 0 ? null : new Set(ids);
}

function parseServedModelIds(body: unknown): Set<string> {
  const ids = readServedModelIds(body);
  if (!ids) throw new Error('OpenAI /models response has no usable model list');
  return ids;
}

/**
 * The metadata-cache cron refreshes this source and `isOpenAiModelServed` reads
 * its stored row and refetches it on the request path. The descriptor is shared,
 * so it keeps `fetchMetadata`'s own batch timeout; the request path passes its
 * shorter `REQUEST_TIMEOUT_MS` deadline per call, and `AbortSignal.any` keeps
 * whichever bound is tighter.
 */
export const openAiServedModelsMetadataSource: MetadataSource<Set<string>> = {
  url: MODELS_URL,
  // The same trimmed read the gate uses, so a whitespace-padded value cannot
  // pass the gate and then be sent as a broken bearer credential.
  headers: async () => ({
    authorization: providerApiKeyHeaderValue((await readOpenAiChatGptPartnerKey()) ?? '', 'bearer'),
  }),
  parse: parseServedModelIds,
};

async function fetchServedModelIds(partnerKey: string): Promise<Set<string> | null> {
  const stored = await readStoredMetadata(openAiServedModelsMetadataSource, readDb);
  if (stored) return stored;

  try {
    // Use the key the caller already resolved instead of reading the secret
    // store again for the live fetch headers.
    const source: MetadataSource<Set<string>> = {
      ...openAiServedModelsMetadataSource,
      headers: () => ({
        authorization: providerApiKeyHeaderValue(partnerKey, 'bearer'),
      }),
    };
    return (
      await fetchMetadata(source, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    ).data;
  } catch {
    return null;
  }
}

/**
 * True when the partner project can serve `modelId`.
 *
 * A missing key, a failed request, a 200 without a usable list, or an unreadable
 * body returns true: a transient problem must not hide the route, and the
 * upstream then answers exactly as it does today. A failure is remembered for
 * `FAILURE_BACKOFF_MS` so a burst of eligible requests does not each pay the lookup
 * and its timeout, so a bad answer costs the short window and never the hour a
 * good list is reused for. Each lookup reads the list the metadata cache refresh
 * stored, and refetches the same descriptor through `fetchMetadata` under
 * `REQUEST_TIMEOUT_MS` only when no usable row exists; the metadata cache is the
 * only request path.
 */
export async function isOpenAiModelServed(
  modelId: string,
  partnerKey?: string | null
): Promise<boolean> {
  return (await lookupOpenAiModelSupport(modelId, partnerKey)) ?? true;
}

/**
 * Null means the list is unavailable. A billing decision must distinguish that from a match.
 * Pass an already-resolved `partnerKey` to avoid reading the partner secret again.
 */
export async function lookupOpenAiModelSupport(
  modelId: string,
  partnerKey?: string | null
): Promise<boolean | null> {
  const key =
    partnerKey === undefined ? await readOpenAiChatGptPartnerKey() : partnerKey?.trim() || null;
  if (key === null) return null;

  if (!cachedModelIds || Date.now() >= cacheExpiresAt) {
    if (Date.now() < failureExpiresAt) return null;

    inFlight ??= fetchServedModelIds(key)
      .then(ids => {
        if (ids) {
          cachedModelIds = ids;
          cacheExpiresAt = Date.now() + CACHE_TTL_MS;
          failureExpiresAt = 0;
        } else {
          failureExpiresAt = Date.now() + FAILURE_BACKOFF_MS;
        }
        return ids;
      })
      .finally(() => {
        inFlight = null;
      });

    return (await inFlight)?.has(modelId) ?? null;
  }

  return cachedModelIds.has(modelId);
}

/** Drops the cached list. Tests call this between cases. */
export function resetServedModelIdsCache(): void {
  cachedModelIds = null;
  cacheExpiresAt = 0;
  failureExpiresAt = 0;
  inFlight = null;
}
