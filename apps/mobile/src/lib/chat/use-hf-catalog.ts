import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import * as Device from 'expo-device';
import { Paths } from 'expo-file-system';
import { useEffect, useMemo, useState } from 'react';

import { hfGet, retryHfQuery } from './hf-request';
import {
  loadSmallestDownloads,
  seedSmallestDownloadCache,
  smallestDownloadKey,
} from './hf-smallest-batch';
import { type DeviceBudget, maxParametersFor } from './device-fit';
import { useGgufIsDownloading, useGgufModelRecords } from './gguf-models';
import {
  type HfListedModel,
  hfListUrl,
  type HfModelDetail,
  type HfModelPage,
  hfRepoInfo,
  hfRepoUrl,
  hfTreeUrl,
  readModelDetail,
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
    queryFn: async ({ signal }): Promise<HfModelDetail> => {
      const repo = await hfGet(hfRepoUrl(id), signal);
      const info = hfRepoInfo.parse(repo.body);
      const tree = await hfGet(hfTreeUrl(info.id, info.sha), signal);
      const detail = readModelDetail(info, tree.body);
      seedSmallestDownloadCache(info.id, tree.body, info.gguf?.total);
      seedSmallestDownloadCache(info.id, tree.body, undefined);
      return detail;
    },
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
export function useHfSmallestDownloads(
  models: readonly HfListedModel[],
  options: { readonly enabled?: boolean; readonly scope?: string } = {}
): ReadonlyMap<string, number | undefined> {
  const enabled = options.enabled ?? true;
  const { scope } = options;
  const [sizes, setSizes] = useState<Map<string, number | undefined>>(() => new Map());

  useEffect(() => {
    const current = new Set(models.map(model => smallestDownloadKey(model.id, model.parameters)));
    setSizes(previous => {
      if (previous.size === 0 || [...previous.keys()].every(key => current.has(key))) {
        return previous;
      }
      return new Map([...previous].filter(([key]) => current.has(key)));
    });
    if (!enabled || models.length === 0) {
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    const publish = (key: string, value: number | undefined): void => {
      if (!active || !current.has(key)) {
        return;
      }
      setSizes(previous => {
        if (previous.has(key) && previous.get(key) === value) {
          return previous;
        }
        return new Map([...previous.entries(), [key, value] as const]);
      });
    };
    void loadSmallestDownloads(models, { signal: controller.signal, onResult: publish });
    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, models, scope]);

  return sizes;
}
