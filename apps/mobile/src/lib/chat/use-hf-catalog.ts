import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import * as Device from 'expo-device';
import { Paths } from 'expo-file-system';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { hfGet, retryHfQuery } from './hf-request';
import {
  fetchHfModelDetail,
  recordSmallestDownloadReads,
  resolveSmallestDownloads,
  smallestDownloadCacheRevision,
  subscribeSmallestDownloadCache,
} from './hf-smallest-batch';
import { type DeviceBudget, maxParametersFor } from './device-fit';
import { useGgufIsDownloading, useGgufModelRecords } from './gguf-models';
import {
  type HfListedModel,
  hfListUrl,
  type HfModelDetail,
  type HfModelPage,
  readModelPage,
} from './hf-catalog';

/** Free storage is read again when a model lands, goes, or a download starts or ends. */
export function useDeviceBudget(): DeviceBudget {
  const models = useGgufModelRecords();
  const downloading = useGgufIsDownloading();
  const [freeBytes, setFreeBytes] = useState(() => Paths.availableDiskSpace);
  useEffect(() => {
    setFreeBytes(Paths.availableDiskSpace);
  }, [models, downloading]);
  return useMemo(() => ({ memoryBytes: Device.totalMemory, freeBytes }), [freeBytes]);
}

export function useHfModelSearch(input: {
  readonly search: string;
  readonly fitsOnly: boolean;
  readonly memoryBytes: number | null;
  /** Holds the request until it is needed; the last answer for the same input stays cached. */
  readonly enabled?: boolean;
}) {
  const maxParameters =
    input.fitsOnly && input.memoryBytes !== null ? maxParametersFor(input.memoryBytes) : undefined;
  const firstPage = hfListUrl({ search: input.search, maxParameters });
  return useInfiniteQuery({
    queryKey: ['hf-catalog', 'models', firstPage],
    queryFn: async ({ pageParam, signal }): Promise<HfModelPage> => {
      const { body, link } = await hfGet(pageParam, signal);
      return readModelPage(body, link);
    },
    initialPageParam: firstPage,
    getNextPageParam: page => page.next,
    retry: retryHfQuery,
    enabled: input.enabled ?? true,
  });
}

export function useHfModelDetail(id: string) {
  return useQuery({
    queryKey: ['hf-catalog', 'model', id],
    queryFn: ({ signal }): Promise<HfModelDetail> => fetchHfModelDetail(id, signal),
    retry: retryHfQuery,
  });
}

const EMPTY_SMALLEST = new Map<string, number | undefined>();

/**
 * A list entry states only a parameter count, which can describe a draft model
 * the repository also holds, so the list judges fit by the smallest real file:
 * files too small for the stated parameters, and auxiliary weights, do not
 * count. Exact sizes come from list siblings that carry blob metadata or from
 * a detail load seeded into the cache; a names-only listing stays unjudged
 * until then. The catalog makes no per-row network requests.
 */
export function useHfSmallestDownloads(
  models: readonly HfListedModel[],
  options: { readonly enabled?: boolean; readonly scope?: string } = {}
): ReadonlyMap<string, number | undefined> {
  const enabled = options.enabled ?? true;
  const cacheRevision = useSyncExternalStore(
    subscribeSmallestDownloadCache,
    smallestDownloadCacheRevision,
    smallestDownloadCacheRevision
  );
  const smallest = useMemo(
    () => (enabled ? resolveSmallestDownloads(models, cacheRevision) : EMPTY_SMALLEST),
    [cacheRevision, enabled, models]
  );
  useEffect(() => {
    if (enabled) {
      recordSmallestDownloadReads(models);
    }
  }, [cacheRevision, enabled, models]);

  return smallest;
}
