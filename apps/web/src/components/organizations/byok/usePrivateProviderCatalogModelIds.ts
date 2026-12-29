import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { useDebouncedValue } from '@/components/organizations/guardrails/mcp-and-skills/use-debounced-value';

export type PrivateProviderCatalogModelIds = {
  /** The ids that were looked up; an id typed since then is not in it. */
  checked: ReadonlySet<string>;
  /** The checked ids that a catalog-mode private provider serves. */
  served: ReadonlySet<string>;
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 5_000;
const DEBOUNCE_MS = 400;
const RETRY_DELAY_MS = 2_000;
const MAX_RETRY_ATTEMPTS = 3;

let nextQueryInstanceId = 0;

type CacheEntry = { served: boolean; expiresAt: number };

function writeCatalogCache(
  cache: Map<string, CacheEntry>,
  ids: readonly string[],
  servedIds: readonly string[],
  now: number
): void {
  const served = new Set(servedIds);
  for (const id of ids) {
    cache.delete(id);
    cache.set(id, { served: served.has(id), expiresAt: now + CACHE_TTL_MS });
  }
  if (cache.size <= CACHE_MAX_ENTRIES) return;
  for (const [id, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(id);
  }
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function sameKeyPart(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function keyMatchesPrefix(key: readonly unknown[], prefix: readonly unknown[]): boolean {
  if (prefix.length === 0 || key.length < prefix.length) return false;
  return prefix.every((part, index) => sameKeyPart(part, key[index]));
}

function keyMatchesExact(key: readonly unknown[], target: readonly unknown[]): boolean {
  return key.length === target.length && keyMatchesPrefix(key, target);
}

function selectorListPrefix(trpc: ReturnType<typeof useTRPC>): readonly unknown[] | null {
  const models = (trpc as unknown as { models?: { selectorList?: { pathKey?: () => unknown } } })
    .models;
  const pathKey = models?.selectorList?.pathKey;
  if (typeof pathKey !== 'function') return null;
  try {
    const key = pathKey();
    return Array.isArray(key) ? (key as readonly unknown[]) : null;
  } catch {
    return null;
  }
}

/**
 * Which of `modelIds` are Kilo catalog ids that a catalog-mode private provider serves. Null while
 * disabled or loading.
 */
export function usePrivateProviderCatalogModelIds(
  organizationId: string,
  modelIds: string[],
  enabled: boolean
): PrivateProviderCatalogModelIds | null {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const ids = useMemo(
    () => [...new Set(modelIds.map(id => id.trim()).filter(id => id !== ''))].sort(),
    [modelIds]
  );
  const debouncedIds = useDebouncedValue(JSON.stringify(ids), DEBOUNCE_MS);
  const checkedIds = useMemo(() => JSON.parse(debouncedIds) as string[], [debouncedIds]);

  const cacheRef = useRef<Map<string, CacheEntry>>(new Map());
  const scopeRef = useRef({ organizationId, generation: 0 });
  const requestSeqRef = useRef(0);
  const requestedBatchRef = useRef<string | null>(null);
  const retryAttemptRef = useRef(0);
  const instanceIdRef = useRef<number | null>(null);
  if (instanceIdRef.current === null) instanceIdRef.current = ++nextQueryInstanceId;

  if (scopeRef.current.organizationId !== organizationId) {
    scopeRef.current = {
      organizationId,
      generation: scopeRef.current.generation + 1,
    };
    cacheRef.current = new Map();
    requestSeqRef.current += 1;
    requestedBatchRef.current = null;
    retryAttemptRef.current = 0;
  }

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const organizationIdRef = useRef(organizationId);
  organizationIdRef.current = organizationId;

  const [revision, setRevision] = useState(0);

  const pendingIds = useMemo(() => {
    if (!enabled || checkedIds.length === 0) return [];
    const now = Date.now();
    const entries = cacheRef.current;
    return checkedIds.filter(id => {
      const entry = entries.get(id);
      return entry === undefined || entry.expiresAt <= now;
    });
  }, [enabled, checkedIds, organizationId, revision]);

  const result = useMemo<PrivateProviderCatalogModelIds | null>(() => {
    if (!enabled || checkedIds.length === 0) return null;
    const now = Date.now();
    const entries = cacheRef.current;
    const checked = new Set<string>();
    const served = new Set<string>();
    for (const id of checkedIds) {
      const entry = entries.get(id);
      if (entry === undefined || entry.expiresAt <= now) continue;
      checked.add(id);
      if (entry.served) served.add(id);
    }
    return checked.size === 0 ? null : { checked, served };
  }, [enabled, checkedIds, organizationId, revision]);

  const batchOptions = trpc.byok.listPrivateProviderCatalogModelIds.queryOptions({
    organizationId,
    modelIds: pendingIds,
  });
  const stableKeySerialized = JSON.stringify([
    batchOptions.queryKey[0],
    'private-provider-catalog-model-ids',
    organizationId,
    instanceIdRef.current,
  ]);
  const stableKey = useMemo(
    () => JSON.parse(stableKeySerialized) as unknown[],
    [stableKeySerialized]
  );
  const rawQueryFn = batchOptions.queryFn;

  const { refetch } = useQuery({
    queryKey: stableKey,
    enabled: false,
    staleTime: 0,
    gcTime: CACHE_TTL_MS,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async (context: QueryFunctionContext) => {
      if (typeof rawQueryFn !== 'function') {
        throw new Error('Catalog model id query is unavailable');
      }
      const token = ++requestSeqRef.current;
      const generation = scopeRef.current.generation;
      const cache = cacheRef.current;
      const requestedIds = pendingIds;
      if (requestedIds.length === 0) return [];
      const response = (await rawQueryFn({
        ...context,
        queryKey: batchOptions.queryKey,
      } as never)) as string[];
      if (
        token !== requestSeqRef.current ||
        generation !== scopeRef.current.generation ||
        cache !== cacheRef.current ||
        !enabledRef.current ||
        organizationIdRef.current !== organizationId ||
        context.signal?.aborted
      ) {
        return response;
      }
      if (!Array.isArray(response)) {
        throw new Error('Invalid catalog model id response');
      }
      writeCatalogCache(cache, requestedIds, response, Date.now());
      setRevision(value => value + 1);
      return response;
    },
  });

  useEffect(() => {
    if (enabled) return;
    scopeRef.current = {
      organizationId,
      generation: scopeRef.current.generation + 1,
    };
    cacheRef.current = new Map();
    requestSeqRef.current += 1;
    requestedBatchRef.current = null;
    retryAttemptRef.current = 0;
  }, [enabled, organizationId]);

  useEffect(() => {
    if (!enabled || checkedIds.length === 0) return;
    const entries = cacheRef.current;
    const now = Date.now();
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const id of checkedIds) {
      const entry = entries.get(id);
      if (entry && entry.expiresAt > now) {
        nextExpiry = Math.min(nextExpiry, entry.expiresAt);
      }
    }
    if (!Number.isFinite(nextExpiry)) return;
    const timeout = setTimeout(
      () => setRevision(value => value + 1),
      Math.max(0, nextExpiry - now)
    );
    return () => clearTimeout(timeout);
  }, [enabled, checkedIds, organizationId, revision]);

  const catalogPrefix = useMemo(() => stableKey.slice(0, 1), [stableKey]);

  useEffect(() => {
    if (!enabled) return;
    const selectorPrefix = selectorListPrefix(trpc);
    return queryClient.getQueryCache().subscribe(event => {
      if (event.type === 'removed') {
        if (!keyMatchesExact(event.query.queryKey, stableKey)) return;
      } else if (event.type === 'updated') {
        if (event.action.type !== 'invalidate') return;
        const key = event.query.queryKey;
        const matchesCatalog = keyMatchesPrefix(key, catalogPrefix);
        const matchesSelector = selectorPrefix ? keyMatchesPrefix(key, selectorPrefix) : false;
        if (!matchesCatalog && !matchesSelector) return;
      } else {
        return;
      }
      scopeRef.current = {
        organizationId,
        generation: scopeRef.current.generation + 1,
      };
      cacheRef.current = new Map();
      requestSeqRef.current += 1;
      requestedBatchRef.current = null;
      retryAttemptRef.current = 0;
      setRevision(value => value + 1);
    });
  }, [catalogPrefix, enabled, organizationId, queryClient, stableKey, trpc]);

  const pendingKey = pendingIds.join('\n');
  const previousPendingKeyRef = useRef('');
  useEffect(() => {
    if (previousPendingKeyRef.current !== pendingKey) {
      previousPendingKeyRef.current = pendingKey;
      requestSeqRef.current += 1;
      requestedBatchRef.current = null;
      retryAttemptRef.current = 0;
    }
    if (!enabled || pendingIds.length === 0) return;
    if (requestedBatchRef.current === pendingKey) return;
    requestedBatchRef.current = pendingKey;
    let active = true;
    let retryTimeout: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      await queryClient.cancelQueries({ queryKey: stableKey, exact: true });
      if (!active) return;
      let failed = false;
      try {
        const queryResult = await refetch();
        failed = Boolean(queryResult?.error) || queryResult?.status === 'error';
      } catch {
        failed = true;
      }
      if (!active) return;
      if (!failed) {
        retryAttemptRef.current = 0;
        return;
      }
      requestedBatchRef.current = null;
      const attempt = retryAttemptRef.current;
      if (attempt >= MAX_RETRY_ATTEMPTS) return;
      retryAttemptRef.current = attempt + 1;
      retryTimeout = setTimeout(
        () => {
          if (active) setRevision(value => value + 1);
        },
        RETRY_DELAY_MS * 2 ** attempt
      );
    })();
    return () => {
      active = false;
      if (retryTimeout !== undefined) clearTimeout(retryTimeout);
    };
  }, [enabled, pendingIds, pendingKey, queryClient, refetch, stableKey]);

  useEffect(() => {
    return () => {
      scopeRef.current = {
        organizationId: scopeRef.current.organizationId,
        generation: scopeRef.current.generation + 1,
      };
      cacheRef.current = new Map();
      requestSeqRef.current += 1;
      requestedBatchRef.current = null;
      retryAttemptRef.current = 0;
      queryClient.removeQueries({ queryKey: stableKey, exact: true });
    };
  }, [queryClient, stableKey]);

  return result;
}
