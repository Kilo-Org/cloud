import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import {
  useBuiltinAgentSettings,
  useRemoveRepositorySettingsMutation,
  useSetBuiltinAgentsMutation,
  useSetContextAllocationMutation,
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
