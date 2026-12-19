import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import { createTRPCClient, type TRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import { useUpdateOrganizationPlan, useEnableOssSponsorship } from '@/app/api/organizations/hooks';
import {
  useAddMember,
  useBindDirectoryGroup,
  useCreateAdminOrganization,
  useDeleteOrganization,
  useGrantOrganizationCredit,
  useNullifyOrganizationCredits,
  useSetParentOrganization,
  useUnbindDirectoryGroup,
} from './hooks';

let queryClient: QueryClient;
let trpcClient: TRPCClient<RootRouter>;
let proxy: ReturnType<typeof createTRPCOptionsProxy<RootRouter>>;

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false, gcTime: Infinity } },
  });
  trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => () =>
        observable(observer => {
          observer.next({ result: { data: {} } });
          observer.complete();
        }),
    ],
  });
  proxy = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
});

afterEach(() => {
  queryClient.clear();
});

function captureHookMutation<T>(useHook: () => T): T {
  let result: T | undefined;

  function Harness() {
    result = useHook();
    return null;
  }

  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, {
        trpcClient,
        queryClient,
        children: createElement(Harness),
      })
    )
  );

  if (!result) {
    throw new Error('Hook did not render');
  }
  return result;
}

async function runMutation(mutation: unknown, input: unknown) {
  await (mutation as { mutateAsync: (input: unknown) => Promise<unknown> }).mutateAsync(input);
  await Promise.resolve();
}

function canonicalOrganizationKeys() {
  return [
    proxy.organizations.admin.list.queryKey({
      page: 1,
      limit: 25,
      sortBy: 'name',
      sortOrder: 'desc',
      search: '',
      mode: 'all',
      include_deleted: false,
      has_usage: false,
      has_multiple_users: false,
      trial_ending_in_future: false,
    }),
    proxy.organizations.admin.getDetails.queryKey({ organizationId: 'org-1' }),
    proxy.organizations.admin.getHierarchy.queryKey({ organizationId: 'org-1' }),
    proxy.organizations.admin.getMetrics.queryKey(),
    proxy.organizations.admin.creditTransactions.queryKey({ organizationId: 'org-1' }),
    proxy.organizations.admin.nextCreditExpiration.queryKey({ organizationId: 'org-1' }),
    proxy.organizations.withMembers.queryKey({ organizationId: 'org-1' }),
    proxy.organizations.seats.queryKey({ organizationId: 'org-1' }),
  ];
}

const orphanedLegacyKeys = [
  ['admin-organizations'],
  ['organization', 'org-1'],
  ['admin-organization-details', 'org-1'],
];

function seedOrganizationQueries() {
  const canonicalKeys = canonicalOrganizationKeys();
  for (const key of canonicalKeys) {
    queryClient.setQueryData(key as QueryKey, {});
  }
  for (const key of orphanedLegacyKeys) {
    queryClient.setQueryData(key, {});
  }
  const unrelatedKey = ['unrelated', 'query'];
  queryClient.setQueryData(unrelatedKey, {});
  return { canonicalKeys, unrelatedKey };
}

function expectCanonicalKeysInvalidated(
  canonicalKeys: ReturnType<typeof canonicalOrganizationKeys>,
  unrelatedKey: string[]
) {
  for (const key of canonicalKeys) {
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  }
  for (const key of orphanedLegacyKeys) {
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
  }
  expect(queryClient.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
}

const adminOrganizationMutations: Array<{
  name: string;
  useMutationHook: () => unknown;
  input: unknown;
}> = [
  {
    name: 'delete',
    useMutationHook: () => useDeleteOrganization(),
    input: { organizationId: 'org-1' },
  },
  {
    name: 'grantCredit',
    useMutationHook: () => useGrantOrganizationCredit(),
    input: { organizationId: 'org-1', amountUsd: 10 },
  },
  {
    name: 'nullifyCredits',
    useMutationHook: () => useNullifyOrganizationCredits(),
    input: { organizationId: 'org-1' },
  },
  {
    name: 'addMember',
    useMutationHook: () => useAddMember('org-1'),
    input: {},
  },
  {
    name: 'setParent',
    useMutationHook: () => useSetParentOrganization('org-1'),
    input: { organizationId: 'org-1' },
  },
  {
    name: 'bindDirectoryGroup',
    useMutationHook: () => useBindDirectoryGroup('org-1'),
    input: { organizationId: 'child-1' },
  },
  {
    name: 'unbindDirectoryGroup',
    useMutationHook: () => useUnbindDirectoryGroup('org-1'),
    input: { organizationId: 'child-1' },
  },
  {
    name: 'createAdminOrganization',
    useMutationHook: () => useCreateAdminOrganization('org-1'),
    input: { name: 'New Org' },
  },
];

describe('admin organization mutation invalidations', () => {
  it.each(adminOrganizationMutations)(
    '$name invalidates canonical tRPC organization caches only',
    async ({ useMutationHook, input }) => {
      const { canonicalKeys, unrelatedKey } = seedOrganizationQueries();
      const mutation = captureHookMutation(useMutationHook);

      await runMutation(mutation, input);

      expectCanonicalKeysInvalidated(canonicalKeys, unrelatedKey);
    }
  );

  it('useUpdateOrganizationPlan invalidates canonical organization caches without legacy keys', async () => {
    const { canonicalKeys, unrelatedKey } = seedOrganizationQueries();
    const mutation = captureHookMutation(() => useUpdateOrganizationPlan());

    await runMutation(mutation, { organizationId: 'org-1', plan: 'teams' });

    expectCanonicalKeysInvalidated(canonicalKeys, unrelatedKey);
  });

  it('useEnableOssSponsorship preserves its OSS sponsorship list invalidation', async () => {
    const { canonicalKeys, unrelatedKey } = seedOrganizationQueries();
    const sponsorshipsKey = proxy.admin.ossSponsorship.listOssSponsorships.queryKey();
    queryClient.setQueryData(sponsorshipsKey, []);
    const mutation = captureHookMutation(() => useEnableOssSponsorship());

    await runMutation(mutation, { organizationId: 'org-1' });

    expectCanonicalKeysInvalidated(canonicalKeys, unrelatedKey);
    expect(queryClient.getQueryState(sponsorshipsKey)?.isInvalidated).toBe(true);
  });
});
