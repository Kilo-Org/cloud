import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import * as Device from 'expo-device';
import { Paths } from 'expo-file-system';
import { useEffect, useMemo, useRef, useState } from 'react';

import { hfGet, retryHfQuery } from './hf-request';
import {
  createSmallestDownloadBatcher,
  loadHfModelDetail,
  loadSmallestDownloads,
  smallestDownloadKey,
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

/**
 * Free storage is read directly from disk during render. Model and download
 * subscriptions trigger a re-render when a model lands, goes, or a download
 * starts or ends.
 */
export function useDeviceBudget(): DeviceBudget {
  useGgufModelRecords();
  useGgufIsDownloading();
  const freeBytes = Paths.availableDiskSpace;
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
    queryFn: ({ signal }): Promise<HfModelDetail> => loadHfModelDetail(id, signal),
    retry: retryHfQuery,
  });
}

/**
 * A list entry states only a parameter count, which can describe a draft model
 * the repository also holds, so the list judges fit by the smallest real file:
 * files too small for the stated parameters, and auxiliary weights, do not
 * count. A screen loads the whole visible list in one bounded batch; rows read
 * their settled size from the returned map, and `scope` cancels a stale batch
 * when the search or tab changes.
 */
export type HfSmallestDownloadsState = {
  readonly sizes: ReadonlyMap<string, number | undefined>;
  readonly version: number;
};

export function useHfSmallestDownloads(
  models: readonly HfListedModel[],
  options: { readonly enabled?: boolean; readonly scope?: string } = {}
): HfSmallestDownloadsState {
  const enabled = options.enabled ?? true;
  const { scope } = options;
  const sizesRef = useRef(new Map<string, number | undefined>());
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const sizes = sizesRef.current;
    const current = new Set(models.map(model => smallestDownloadKey(model.id, model.parameters)));
    let pruned = false;
    for (const key of sizes.keys()) {
      if (!current.has(key)) {
        sizes.delete(key);
        pruned = true;
      }
    }
    if (pruned) {
      setVersion(previous => previous + 1);
    }
    if (!enabled || models.length === 0) {
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    const batcher = createSmallestDownloadBatcher({
      onCommit: updates => {
        let changed = false;
        for (const [key, value] of updates) {
          if (active && current.has(key) && (!sizes.has(key) || sizes.get(key) !== value)) {
            sizes.set(key, value);
            changed = true;
          }
        }
        if (changed) {
          setVersion(previous => previous + 1);
        }
      },
    });
    void loadSmallestDownloads(models, {
      signal: controller.signal,
      onResult: (key, value) => {
        if (active && current.has(key)) {
          batcher.add(key, value);
        }
      },
    });
    return () => {
      active = false;
      batcher.dispose();
      controller.abort();
    };
  }, [enabled, models, scope]);

  return { sizes: sizesRef.current, version };
}
