import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import * as Device from 'expo-device';
import { Paths } from 'expo-file-system';
import { useEffect, useState } from 'react';

import { hfGet, retryHfQuery } from './hf-request';
import {
  cachedSmallestDownload,
  seedSmallestDownloadCache,
  smallestDownloadKey,
  subscribeSmallestDownloads,
} from './hf-smallest-batch';
import { type DeviceBudget, maxParametersFor } from './device-fit';
import { useGgufModels } from './gguf-models';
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
  siblingsHaveBlobMetadata,
} from './hf-catalog';

/** Free storage is read again when a model lands, goes, or a download starts or ends. */
export function useDeviceBudget(): DeviceBudget {
  const { models, download } = useGgufModels();
  const downloading = download !== null;
  const [freeBytes, setFreeBytes] = useState(() => Paths.availableDiskSpace);
  useEffect(() => {
    setFreeBytes(Paths.availableDiskSpace);
  }, [models, downloading]);
  return { memoryBytes: Device.totalMemory, freeBytes };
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

/** Loads a repository's detail and quantizations in one request when siblings carry blobs. */
export async function fetchHfModelDetail(id: string, signal: AbortSignal): Promise<HfModelDetail> {
  const repo = await hfGet(hfRepoUrl(id), signal);
  const info = hfRepoInfo.parse(repo.body);
  let tree = info.siblings;
  if (!siblingsHaveBlobMetadata(tree)) {
    const fallback = await hfGet(hfTreeUrl(info.id, info.sha), signal);
    tree = fallback.body as typeof info.siblings;
  }
  const detail = readModelDetail(info, tree);
  seedSmallestDownloadCache(info.id, tree, info.gguf?.total);
  seedSmallestDownloadCache(info.id, tree, undefined);
  return detail;
}

export function useHfModelDetail(id: string) {
  return useQuery({
    queryKey: ['hf-catalog', 'model', id],
    queryFn: ({ signal }): Promise<HfModelDetail> => fetchHfModelDetail(id, signal),
    retry: retryHfQuery,
  });
}

/**
 * A list entry states only a parameter count, which can describe a draft model
 * the repository also holds, so the list judges fit by the last known smallest
 * file: files too small for the stated parameters, and auxiliary weights, do
 * not count. Rows read their size synchronously from the list-derived estimate,
 * replaced by an exact cached answer once a detail query has seeded it.
 */
export function useHfSmallestDownloads(
  models: readonly HfListedModel[],
  options: { readonly enabled?: boolean; readonly scope?: string } = {}
): ReadonlyMap<string, number | undefined> {
  const enabled = options.enabled ?? true;
  const [, setVersion] = useState(0);

  useEffect(
    () =>
      subscribeSmallestDownloads(() => {
        setVersion(value => value + 1);
      }),
    []
  );

  const sizes = new Map<string, number | undefined>();
  if (!enabled) {
    return sizes;
  }
  for (const model of models) {
    const key = smallestDownloadKey(model.id, model.parameters);
    const cached = cachedSmallestDownload(model.id, model.parameters);
    sizes.set(key, cached.hit ? cached.value : model.smallestBytes);
  }
  return sizes;
}
