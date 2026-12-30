import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { jest } from '@jest/globals';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import { useEnvironmentBuildMutations } from './useCloudAgentEnvironments';

it('starts build logs invalidation before awaiting build status invalidation', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => () =>
        observable(observer => {
          observer.next({ result: { data: { success: true } } });
          observer.complete();
        }),
    ],
  });
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const buildStatusKey = trpc.cloudEnvironments.buildStatus.queryKey();
  const buildLogsKey = trpc.cloudEnvironments.buildLogs.queryKey();

  let releaseBuildStatus!: () => void;
  const buildStatusInvalidation = new Promise<void>(resolve => {
    releaseBuildStatus = resolve;
  });
  const invalidatedKeys: unknown[] = [];
  const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries').mockImplementation(options => {
    const key = options?.queryKey;
    invalidatedKeys.push(key);
    if (JSON.stringify(key) === JSON.stringify(buildStatusKey)) {
      return buildStatusInvalidation;
    }
    return Promise.resolve();
  });

  let requestBuild: ReturnType<typeof useEnvironmentBuildMutations>['requestBuild'] | undefined;
  function Builds() {
    requestBuild = useEnvironmentBuildMutations().requestBuild;
    return null;
  }
  const element = createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Builds) })
  );

  try {
    renderToStaticMarkup(element);
    if (!requestBuild) throw new Error('Build mutation was not registered');

    const request = requestBuild({
      environmentId: 'env-1',
      expectedRevision: 1,
    });

    // Let the mutation settle and its onSettled invalidation start.
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(invalidatedKeys).toEqual([buildStatusKey, buildLogsKey]);

    releaseBuildStatus();
    await request;
  } finally {
    releaseBuildStatus();
    invalidateSpy.mockRestore();
    queryClient.clear();
  }
});
