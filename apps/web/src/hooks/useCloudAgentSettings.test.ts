import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TRPCClientError, createTRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import {
  useBuiltinAgentSettings,
  useRemoveRepositorySettingsMutation,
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

it('optimistically updates both settings caches and keeps saved limits in both settings caches', async () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const currentSettings = {
    canManage: true,
    modelContextLimits: { 'example/old': 1000 },
    autoGit: { autoCommit: true, autoBranch: false },
  };
  const personalSettings = {
    canManage: false,
    modelContextLimits: { 'example/personal-old': 2000 },
    autoGit: { autoCommit: false, autoBranch: true },
  };
  const submitted = { 'example/model': 20_000 };
  const normalized = { 'example/model': 18_000 };
  let release!: () => void;
  const pending = new Promise<void>(resolve => {
    release = resolve;
  });
  const trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => () =>
        observable(observer => {
          void pending.then(() => {
            observer.next({ result: { data: { success: true, limits: normalized } } });
            observer.complete();
          });
        }),
    ],
  });
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const currentKey = trpc.cloudAgentSettings.get.queryKey({ organizationId });
  const personalKey = trpc.cloudAgentSettings.get.queryKey({});
  const limitsKey = trpc.cloudAgentSettings.getModelContextLimits.queryKey();
  const bindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId });
  const sandboxKey = trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryKey({
    organizationId,
  });
  queryClient.setQueryData(currentKey, currentSettings as never);
  queryClient.setQueryData(personalKey, personalSettings as never);
  queryClient.setQueryData(limitsKey, { 'example/old': 1000 });
  queryClient.setQueryData(bindingsKey, []);
  queryClient.setQueryData(sandboxKey, {} as never);

  let save: ReturnType<typeof useSetModelContextLimitsMutation>['mutateAsync'] | undefined;
  function Settings() {
    save = useSetModelContextLimitsMutation(organizationId).mutateAsync;
    return null;
  }
  const element = createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Settings) })
  );

  try {
    renderToStaticMarkup(element);
    if (!save) throw new Error('Model context limits mutation was not registered');

    const saving = save({ limits: submitted });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(queryClient.getQueryData(currentKey)).toEqual({
      ...currentSettings,
      modelContextLimits: submitted,
    });
    expect(queryClient.getQueryData(personalKey)).toEqual({
      ...personalSettings,
      modelContextLimits: submitted,
    });

    release();
    await saving;

    expect(queryClient.getQueryData(currentKey)).toEqual({
      ...currentSettings,
      modelContextLimits: normalized,
    });
    expect(queryClient.getQueryData(personalKey)).toEqual({
      ...personalSettings,
      modelContextLimits: normalized,
    });
    expect(queryClient.getQueryData(limitsKey)).toEqual(normalized);
    for (const key of [currentKey, personalKey, bindingsKey, sandboxKey]) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    }
  } finally {
    release();
    queryClient.clear();
  }
});

it('rolls back both settings caches when saving limits fails', async () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const currentSettings = {
    canManage: true,
    modelContextLimits: { 'example/old': 1000 },
    autoGit: { autoCommit: true, autoBranch: false },
  };
  const personalSettings = {
    canManage: false,
    modelContextLimits: { 'example/personal-old': 2000 },
    autoGit: { autoCommit: false, autoBranch: true },
  };
  const previousLimits = { 'example/old': 1000 };
  const submitted = { 'example/model': 20_000 };
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  const trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => () =>
        observable(observer => {
          void pending.then(
            () => undefined,
            error => observer.error(error)
          );
        }),
    ],
  });
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const currentKey = trpc.cloudAgentSettings.get.queryKey({ organizationId });
  const personalKey = trpc.cloudAgentSettings.get.queryKey({});
  const limitsKey = trpc.cloudAgentSettings.getModelContextLimits.queryKey();
  queryClient.setQueryData(currentKey, currentSettings as never);
  queryClient.setQueryData(personalKey, personalSettings as never);
  queryClient.setQueryData(limitsKey, previousLimits);

  let save: ReturnType<typeof useSetModelContextLimitsMutation>['mutateAsync'] | undefined;
  function Settings() {
    save = useSetModelContextLimitsMutation(organizationId).mutateAsync;
    return null;
  }
  const element = createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Settings) })
  );

  try {
    renderToStaticMarkup(element);
    if (!save) throw new Error('Model context limits mutation was not registered');

    const saving = save({ limits: submitted });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(queryClient.getQueryData(currentKey)).toEqual({
      ...currentSettings,
      modelContextLimits: submitted,
    });
    expect(queryClient.getQueryData(personalKey)).toEqual({
      ...personalSettings,
      modelContextLimits: submitted,
    });

    fail(new TRPCClientError<RootRouter>('save failed'));
    await expect(saving).rejects.toThrow('save failed');

    expect(queryClient.getQueryData(currentKey)).toEqual(currentSettings);
    expect(queryClient.getQueryData(personalKey)).toEqual(personalSettings);
    expect(queryClient.getQueryData(limitsKey)).toEqual(previousLimits);
  } finally {
    fail(new TRPCClientError<RootRouter>('cleanup'));
    queryClient.clear();
  }
});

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
