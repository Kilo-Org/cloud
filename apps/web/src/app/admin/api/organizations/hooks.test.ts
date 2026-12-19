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

const organizationId = '11111111-1111-4111-8111-111111111111';
const childOrganizationId = '22222222-2222-4222-8222-222222222222';
const parentOrganizationId = '33333333-3333-4333-8333-333333333333';
const userId = '44444444-4444-4444-8444-444444444444';

type MutationLike<TInput> = {
  mutateAsync: (input: TInput) => Promise<unknown>;
};

async function runMutation<TInput>(mutation: MutationLike<TInput>, input: NoInfer<TInput>) {
  await mutation.mutateAsync(input);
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
    proxy.organizations.admin.getDetails.queryKey({ organizationId }),
    proxy.organizations.admin.getHierarchy.queryKey({ organizationId }),
    proxy.organizations.admin.getMetrics.queryKey(),
    proxy.organizations.admin.creditTransactions.queryKey({ organizationId }),
    proxy.organizations.admin.nextCreditExpiration.queryKey({ organizationId }),
    proxy.organizations.withMembers.queryKey({ organizationId }),
    proxy.organizations.seats.queryKey({ organizationId }),
  ];
}

const orphanedLegacyKeys = [
  ['admin-organizations'],
  ['organization', organizationId],
  ['admin-organization-details', organizationId],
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

type AdminOrganizationMutationCase = {
  name: string;
  run: () => Promise<void>;
};

function createMutationCase<TInput>(
  name: string,
  useMutationHook: () => MutationLike<TInput>,
  input: NoInfer<TInput>
): AdminOrganizationMutationCase {
  return {
    name,
    run: async () => {
      const mutation = captureHookMutation(useMutationHook);
      await runMutation(mutation, input);
    },
  };
}

const adminOrganizationMutations: AdminOrganizationMutationCase[] = [
  createMutationCase('delete', () => useDeleteOrganization(), { organizationId }),
  createMutationCase('grantCredit', () => useGrantOrganizationCredit(), {
    organizationId,
    amount_usd: 10,
    creditKind: 'promotional',
  }),
  createMutationCase('nullifyCredits', () => useNullifyOrganizationCredits(), {
    organizationId,
  }),
  createMutationCase('addMember', () => useAddMember(organizationId), {
    organizationId,
    userId,
    role: 'member',
  }),
  createMutationCase('setParent', () => useSetParentOrganization(organizationId), {
    organizationId,
    parentOrganizationId,
  }),
  createMutationCase('bindDirectoryGroup', () => useBindDirectoryGroup(organizationId), {
    organizationId: childOrganizationId,
    directoryGroupId: 'group-1',
  }),
  createMutationCase('unbindDirectoryGroup', () => useUnbindDirectoryGroup(organizationId), {
    organizationId: childOrganizationId,
  }),
  createMutationCase('createAdminOrganization', () => useCreateAdminOrganization(organizationId), {
    name: 'New Org',
    parentOrganizationId: organizationId,
  }),
];

describe('admin organization mutation invalidations', () => {
  it.each(adminOrganizationMutations)(
    '$name invalidates canonical tRPC organization caches only',
    async ({ run }) => {
      const { canonicalKeys, unrelatedKey } = seedOrganizationQueries();

      await run();

      expectCanonicalKeysInvalidated(canonicalKeys, unrelatedKey);
    }
  );

  it('useUpdateOrganizationPlan invalidates canonical organization caches without legacy keys', async () => {
    const { canonicalKeys, unrelatedKey } = seedOrganizationQueries();
    const mutation = captureHookMutation(() => useUpdateOrganizationPlan());

    await runMutation(mutation, {
      organizationId,
      plan: 'teams',
    });

    expectCanonicalKeysInvalidated(canonicalKeys, unrelatedKey);
  });

  it('useEnableOssSponsorship preserves its OSS sponsorship list invalidation', async () => {
    const { canonicalKeys, unrelatedKey } = seedOrganizationQueries();
    const sponsorshipsKey = proxy.admin.ossSponsorship.listOssSponsorships.queryKey();
    queryClient.setQueryData(sponsorshipsKey, []);
    const mutation = captureHookMutation(() => useEnableOssSponsorship());

    await runMutation(mutation, {
      organizationId,
      tier: 1,
      monthlyTopUpDollars: 100,
      addInitialGrant: false,
      sendEmail: false,
    });

    expectCanonicalKeysInvalidated(canonicalKeys, unrelatedKey);
    expect(queryClient.getQueryState(sponsorshipsKey)?.isInvalidated).toBe(true);
  });
});
