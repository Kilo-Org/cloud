import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, TRPCClientError } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import {
  useBuiltinAgentSettings,
  useRemoveRepositorySettingsMutation,
  useSetAutoGitMutation,
  useSetBuiltinAgentsMutation,
  useSetContextAllocationMutation,
  useSetModelContextLimitsMutation,
  useSetRepositorySettingsMutation,
} from './useCloudAgentSettings';

it.each([undefined, 'org-1'])(
  'updates the shared picker cache after saving with organizationId=%s',
  async organizationId => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const returnedAgents = { plan: { disable: true }, ask: { disable: true } };
    const trpcClient = createTRPCClient<RootRouter>({
      links: [
        () => () =>
          observable(observer => {
            observer.next({ result: { data: { success: true, agents: returnedAgents } } });
            observer.complete();
          }),
      ],
    });
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const pickerKey = trpc.cloudAgentSettings.getBuiltinAgents.queryOptions(undefined).queryKey;
    const initialAgents = { plan: { disable: false } };
    queryClient.setQueryData(pickerKey, initialAgents);

    let save: ReturnType<typeof useSetBuiltinAgentsMutation>['mutateAsync'] | undefined;
    let pickerAgents: ReturnType<typeof useBuiltinAgentSettings>['data'];
    function Settings() {
      pickerAgents = useBuiltinAgentSettings().data;
      save = useSetBuiltinAgentsMutation(organizationId).mutateAsync;
      return null;
    }
    const element = createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Settings) })
    );

    try {
      renderToStaticMarkup(element);
      expect(pickerAgents).toEqual(initialAgents);
      if (!save) throw new Error('Built-in agent mutation was not registered');

      await save({ agents: { plan: { disable: true } } });

      expect(queryClient.getQueryData(pickerKey)).toEqual(returnedAgents);
      renderToStaticMarkup(element);
      expect(pickerAgents).toEqual(returnedAgents);
    } finally {
      queryClient.clear();
    }
  }
);

it.each([
  ['setContextAllocation', undefined],
  ['setContextAllocation', '00000000-0000-4000-8000-000000000001'],
  ['setRepositorySettings', undefined],
  ['setRepositorySettings', '00000000-0000-4000-8000-000000000001'],
  ['removeRepositorySettings', undefined],
  ['removeRepositorySettings', '00000000-0000-4000-8000-000000000001'],
] as const)(
  'invalidates sandbox selection options after %s with organizationId=%s',
  async (mutationName, organizationId) => {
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
    const sandboxKey =
      organizationId !== undefined
        ? trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryKey({
            organizationId,
          })
        : trpc.cloudAgentNext.getSandboxSelectionOptions.queryKey();
    const settingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId });
    const bindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId });
    queryClient.setQueryData(sandboxKey, {} as never);
    queryClient.setQueryData(settingsKey, {} as never);
    queryClient.setQueryData(bindingsKey, []);

    let run: (() => Promise<unknown>) | undefined;
    function Settings() {
      const setContextAllocation = useSetContextAllocationMutation(organizationId);
      const setRepositorySettings = useSetRepositorySettingsMutation(organizationId);
      const removeRepositorySettings = useRemoveRepositorySettingsMutation(organizationId);
      run = () => {
        if (mutationName === 'setContextAllocation') {
          return setContextAllocation.mutateAsync({
            organizationId,
            allocation: 'aws-ec2-4g',
          });
        }
        if (mutationName === 'setRepositorySettings') {
          return setRepositorySettings.mutateAsync({
            organizationId,
            repoFullName: 'owner/repo',
            platform: 'github',
            profileId: null,
            allocation: null,
          });
        }
        return removeRepositorySettings.mutateAsync({
          organizationId,
          repoFullName: 'owner/repo',
          platform: 'github',
        });
      };
      return null;
    }
    const element = createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Settings) })
    );

    try {
      renderToStaticMarkup(element);
      if (!run) throw new Error('Sandbox settings mutation was not registered');

      await run();

      for (const key of [sandboxKey, settingsKey, bindingsKey]) {
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      }
    } finally {
      queryClient.clear();
    }
  }
);

it.each([
  ['builtinAgents', undefined],
  ['builtinAgents', '00000000-0000-4000-8000-000000000001'],
  ['modelContextLimits', undefined],
  ['modelContextLimits', '00000000-0000-4000-8000-000000000001'],
] as const)(
  'writes the picker cache once and invalidates each settings key once after %s with organizationId=%s',
  async (kind, organizationId) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const returnedAgents = { plan: { disable: true } };
    const returnedLimits = { 'model-1': 200_000 };
    const trpcClient = createTRPCClient<RootRouter>({
      links: [
        () => () =>
          observable(observer => {
            observer.next({
              result: {
                data: { success: true, agents: returnedAgents, limits: returnedLimits },
              },
            });
            observer.complete();
          }),
      ],
    });
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const pickerKey =
      kind === 'builtinAgents'
        ? trpc.cloudAgentSettings.getBuiltinAgents.queryKey()
        : trpc.cloudAgentSettings.getModelContextLimits.queryKey();
    const updatedPicker = kind === 'builtinAgents' ? returnedAgents : returnedLimits;
    queryClient.setQueryData(trpc.cloudAgentSettings.get.queryKey({ organizationId }), {} as never);
    queryClient.setQueryData(
      trpc.agentProfiles.listRepoBindings.queryKey({ organizationId }),
      [] as never
    );
    queryClient.setQueryData(
      organizationId === undefined
        ? trpc.cloudAgentNext.getSandboxSelectionOptions.queryKey()
        : trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryKey({ organizationId }),
      {} as never
    );
    queryClient.setQueryData(pickerKey, {} as never);

    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const setDataSpy = jest.spyOn(queryClient, 'setQueryData');

    let run: (() => Promise<unknown>) | undefined;
    function Settings() {
      const setBuiltinAgents = useSetBuiltinAgentsMutation(organizationId);
      const setModelContextLimits = useSetModelContextLimitsMutation(organizationId);
      run = () =>
        kind === 'builtinAgents'
          ? setBuiltinAgents.mutateAsync({ agents: { plan: { disable: true } } })
          : setModelContextLimits.mutateAsync({ limits: { 'model-1': 200_000 } });
      return null;
    }
    const element = createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Settings) })
    );

    try {
      renderToStaticMarkup(element);
      if (!run) throw new Error('Personal settings mutation was not registered');

      await run();

      expect(queryClient.getQueryData(pickerKey)).toEqual(updatedPicker);
      expect(setDataSpy).toHaveBeenCalledTimes(1);
      expect(setDataSpy.mock.calls[0]?.[0]).toEqual(pickerKey);

      const currentKeys = [
        trpc.cloudAgentSettings.get.queryKey({ organizationId }),
        trpc.agentProfiles.listRepoBindings.queryKey({ organizationId }),
        organizationId === undefined
          ? trpc.cloudAgentNext.getSandboxSelectionOptions.queryKey()
          : trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryKey({
              organizationId,
            }),
      ];
      const personalKeys = [
        trpc.cloudAgentSettings.get.queryKey({}),
        trpc.agentProfiles.listRepoBindings.queryKey({}),
        trpc.cloudAgentNext.getSandboxSelectionOptions.queryKey(),
      ];
      const expectedKeys =
        organizationId === undefined ? personalKeys : [...currentKeys, ...personalKeys];
      const invalidatedKeys = invalidateSpy.mock.calls.map(call =>
        JSON.stringify(call[0]?.queryKey)
      );

      expect(invalidatedKeys).toHaveLength(expectedKeys.length);
      expect(new Set(invalidatedKeys).size).toBe(expectedKeys.length);
      for (const key of expectedKeys) {
        expect(
          invalidatedKeys.filter(serialized => serialized === JSON.stringify(key))
        ).toHaveLength(1);
      }
    } finally {
      queryClient.clear();
    }
  }
);

it.each([undefined, '00000000-0000-4000-8000-000000000001'])(
  'auto git mutation updates and invalidates each affected settings key once with organizationId=%s',
  async organizationId => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const trpcClient = createTRPCClient<RootRouter>({
      links: [
        () => () =>
          observable(observer => {
            observer.next({ result: { data: { autoCommit: true, autoBranch: false } } });
            observer.complete();
          }),
      ],
    });
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const currentKey = trpc.cloudAgentSettings.get.queryKey({ organizationId });
    const personalKey = trpc.cloudAgentSettings.get.queryKey({});
    const keys = organizationId === undefined ? [personalKey] : [currentKey, personalKey];
    keys.forEach((key, index) =>
      queryClient.setQueryData(key, {
        organizationId: null,
        autoGit: { autoCommit: false, autoBranch: index !== 0 },
      } as never)
    );

    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const setDataSpy = jest.spyOn(queryClient, 'setQueryData');

    let run: ReturnType<typeof useSetAutoGitMutation>['mutateAsync'] | undefined;
    function Settings() {
      run = useSetAutoGitMutation(organizationId).mutateAsync;
      return null;
    }
    const element = createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Settings) })
    );

    try {
      renderToStaticMarkup(element);
      if (!run) throw new Error('Auto git mutation was not registered');

      await run({ autoCommit: true });

      expect(setDataSpy).toHaveBeenCalledTimes(keys.length);
      const invalidatedKeys = invalidateSpy.mock.calls.map(call =>
        JSON.stringify(call[0]?.queryKey)
      );
      expect(invalidatedKeys).toHaveLength(keys.length);
      keys.forEach((key, index) => {
        expect(
          invalidatedKeys.filter(serialized => serialized === JSON.stringify(key))
        ).toHaveLength(1);
        expect(
          setDataSpy.mock.calls.filter(call => JSON.stringify(call[0]) === JSON.stringify(key))
        ).toHaveLength(1);
        expect(
          queryClient.getQueryData<{
            autoGit: { autoCommit: boolean; autoBranch: boolean };
          }>(key)?.autoGit
        ).toEqual({ autoCommit: true, autoBranch: index !== 0 });
      });
    } finally {
      queryClient.clear();
    }
  }
);

it.each([undefined, '00000000-0000-4000-8000-000000000001'])(
  'auto git mutation rollback restores each affected settings key once with organizationId=%s',
  async organizationId => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const trpcClient = createTRPCClient<RootRouter>({
      links: [
        () => () =>
          observable(observer => {
            observer.error(new TRPCClientError<RootRouter>('auto git update failed'));
          }),
      ],
    });
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const currentKey = trpc.cloudAgentSettings.get.queryKey({ organizationId });
    const personalKey = trpc.cloudAgentSettings.get.queryKey({});
    const keys = organizationId === undefined ? [personalKey] : [currentKey, personalKey];
    const initialData = keys.map((_, index) => ({
      organizationId: null,
      autoGit: { autoCommit: false, autoBranch: index !== 0 },
    }));
    keys.forEach((key, index) => queryClient.setQueryData(key, initialData[index] as never));

    const setDataSpy = jest.spyOn(queryClient, 'setQueryData');

    let run: ReturnType<typeof useSetAutoGitMutation>['mutateAsync'] | undefined;
    function Settings() {
      run = useSetAutoGitMutation(organizationId).mutateAsync;
      return null;
    }
    const element = createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Settings) })
    );

    try {
      renderToStaticMarkup(element);
      if (!run) throw new Error('Auto git mutation was not registered');

      await expect(run({ autoCommit: true })).rejects.toThrow('auto git update failed');

      expect(setDataSpy).toHaveBeenCalledTimes(keys.length * 2);
      keys.forEach((key, index) => {
        expect(queryClient.getQueryData(key)).toEqual(initialData[index]);
        expect(
          setDataSpy.mock.calls.filter(call => JSON.stringify(call[0]) === JSON.stringify(key))
        ).toHaveLength(2);
      });
    } finally {
      queryClient.clear();
    }
  }
);
