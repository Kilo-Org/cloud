import { ai_gateway_metadata_cache } from '@kilocode/db';
import { eq } from 'drizzle-orm';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { untilAborted } from '@kilocode/web-shared/lib/until-aborted';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
/** Far above every published catalog; it only stops a broken upstream from exhausting memory. */
const MAX_METADATA_BYTES = 64 * 1024 * 1024;

export type MetadataSource<T> = {
  url: string;
  parse: (raw: unknown) => T;
  /** Sent with the live fetch only; a source whose headers carry a secret reads it here. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  timeoutMs?: number;
  /**
   * When set, a 404 means the resource does not exist rather than that the fetch failed: this value
   * stands in for the body, so the absence is parsed and stored like any other response.
   */
  rawWhenNotFound?: unknown;
};

/** A stored-metadata reader: the primary connection, or the read replica when one is configured. */
export type MetadataDb = DrizzleDatabase;

export type MetadataValidators = {
  etag?: string;
  lastModified?: string;
};

export type MetadataFetchResult<T> = {
  raw: unknown;
  data: T;
  validators?: MetadataValidators;
};

export type ConditionalMetadataFetchResult<T> =
  | MetadataFetchResult<T>
  | { notModified: true; validators: MetadataValidators };

export type MetadataFetchOptions = {
  signal?: AbortSignal;
  /**
   * Validators from a previous response. When supplied, matching entries are sent as conditional
   * request headers and a 304 response resolves with `notModified: true` instead of failing.
   */
  validators?: MetadataValidators;
};

function readResponseValidators(response: Response): MetadataValidators {
  const etag = response.headers.get('etag')?.trim();
  const lastModified = response.headers.get('last-modified')?.trim();
  return {
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
  };
}

function hasValidators(validators: MetadataValidators | undefined): boolean {
  return Boolean(validators?.etag || validators?.lastModified);
}

export async function fetchMetadata<T>(
  source: MetadataSource<T>,
  options?: { signal?: AbortSignal; validators?: undefined }
): Promise<MetadataFetchResult<T>>;
export async function fetchMetadata<T>(
  source: MetadataSource<T>,
  options?: MetadataFetchOptions
): Promise<ConditionalMetadataFetchResult<T>>;
export async function fetchMetadata<T>(
  source: MetadataSource<T>,
  options: MetadataFetchOptions = {}
): Promise<ConditionalMetadataFetchResult<T>> {
  const timeout = AbortSignal.timeout(source.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  // The header lookup spends the fetch's own deadline. It is left to finish when that deadline
  // passes, since another request may share the secret read, but no fetch starts after it.
  signal.throwIfAborted();
  const headers = source.headers?.();
  const authorizationHeaders =
    headers instanceof Promise ? await untilAborted(headers, signal) : headers;
  signal.throwIfAborted();
  const conditional = hasValidators(options.validators);
  const conditionalHeaders: Record<string, string> = {};
  if (conditional) {
    if (options.validators?.etag) conditionalHeaders['if-none-match'] = options.validators.etag;
    if (options.validators?.lastModified) {
      conditionalHeaders['if-modified-since'] = options.validators.lastModified;
    }
  }
  const response = await fetch(source.url, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      ...authorizationHeaders,
      ...conditionalHeaders,
    },
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  if (response.status === 304 && conditional) {
    const validators: MetadataValidators = { ...options.validators };
    const responseValidators = readResponseValidators(response);
    if (responseValidators.etag) validators.etag = responseValidators.etag;
    if (responseValidators.lastModified) validators.lastModified = responseValidators.lastModified;
    await response.body?.cancel().catch(() => undefined);
    return { notModified: true, validators };
  }
  if (response.status === 404 && source.rawWhenNotFound !== undefined) {
    const validators = readResponseValidators(response);
    const result = { raw: source.rawWhenNotFound, data: source.parse(source.rawWhenNotFound) };
    await response.body?.cancel().catch(() => undefined);
    return hasValidators(validators) || options.validators !== undefined
      ? { ...result, validators }
      : result;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Fetching ${source.url} failed: ${response.status} ${response.statusText}`);
  }
  if (!response.body) throw new Error(`Fetching ${source.url} failed: empty response`);
  const body = await readBoundedStream(response.body, MAX_METADATA_BYTES);
  if (!body.ok) {
    throw new Error(`Fetching ${source.url} failed: response exceeds ${MAX_METADATA_BYTES} bytes`);
  }
  const raw: unknown = JSON.parse(new TextDecoder().decode(body.bytes));
  const validators = readResponseValidators(response);
  const result = { raw, data: source.parse(raw) };
  return hasValidators(validators) || options.validators !== undefined
    ? { ...result, validators }
    : result;
}

export function assertMinimumCount(url: string, count: number, minimum: number) {
  if (count < minimum) {
    throw new Error(`Suspicious: ${url} returned ${count} entries, fewer than ${minimum}`);
  }
}

/**
 * A stored row is used however old it is. The table exists so that metadata survives an upstream
 * outage, so an out-of-date row must not trigger a live fetch: only a missing or unparseable row
 * does. A row that stops being refreshed because the cron job or its deployment is broken is
 * logged as a warning by the refresh job and flagged on the Gateway admin page, and that failure
 * should be fixed rather than worked around here.
 */
export async function readStoredMetadata<T>(
  source: MetadataSource<T>,
  fromDb: MetadataDb
): Promise<T | null> {
  try {
    const [row] = await fromDb
      .select({ data: ai_gateway_metadata_cache.data })
      .from(ai_gateway_metadata_cache)
      .where(eq(ai_gateway_metadata_cache.url, source.url))
      .limit(1);
    return row ? source.parse(row.data) : null;
  } catch (error) {
    warnExceptInTest(`[metadata-cache] stored ${source.url} is unusable`, error);
    return null;
  }
}

export async function getMetadata<T>(
  source: MetadataSource<T>,
  fromDb: MetadataDb,
  fetchFallback: () => Promise<T> = async () => (await fetchMetadata(source)).data
): Promise<T> {
  return (await readStoredMetadata(source, fromDb)) ?? (await fetchFallback());
}

export function createCachedMetadataReader<T>(
  source: MetadataSource<T>,
  options: { fromDb: MetadataDb; ttlMs: number; fetchFallback?: () => Promise<T> }
) {
  let lastError: unknown = null;
  const create = () =>
    createCachedFetch<T | null>(
      () => getMetadata(source, options.fromDb, options.fetchFallback),
      options.ttlMs,
      null,
      {
        name: `metadata-cache ${source.url}`,
        onRefreshFailure: ({ error }) => {
          lastError = error;
        },
      }
    );
  let cached = create();

  return {
    async get(): Promise<T> {
      const value = await cached();
      if (value === null) {
        throw lastError instanceof Error
          ? lastError
          : new Error(`Metadata from ${source.url} is unavailable`);
      }
      return value;
    },
    reset() {
      lastError = null;
      cached = create();
    },
  };
}
