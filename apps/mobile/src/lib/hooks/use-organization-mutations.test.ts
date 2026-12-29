/* eslint-disable max-lines -- Keeps optimistic-write timestamp coverage alongside the generation-guard suite. */
/* eslint-disable require-await, @typescript-eslint/require-await -- the second mutationFn resolves immediately without awaiting */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ReactQuery from '@tanstack/react-query';

import { i18n } from '@/i18n';
import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import { useOrganizationMutations } from './use-organization-mutations';

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onMutate?: (vars: unknown) => Promise<unknown> | unknown;
  onError?: (error: unknown, vars: unknown, context: unknown) => void;
  onSuccess?: (result: unknown, vars: unknown) => void;
  onSettled?: (data?: unknown, error?: unknown, vars?: unknown) => Promise<void> | void;
  scope?: { id: string };
};

// useOrganizationMutations registers its mutations in this order:
// rename, invite, updateMember, removeMember, deleteInvite, updateMinimumBalanceAlert,
// setChildMemberships, updateCompanyDomain.
const capturedMutations: (MutationOptions | null)[] = [];
const updateCompanyDomainMutate = vi.hoisted(() => vi.fn());
const invalidateQueriesMock = vi.fn();
const getQueryDataMock = vi.fn();
const getQueryStateMock = vi.fn();
const setQueryDataMock = vi.fn();
const cancelQueriesMock = vi.fn();
const toastErrorMock = vi.fn();
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const queryClientMock = {
  invalidateQueries: (...args: unknown[]) => {
    invalidateQueriesMock(...args);
  },
  getQueryData: (...args: unknown[]) => getQueryDataMock(...args),
  getQueryState: (...args: unknown[]) => getQueryStateMock(...args),
  setQueryData: (...args: unknown[]) => setQueryDataMock(...args),
  cancelQueries: (...args: unknown[]) => cancelQueriesMock(...args),
};

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    capturedMutations.push(opts);
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQueryClient: () => queryClientMock,
  hashKey: (key: unknown) => JSON.stringify(key),
}));

// The real module stays loaded (its probe never runs here); only the reconcile
// is replaced, so it records the call instead of touching a query cache this
// suite never builds.
vi.mock('@/lib/query/infinite-retention', async importOriginal => {
  const actual = await importOriginal<typeof InfiniteRetentionModule>();
  return { ...actual, reconcileFirstPage: reconcileFirstPageMock };
});

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: {
    // Like the adapter: no second argument when the caller passed no options,
    // so a bare-copy assertion keeps matching only for a bare call.
    error: (msg: string, options?: unknown) =>
      options === undefined ? toastErrorMock(msg) : toastErrorMock(msg, options),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

// The role read lives beside the refusal hooks, whose module pulls in the
// router and the boundary query. This suite drives the role directly, so the
// toast's copy and its optional step are the only things under test.
const role = vi.hoisted(() => ({
  canManageBilling: false,
  action: undefined as { label: string; onPress: () => void } | undefined,
}));

vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => role.canManageBilling,
  useBillingAction: () => role.action,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      withMembers: {
        queryKey: ({ organizationId }: { organizationId: string }) => [
          'organizations',
          'withMembers',
          { organizationId },
        ],
      },
      list: { queryKey: () => ['organizations', 'list'] },
    },
  }),
  trpcClient: {
    organizations: {
      update: { mutate: vi.fn() },
      members: {
        invite: { mutate: vi.fn() },
        update: { mutate: vi.fn() },
        remove: { mutate: vi.fn() },
        deleteInvite: { mutate: vi.fn() },
      },
      settings: {
        updateMinimumBalanceAlert: { mutate: vi.fn() },
      },
      updateCompanyDomain: { mutate: updateCompanyDomainMutate },
    },
  },
}));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('useOrganizationMutations (generation guard + scope)', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    invalidateQueriesMock.mockReset();
    getQueryDataMock.mockReset();
    getQueryStateMock.mockReset();
    setQueryDataMock.mockReset();
    cancelQueriesMock.mockReset();
    toastErrorMock.mockReset();
    reconcileFirstPageMock.mockReset();
    role.canManageBilling = false;
    role.action = undefined;
    updateCompanyDomainMutate.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('scopes all optimistic mutations and leaves invite unscoped', () => {
    useOrganizationMutations(ORG_ID);
    const expectedScope = { id: `organization:${ORG_ID}` };
    // rename
    expect(capturedMutations[0]?.scope).toEqual(expectedScope);
    // invite
    expect(capturedMutations[1]?.scope).toBeUndefined();
    // updateMember
    expect(capturedMutations[2]?.scope).toEqual(expectedScope);
    // removeMember
    expect(capturedMutations[3]?.scope).toEqual(expectedScope);
    // deleteInvite
    expect(capturedMutations[4]?.scope).toEqual(expectedScope);
    // updateMinimumBalanceAlert
    expect(capturedMutations[5]?.scope).toEqual(expectedScope);
    // setChildMemberships
    expect(capturedMutations[6]?.scope).toEqual(expectedScope);
    // updateCompanyDomain
    expect(capturedMutations[7]?.scope).toEqual(expectedScope);
  });

  it('a failing older updateMember does not roll back while a newer one owns the cache', async () => {
    getQueryDataMock.mockReturnValue({ members: [] });
    useOrganizationMutations(ORG_ID);
    const updateMember = capturedMutations[2];
    const older = await updateMember?.onMutate?.({ memberId: 'm1', role: 'admin' });
    const newer = await updateMember?.onMutate?.({ memberId: 'm2', role: 'member' });

    setQueryDataMock.mockClear();
    updateMember?.onError?.(new Error('boom'), { memberId: 'm1', role: 'admin' }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();

    updateMember?.onError?.(new Error('boom'), { memberId: 'm2', role: 'member' }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    // updateMember toasts by default (not silent).
    expect(toastErrorMock).toHaveBeenCalledTimes(2);
  });

  it('a failing latest updateMember rolls back its snapshot', async () => {
    getQueryDataMock.mockReturnValue({ members: [] });
    useOrganizationMutations(ORG_ID);
    const updateMember = capturedMutations[2];
    const context = await updateMember?.onMutate?.({ memberId: 'm1', role: 'admin' });

    setQueryDataMock.mockClear();
    updateMember?.onError?.(new Error('boom'), { memberId: 'm1', role: 'admin' }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    // A rejection the app has no explanation for shows the localized generic
    // line, never the server's own sentence.
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.somethingWentWrong'));
  });

  it('keeps the prior dataUpdatedAt on optimistic writes and rollbacks', async () => {
    const membersBefore = { members: [] };
    getQueryDataMock.mockReturnValue(membersBefore);
    getQueryStateMock.mockReturnValue({ dataUpdatedAt: 2_000 });
    useOrganizationMutations(ORG_ID);
    const withMembersKey = ['organizations', 'withMembers', { organizationId: ORG_ID }];
    const updateMember = capturedMutations[2];
    const context = await updateMember?.onMutate?.({ memberId: 'm1', role: 'admin' });

    expect(setQueryDataMock).toHaveBeenCalledWith(withMembersKey, expect.any(Function), {
      updatedAt: 2_000,
    });

    setQueryDataMock.mockClear();
    updateMember?.onError?.(new Error('boom'), { memberId: 'm1', role: 'admin' }, context);
    expect(setQueryDataMock).toHaveBeenCalledWith(withMembersKey, expect.any(Function), {
      updatedAt: 2_000,
    });
    const rollback = setQueryDataMock.mock.calls[0]?.[1] as
      | ((old: typeof membersBefore | undefined) => unknown)
      | undefined;
    expect(rollback?.(undefined)).toBe(membersBefore);
  });

  it('rename keeps the prior dataUpdatedAt on both caches', async () => {
    getQueryDataMock.mockReturnValue({ name: 'Old', members: [] });
    getQueryStateMock
      .mockReturnValueOnce({ dataUpdatedAt: 1_500 })
      .mockReturnValueOnce({ dataUpdatedAt: 1_200 });
    useOrganizationMutations(ORG_ID);
    const rename = capturedMutations[0];
    await rename?.onMutate?.({ name: 'New' });

    expect(setQueryDataMock).toHaveBeenNthCalledWith(
      1,
      ['organizations', 'withMembers', { organizationId: ORG_ID }],
      expect.any(Function),
      { updatedAt: 1_500 }
    );
    expect(setQueryDataMock).toHaveBeenNthCalledWith(
      2,
      ['organizations', 'list'],
      expect.any(Function),
      { updatedAt: 1_200 }
    );
  });

  it('updateMember stays inline (no toast) when silenceMemberToast is set', async () => {
    getQueryDataMock.mockReturnValue({ members: [] });
    useOrganizationMutations(ORG_ID, { silenceMemberToast: true });
    const updateMember = capturedMutations[2];
    const removeMember = capturedMutations[3];
    const context = await updateMember?.onMutate?.({ memberId: 'm1', role: 'admin' });

    updateMember?.onError?.(new Error('boom'), { memberId: 'm1', role: 'admin' }, context);
    expect(toastErrorMock).not.toHaveBeenCalled();

    // member-row owns the removal's refusal too (the members screen renders
    // it), so the removal stays silent for the same caller.
    const removalContext = await removeMember?.onMutate?.({ memberId: 'm1' });
    removeMember?.onError?.(new Error('boom'), { memberId: 'm1' }, removalContext);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('rename: a failing older rename does not roll back while a newer rename owns the cache', async () => {
    getQueryDataMock.mockReturnValue({ name: 'Old', members: [] });
    useOrganizationMutations(ORG_ID);
    const rename = capturedMutations[0];
    const older = await rename?.onMutate?.({ name: 'A' });
    const newer = await rename?.onMutate?.({ name: 'B' });

    setQueryDataMock.mockClear();
    rename?.onError?.(new Error('boom'), { name: 'A' }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();

    rename?.onError?.(new Error('boom'), { name: 'B' }, newer);
    // rename rolls back both the withMembers and the list caches.
    expect(setQueryDataMock).toHaveBeenCalledTimes(2);
    // rename renders inline (no toast).
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('updateCompanyDomain calls the dedicated procedure with the organization and value', async () => {
    useOrganizationMutations(ORG_ID);
    const updateCompanyDomain = capturedMutations[7];

    await updateCompanyDomain?.mutationFn?.({ company_domain: 'new.example' });

    expect(updateCompanyDomainMutate).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      company_domain: 'new.example',
    });
  });

  it('updateCompanyDomain optimistically writes and rolls back the latest snapshot silently', async () => {
    const before = { company_domain: 'acme.com', members: [] };
    getQueryDataMock.mockReturnValue(before);
    getQueryStateMock.mockReturnValue({ dataUpdatedAt: 3_000 });
    useOrganizationMutations(ORG_ID);
    const updateCompanyDomain = capturedMutations[7];

    const context = await updateCompanyDomain?.onMutate?.({ company_domain: 'new.example' });
    expect(setQueryDataMock).toHaveBeenCalledWith(
      ['organizations', 'withMembers', { organizationId: ORG_ID }],
      expect.any(Function),
      { updatedAt: 3_000 }
    );
    const optimisticUpdate = setQueryDataMock.mock.calls[0]?.[1] as
      | ((old: typeof before) => unknown)
      | undefined;
    expect(optimisticUpdate?.(before)).toEqual({
      company_domain: 'new.example',
      members: [],
    });

    setQueryDataMock.mockClear();
    updateCompanyDomain?.onError?.(new Error('boom'), { company_domain: 'new.example' }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    const rollback = setQueryDataMock.mock.calls[0]?.[1] as
      | ((old: typeof before | undefined) => unknown)
      | undefined;
    expect(rollback?.(undefined)).toBe(before);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('updateCompanyDomain: a failing older write does not roll back while a newer write owns the cache', async () => {
    getQueryDataMock.mockReturnValue({ company_domain: 'acme.com', members: [] });
    useOrganizationMutations(ORG_ID);
    const updateCompanyDomain = capturedMutations[7];
    const older = await updateCompanyDomain?.onMutate?.({ company_domain: 'older.example' });
    const newer = await updateCompanyDomain?.onMutate?.({ company_domain: 'newer.example' });

    setQueryDataMock.mockClear();
    updateCompanyDomain?.onError?.(new Error('boom'), { company_domain: 'older.example' }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();

    updateCompanyDomain?.onError?.(new Error('boom'), { company_domain: 'newer.example' }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
  });

  it('updateCompanyDomain settles through the shared organization invalidation', async () => {
    useOrganizationMutations(ORG_ID);
    await capturedMutations[7]?.onSettled?.();

    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['organizations', 'withMembers', { organizationId: ORG_ID }],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['organizations', 'list'],
    });
    expect(reconcileFirstPageMock).toHaveBeenCalledWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
  });

  it('updateMinimumBalanceAlert renders inline (no toast) and rolls back the latest snapshot', async () => {
    getQueryDataMock.mockReturnValue({ settings: {} });
    useOrganizationMutations(ORG_ID);
    const updateMinimumBalanceAlert = capturedMutations[5];
    const context = await updateMinimumBalanceAlert?.onMutate?.({ enabled: true });

    setQueryDataMock.mockClear();
    updateMinimumBalanceAlert?.onError?.(new Error('boom'), { enabled: true }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('rename reconciles the audit log page one beside the two invalidations', async () => {
    useOrganizationMutations(ORG_ID);
    // rename's onSettled is the shared invalidateAll.
    await capturedMutations[0]?.onSettled?.();

    expect(reconcileFirstPageMock).toHaveBeenCalledWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    // The two invalidations this hook already made stay exactly as they were.
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['organizations', 'withMembers', { organizationId: ORG_ID }],
    });
    expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: ['organizations', 'list'] });
  });

  it('a minimum-balance alert save reconciles the same audit log key', async () => {
    useOrganizationMutations(ORG_ID);
    // updateMinimumBalanceAlert settles through the same invalidateAll.
    await capturedMutations[5]?.onSettled?.();

    expect(reconcileFirstPageMock).toHaveBeenCalledWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
  });

  const trialRefusal = () =>
    Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
      data: { code: 'FORBIDDEN', message: ORGANIZATION_TRIAL_EXPIRED_MESSAGE },
    });

  it('toasts the plan refusal with the billing step for a role that can change the plan', async () => {
    getQueryDataMock.mockReturnValue({ members: [] });
    const onPress = vi.fn<() => void>();
    role.canManageBilling = true;
    role.action = { label: i18n.t('organization.hub.manageBilling'), onPress };
    useOrganizationMutations(ORG_ID);
    const removeMember = capturedMutations[3];
    const context = await removeMember?.onMutate?.({ memberId: 'm1' });

    removeMember?.onError?.(trialRefusal(), { memberId: 'm1' }, context);

    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.organizationTrialEndedBilling'), {
      action: { label: i18n.t('organization.hub.manageBilling'), onClick: expect.any(Function) },
    });
    const options = toastErrorMock.mock.calls[0]?.[1] as
      | { action: { onClick: () => void } }
      | undefined;
    if (!options) {
      throw new Error('the toast carried no step');
    }
    options.action.onClick();
    expect(onPress).toHaveBeenCalledOnce();
  });

  it('keeps a member on the owner-naming copy with no step', async () => {
    getQueryDataMock.mockReturnValue({ members: [] });
    useOrganizationMutations(ORG_ID);
    const removeMember = capturedMutations[3];
    const context = await removeMember?.onMutate?.({ memberId: 'm1' });

    removeMember?.onError?.(trialRefusal(), { memberId: 'm1' }, context);

    // One argument: a reader who cannot end the refusal is offered nothing.
    expect(toastErrorMock.mock.calls[0]).toEqual([i18n.t('common.organizationTrialEnded')]);
  });
});

describe('scope.id network serialization (real MutationCache)', () => {
  it('starts the second same-scope org mutationFn only after the first settles', async () => {
    const { MutationCache, QueryClient } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const cache = new MutationCache();
    const client = new QueryClient({ mutationCache: cache });
    const order: string[] = [];
    const gate = Promise.withResolvers<null>();

    const first = cache.build(client, {
      mutationFn: async () => {
        order.push('first-start');
        await gate.promise;
        order.push('first-end');
        return 'first';
      },
      scope: { id: `organization:${ORG_ID}` },
    });
    const second = cache.build(client, {
      mutationFn: async () => {
        order.push('second-start');
        return 'second';
      },
      scope: { id: `organization:${ORG_ID}` },
    });

    const p1 = first.execute({});
    const p2 = second.execute({});
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['first-start']);

    gate.resolve(null);
    await Promise.all([p1, p2]);
    expect(order).toEqual(['first-start', 'first-end', 'second-start']);
  });
});
