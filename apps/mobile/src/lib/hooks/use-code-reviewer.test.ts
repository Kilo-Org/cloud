/* eslint-disable max-lines -- one file for the save/toggle serialization and generation-guard rollback suites */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReactModule from 'react';

import { i18n } from '@/i18n';
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type ConfigPatch, PERSONAL_SCOPE } from '@/lib/code-reviewer-config';
import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';

import { AccountChangedError } from './account-save-chain';
import {
  clearReviewConfigSaveSenders,
  getReviewConfigSaveSender,
  REVIEW_CONFIG_SAVE_DEBOUNCE_MS,
  REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS,
  reviewConfigSaveSenderCount,
} from './review-config-save-senders';
import {
  gitLabSkippedRepositoriesQueryKey,
  useGitHubStatus,
  useGitLabStatus,
  useReviewConfig,
  useReviewConfigQueryKey,
  useSaveReviewConfig,
  useToggleReviewer,
} from './use-code-reviewer';

/** A tRPC client rejection, as `readTrpcErrorField` reads it. */
function makeServerError(code: string, message: string): Error {
  return Object.assign(new Error(message), { data: { code, message } });
}

type MutationOptions = {
  mutationKey?: readonly unknown[];
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onMutate?: (vars: unknown) => Promise<unknown> | unknown;
  onError?: (error: unknown, vars?: unknown, context?: unknown) => void;
  onSettled?: (
    ...args: [data?: unknown, error?: unknown, vars?: unknown, context?: unknown]
  ) => Promise<void> | void;
  onSuccess?: (data: unknown) => void;
  scope?: { id: string };
};

type MutationFunctionContext = {
  client: unknown;
  meta: unknown;
  mutationKey?: readonly unknown[];
};

type MutationCallOptions = {
  onSuccess?: (
    ...args: [
      data: unknown,
      vars?: unknown,
      context?: unknown,
      functionContext?: MutationFunctionContext,
    ]
  ) => void;
  onError?: (
    ...args: [
      error: unknown,
      vars?: unknown,
      context?: unknown,
      functionContext?: MutationFunctionContext,
    ]
  ) => void;
  onSettled?: (
    ...args: [
      data: unknown,
      error: unknown,
      vars?: unknown,
      context?: unknown,
      functionContext?: MutationFunctionContext,
    ]
  ) => void;
};

type PersonalPatch = {
  platform: string;
  reviewStyle?: string;
  focusAreas?: string[];
  customInstructions?: string;
  modelSlug?: string;
  thinkingEffort?: string | null;
  gateThreshold?: string;
  repositorySelectionMode?: string;
  selectedRepositoryIds?: (number | string)[];
  repositoryModelOverrides?: {
    repositoryId: number | string;
    repoFullName: string;
    modelSlug: string;
    thinkingEffort?: string | null;
  }[];
  disableReviewMd?: boolean;
  autoConfigureWebhooks?: boolean;
  sandboxAllocation?: string | null;
};

type OrgPatch = PersonalPatch & { organizationId: string };

const personalPatchMutateMock = vi.fn();
const orgPatchMutateMock = vi.fn();
const personalSaveMutateMock = vi.fn();
const orgSaveMutateMock = vi.fn();
const personalToggleMutateMock = vi.fn();
const orgToggleMutateMock = vi.fn();
const invalidateQueriesMock = vi.fn();
const cancelQueriesMock = vi.fn();
const getQueryDataMock = vi.fn();
const setQueryDataMock = vi.fn();
const toastErrorMock = vi.fn();
const toastWarningMock = vi.fn();
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const reportMutationCacheErrorMock = vi.hoisted(() => vi.fn());
const deferredRenderEffects = vi.hoisted(() => ({
  defer: false,
  pending: [] as (() => unknown)[],
}));
const externalStoreSubscriptions = vi.hoisted(() => ({
  notifications: 0,
  unsubscribers: [] as (() => void)[],
}));

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    // Real effects need a rendering context; run them synchronously unless a
    // test parks a speculative render to prove it did not commit.
    useEffect: vi.fn((effect: () => unknown) => {
      if (deferredRenderEffects.defer) {
        deferredRenderEffects.pending.push(effect);
        return;
      }
      effect();
    }),
    useSyncExternalStore: vi.fn(
      (subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => unknown) => {
        const unsubscribe = subscribe(() => {
          externalStoreSubscriptions.notifications += 1;
        });
        externalStoreSubscriptions.unsubscribers.push(unsubscribe);
        return getSnapshot();
      }
    ),
  };
});

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const queryClientMock = {
  cancelQueries: cancelQueriesMock,
  getQueryData: getQueryDataMock,
  setQueryData: setQueryDataMock,
  invalidateQueries: invalidateQueriesMock,
};

let lastCapturedOptions: MutationOptions | null = null;
let sharedObserverEnabled = false;
let sharedObserverOptions: MutationOptions | null = null;
let sharedObserverSnapshot: {
  status: 'idle' | 'pending' | 'success' | 'error';
  isPending: boolean;
  variables: unknown;
} = { status: 'idle', isPending: false, variables: undefined };
const queryCalls: { queryKey?: unknown[]; enabled?: boolean }[] = [];
const openGates: (() => void)[] = [];

function makeTestGate<T>(fallback: T) {
  const gate = Promise.withResolvers<T>();
  openGates.push(() => {
    gate.resolve(fallback);
  });
  return gate;
}

vi.mock('@tanstack/react-query', () => {
  type ObserverState = {
    currentRunId: number;
    status: 'idle' | 'pending' | 'success' | 'error';
    isPending: boolean;
    variables: unknown;
  };
  const makeMutation = (resolveOptions: () => MutationOptions, publishShared = false) => {
    const state: ObserverState = {
      currentRunId: 0,
      status: 'idle',
      isPending: false,
      variables: undefined,
    };
    const syncShared = () => {
      if (publishShared) {
        sharedObserverSnapshot = {
          status: state.status,
          isPending: state.isPending,
          variables: state.variables,
        };
      }
    };
    syncShared();
    const runWith = async (vars: unknown, callOptions?: MutationCallOptions) => {
      const runId = state.currentRunId + 1;
      state.currentRunId = runId;
      state.status = 'pending';
      state.isPending = true;
      state.variables = vars;
      syncShared();
      let context: unknown = undefined;
      let data: unknown = undefined;
      try {
        context = await resolveOptions().onMutate?.(vars);
        data = await resolveOptions().mutationFn?.(vars);
      } catch (error) {
        const errorOptions = resolveOptions();
        errorOptions.onError?.(error, vars, context);
        await errorOptions.onSettled?.(undefined, error, vars, context);
        if (state.currentRunId === runId) {
          state.status = 'error';
          state.isPending = false;
          syncShared();
          callOptions?.onError?.(error, vars, context);
          callOptions?.onSettled?.(undefined, error, vars, context);
        }
        throw error;
      }
      await resolveOptions().onSettled?.(data, null, vars, context);
      if (state.currentRunId === runId) {
        state.status = 'success';
        state.isPending = false;
        syncShared();
        callOptions?.onSuccess?.(data, vars, context);
        callOptions?.onSettled?.(data, null, vars, context);
      }
      return data;
    };
    return {
      get status() {
        return state.status;
      },
      get isPending() {
        return state.isPending;
      },
      get variables() {
        return state.variables;
      },
      reset: () => {
        state.currentRunId += 1;
        state.status = 'idle';
        state.isPending = false;
        state.variables = undefined;
        syncShared();
      },
      mutate: (vars: unknown, callOptions?: MutationCallOptions) => {
        void (async () => {
          try {
            await runWith(vars, callOptions);
          } catch {
            // mutateAsync exposes the rejection to its caller.
          }
        })();
      },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- returns the mutation pipeline promise directly
      mutateAsync: (vars: unknown, callOptions?: MutationCallOptions) => runWith(vars, callOptions),
    };
  };
  let sharedMutation: ReturnType<typeof makeMutation> | null = null;
  return {
    useMutation: (opts: MutationOptions) => {
      lastCapturedOptions = opts;
      if (sharedObserverEnabled) {
        if (sharedObserverOptions === null) {
          sharedMutation = null;
        }
        const prevKey =
          sharedObserverOptions?.mutationKey === undefined
            ? null
            : JSON.stringify(sharedObserverOptions.mutationKey);
        const nextKey = opts.mutationKey === undefined ? null : JSON.stringify(opts.mutationKey);
        sharedObserverOptions = opts;
        if (sharedMutation === null) {
          const initialOptions = opts;
          sharedMutation = makeMutation(() => sharedObserverOptions ?? initialOptions, true);
        } else if (prevKey !== null && nextKey !== null && prevKey !== nextKey) {
          sharedMutation.reset();
        }
        return sharedMutation;
      }
      return makeMutation(() => opts);
    },
    useQuery: (options: { queryKey?: unknown[]; enabled?: boolean }) => {
      queryCalls.push(options);
      return { data: undefined };
    },
    useQueryClient: () => queryClientMock,
    hashKey: (key: unknown) => JSON.stringify(key),
  };
});

// `use-code-reviewer` settles its writes through `settleReviewerWrite`, which
// reconciles the organization audit log for an organization scope. Only that
// one export is replaced, so the rest of the module stays real and the call is
// recorded without touching a query cache this suite never builds.
vi.mock('@/lib/query/infinite-retention', async importOriginal => {
  const actual = await importOriginal<typeof InfiniteRetentionModule>();
  return { ...actual, reconcileFirstPage: reconcileFirstPageMock };
});
vi.mock('@/lib/query/mutation-error-reporting', () => ({
  reportMutationCacheError: reportMutationCacheErrorMock,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    personalReviewAgent: {
      getGitHubStatus: {
        queryOptions: () => ({ queryKey: ['personalReviewAgent', 'getGitHubStatus'] }),
      },
      getGitLabStatus: {
        queryOptions: () => ({ queryKey: ['personalReviewAgent', 'getGitLabStatus'] }),
      },
      getReviewConfig: {
        queryKey: () => ['personalReviewAgent', 'getReviewConfig'],
        queryOptions: (input: unknown) => ({
          queryKey: ['personalReviewAgent', 'getReviewConfig', input],
        }),
      },
    },
    organizations: {
      reviewAgent: {
        getGitHubStatus: {
          queryOptions: (input: unknown) => ({
            queryKey: ['organizations', 'reviewAgent', 'getGitHubStatus', input],
          }),
        },
        getGitLabStatus: {
          queryOptions: (input: unknown) => ({
            queryKey: ['organizations', 'reviewAgent', 'getGitLabStatus', input],
          }),
        },
        getReviewConfig: {
          queryKey: () => ['organizations', 'reviewAgent', 'getReviewConfig'],
          queryOptions: (input: unknown) => ({
            queryKey: ['organizations', 'reviewAgent', 'getReviewConfig', input],
          }),
        },
      },
    },
  }),
  trpcClient: {
    personalReviewAgent: {
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      patchReviewConfig: { mutate: (vars: unknown) => personalPatchMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      saveReviewConfig: { mutate: (vars: unknown) => personalSaveMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      toggleReviewAgent: { mutate: (vars: unknown) => personalToggleMutateMock(vars) },
    },
    organizations: {
      reviewAgent: {
        // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
        patchReviewConfig: { mutate: (vars: unknown) => orgPatchMutateMock(vars) },
        // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
        saveReviewConfig: { mutate: (vars: unknown) => orgSaveMutateMock(vars) },
        // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
        toggleReviewAgent: { mutate: (vars: unknown) => orgToggleMutateMock(vars) },
      },
    },
  },
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  // Mirrors the adapter: the options argument reaches the toast only when the
  // caller passed one, so a bare-copy call stays a one-argument call.
  announcingToast: {
    error: (msg: string, options?: unknown) =>
      options === undefined ? toastErrorMock(msg) : toastErrorMock(msg, options),
    warning: (msg: string, options?: unknown) =>
      options === undefined ? toastWarningMock(msg) : toastWarningMock(msg, options),
  },
}));

// The reader's role lives behind `@/lib/trial-refusal`, whose hooks reach
// expo-router and the organization query chain; the pure project has no Expo
// build, so the two hooks are stubbed and driven per test.
const billing = vi.hoisted(() => ({
  canManage: false,
  action: undefined as { label: string; onPress: () => void } | undefined,
}));
vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => billing.canManage,
  useBillingAction: () => billing.action,
  useTrialRefusalAction: (isRefusal: boolean) => (isRefusal ? billing.action : undefined),
}));

// use-code-reviewer.ts re-exports from use-reviewer-permission, which
// imports `useRouter` from expo-router. Loading the real module in node
// blows up on the expo-router source map, so stub just the surface the
// re-export's transitive imports actually reach.
// The reviewer permission hook now observes the shared memberships read, whose
// owner gates it on the auth token; this suite exercises config writes, not the
// role read.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

function getSaveOptions(
  scope: string,
  platform: 'github' | 'gitlab' | 'bitbucket'
): MutationOptions {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useSaveReviewConfig(scope, platform);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useSaveReviewConfig were not captured');
  }
  return lastCapturedOptions;
}

function getToggleOptions(
  scope: string,
  platform: 'github' | 'gitlab' | 'bitbucket'
): MutationOptions {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useToggleReviewer(scope, platform);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useToggleReviewer were not captured');
  }
  return lastCapturedOptions;
}

function getSaveHook(scope: string, platform: 'github' | 'gitlab' | 'bitbucket') {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const save = useSaveReviewConfig(scope, platform);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useSaveReviewConfig were not captured');
  }
  return { save, options: lastCapturedOptions };
}

function getToggleHook(scope: string, platform: 'github' | 'gitlab' | 'bitbucket') {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const toggle = useToggleReviewer(scope, platform);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useToggleReviewer were not captured');
  }
  return { toggle, options: lastCapturedOptions };
}

beforeEach(() => {
  lastCapturedOptions = null;
  externalStoreSubscriptions.notifications = 0;
  queryCalls.length = 0;
  personalPatchMutateMock.mockReset();
  orgPatchMutateMock.mockReset();
  personalSaveMutateMock.mockReset();
  orgSaveMutateMock.mockReset();
  personalToggleMutateMock.mockReset();
  orgToggleMutateMock.mockReset();
  invalidateQueriesMock.mockReset();
  cancelQueriesMock.mockReset();
  getQueryDataMock.mockReset();
  setQueryDataMock.mockReset();
  toastErrorMock.mockReset();
  toastWarningMock.mockReset();
  reconcileFirstPageMock.mockClear();
  reportMutationCacheErrorMock.mockReset();
  billing.canManage = false;
  billing.action = undefined;
  // Default: each patch mutate resolves to a successful payload. Tests
  // override per-case when they need a different outcome.
  personalPatchMutateMock.mockResolvedValue({ success: true, webhookSync: null });
  orgPatchMutateMock.mockResolvedValue({ success: true, webhookSync: null });
  personalToggleMutateMock.mockResolvedValue({ success: true });
  orgToggleMutateMock.mockResolvedValue({ success: true });
});

afterEach(async () => {
  for (const unsubscribe of externalStoreSubscriptions.unsubscribers.splice(0)) {
    unsubscribe();
  }
  externalStoreSubscriptions.notifications = 0;
  while (openGates.length > 0) {
    openGates.pop()?.();
  }
  await Promise.resolve();
  deferredRenderEffects.defer = false;
  deferredRenderEffects.pending.length = 0;
  clearReviewConfigSaveSenders();
  setSignOutActive(false);
  sharedObserverEnabled = false;
  sharedObserverOptions = null;
  sharedObserverSnapshot = { status: 'idle', isPending: false, variables: undefined };
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useReviewConfig enabled option', () => {
  function readConfig(
    scope: string,
    platform: 'github' | 'gitlab' | 'bitbucket',
    options?: { enabled?: boolean }
  ) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useReviewConfig(scope, platform, options);
    const [personal, org] = queryCalls;
    return { personal, org };
  }

  it('enables only the personal query for the personal scope by default', () => {
    const { personal, org } = readConfig(PERSONAL_SCOPE, 'gitlab');

    expect(personal?.enabled).toBe(true);
    expect(personal?.queryKey?.at(-1)).toEqual({ platform: 'gitlab' });
    expect(org?.enabled).toBe(false);
  });

  it('sends no org query when disabled', () => {
    const { personal, org } = readConfig('org-1', 'github', { enabled: false });

    expect(personal?.enabled).toBe(false);
    expect(org?.enabled).toBe(false);
  });

  it('does not call toPersonalPlatform for a disabled personal Bitbucket read', () => {
    const { personal, org } = readConfig(PERSONAL_SCOPE, 'bitbucket', { enabled: false });

    expect(personal?.enabled).toBe(false);
    expect(personal?.queryKey?.at(-1)).toEqual({ platform: 'github' });
    expect(org?.enabled).toBe(false);
  });

  it('still rejects an enabled personal Bitbucket read through toPersonalPlatform', () => {
    expect(() => readConfig(PERSONAL_SCOPE, 'bitbucket')).toThrow(
      'Bitbucket is not available for personal code review'
    );
  });

  it('keeps a disabled personal GitLab query on the same cache key as useReviewConfigQueryKey', () => {
    const { personal, org } = readConfig(PERSONAL_SCOPE, 'gitlab', { enabled: false });
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const queryKey = useReviewConfigQueryKey(PERSONAL_SCOPE, 'gitlab');

    expect(personal?.enabled).toBe(false);
    expect(personal?.queryKey).toEqual(queryKey);
    expect(personal?.queryKey?.at(-1)).toEqual({ platform: 'gitlab' });
    expect(org?.enabled).toBe(false);
  });

  it('keeps disabled organization Bitbucket reads on the same cache key as useReviewConfigQueryKey', () => {
    const { personal, org } = readConfig('org-1', 'bitbucket', { enabled: false });
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const queryKey = useReviewConfigQueryKey('org-1', 'bitbucket');

    expect(personal?.enabled).toBe(false);
    expect(org?.enabled).toBe(false);
    expect(org?.queryKey).toEqual(queryKey);
    expect(org?.queryKey?.at(-1)).toEqual({ organizationId: 'org-1', platform: 'bitbucket' });
  });
});

describe('provider status enabled option', () => {
  function readStatus(
    hook: typeof useGitHubStatus,
    scope: string,
    options?: { enabled?: boolean }
  ) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    hook(scope, options);
    const [personal, org] = queryCalls;
    return { personal, org };
  }

  it.each([
    ['github', useGitHubStatus],
    ['gitlab', useGitLabStatus],
  ] as const)('%s enables only the personal query by default for personal scope', (_name, hook) => {
    const { personal, org } = readStatus(hook, PERSONAL_SCOPE);

    expect(personal?.enabled).toBe(true);
    expect(org?.enabled).toBe(false);
  });

  it.each([
    ['github', useGitHubStatus],
    ['gitlab', useGitLabStatus],
  ] as const)('%s enables only the org query by default for org scope', (_name, hook) => {
    const { personal, org } = readStatus(hook, 'org-1');

    expect(personal?.enabled).toBe(false);
    expect(org?.enabled).toBe(true);
  });

  it('treats a blank GitLab organization as the personal scope', () => {
    const { personal, org } = readStatus(useGitLabStatus, '');

    expect(personal?.enabled).toBe(true);
    expect(org?.enabled).toBe(false);
  });

  it.each([
    ['github', useGitHubStatus],
    ['gitlab', useGitLabStatus],
  ] as const)('%s disables both queries when disabled', (_name, hook) => {
    for (const scope of [PERSONAL_SCOPE, 'org-1']) {
      queryCalls.length = 0;
      const { personal, org } = readStatus(hook, scope, { enabled: false });

      expect(personal?.enabled).toBe(false);
      expect(org?.enabled).toBe(false);
    }
  });
});

describe('useSaveReviewConfig mutationFn payload shape', () => {
  it('sends ONLY edited fields + platform for a personal github patch (NOT a full document)', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    const patch: ConfigPatch = { reviewStyle: 'strict' };
    await opts.mutationFn?.(patch);

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    const sent = personalPatchMutateMock.mock.calls[0]?.[0] as PersonalPatch;
    // Platform is always present.
    expect(sent.platform).toBe('github');
    // Only the edited key reaches the wire — every other mobile-editable
    // field must be absent. (A full-doc save would carry all of these.)
    expect(sent).toEqual({ platform: 'github', reviewStyle: 'strict' });
    // Explicit negative assertions, since `toEqual` would pass for a
    // full-doc payload that happens to also include the same keys.
    expect(sent).not.toHaveProperty('focusAreas');
    expect(sent).not.toHaveProperty('customInstructions');
    expect(sent).not.toHaveProperty('modelSlug');
    expect(sent).not.toHaveProperty('thinkingEffort');
    expect(sent).not.toHaveProperty('gateThreshold');
    expect(sent).not.toHaveProperty('repositorySelectionMode');
    expect(sent).not.toHaveProperty('selectedRepositoryIds');
    expect(sent).not.toHaveProperty('repositoryModelOverrides');
    expect(sent).not.toHaveProperty('disableReviewMd');
    expect(sent).not.toHaveProperty('autoConfigureWebhooks');
    // And the route family must be the PATCH, not the legacy save.
    expect(personalSaveMutateMock).not.toHaveBeenCalled();
  });

  it('sends ONLY edited fields for a personal github multi-field patch', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    const patch: ConfigPatch = {
      reviewStyle: 'lenient',
      focusAreas: ['security', 'performance'],
      modelSlug: 'openai/gpt-5',
    };
    await opts.mutationFn?.(patch);

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    const sent = personalPatchMutateMock.mock.calls[0]?.[0] as PersonalPatch;
    expect(sent).toEqual({
      platform: 'github',
      reviewStyle: 'lenient',
      focusAreas: ['security', 'performance'],
      modelSlug: 'openai/gpt-5',
    });
    expect(sent).not.toHaveProperty('customInstructions');
    expect(sent).not.toHaveProperty('thinkingEffort');
    expect(sent).not.toHaveProperty('gateThreshold');
    expect(sent).not.toHaveProperty('repositorySelectionMode');
    expect(sent).not.toHaveProperty('selectedRepositoryIds');
    expect(sent).not.toHaveProperty('repositoryModelOverrides');
    expect(sent).not.toHaveProperty('disableReviewMd');
    expect(sent).not.toHaveProperty('autoConfigureWebhooks');
  });

  it('narrow personal selectedRepositoryIds / repositoryModelOverrides to numeric ids and does not include them when absent from the patch', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    // Patch carries both keys with mixed string/number ids (a defensive
    // shape — the production UI only sends numbers, but the type permits
    // strings). The personal schema rejects strings, so they must be
    // filtered out before going on the wire.
    const patch = {
      reviewStyle: 'strict' as const,
      selectedRepositoryIds: [101, 'bitbucket-uuid', 202] as (number | string)[],
      repositoryModelOverrides: [
        { repositoryId: 101, repoFullName: 'a/a', modelSlug: 'm', thinkingEffort: null },
        {
          repositoryId: 'bitbucket-uuid',
          repoFullName: 'b/b',
          modelSlug: 'm',
          thinkingEffort: null,
        },
      ],
    };
    await opts.mutationFn?.(patch);

    const sent = personalPatchMutateMock.mock.calls[0]?.[0] as PersonalPatch;
    expect(sent.platform).toBe('github');
    expect(sent.reviewStyle).toBe('strict');
    expect(sent.selectedRepositoryIds).toEqual([101, 202]);
    expect(sent.repositoryModelOverrides).toEqual([
      { repositoryId: 101, repoFullName: 'a/a', modelSlug: 'm', thinkingEffort: null },
    ]);
  });

  it('does not inject selectedRepositoryIds / repositoryModelOverrides when the patch omits them', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    await opts.mutationFn?.({ focusAreas: ['security'] });

    const sent = personalPatchMutateMock.mock.calls[0]?.[0] as PersonalPatch;
    expect(sent).toEqual({ platform: 'github', focusAreas: ['security'] });
    // An empty array would still be a real edit that could clobber stored
    // values — the hook must not silently synthesize one.
    expect(sent).not.toHaveProperty('selectedRepositoryIds');
    expect(sent).not.toHaveProperty('repositoryModelOverrides');
  });

  it('includes autoConfigureWebhooks on a GitLab personal patch only when selectedRepositoryIds is present', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'gitlab');

    // Repo-selection edit: webhook re-sync must run server-side.
    await opts.mutationFn?.({ selectedRepositoryIds: [101] });
    const sentSelection = personalPatchMutateMock.mock.calls[0]?.[0] as PersonalPatch;
    expect(sentSelection).toEqual({
      platform: 'gitlab',
      selectedRepositoryIds: [101],
      autoConfigureWebhooks: true,
    });

    // Unrelated edit: webhook re-sync must NOT run server-side (gated on
    // selectedRepositoryIds being present in the patch).
    personalPatchMutateMock.mockClear();
    await opts.mutationFn?.({ focusAreas: ['security'] });
    const sentUnrelated = personalPatchMutateMock.mock.calls[0]?.[0] as PersonalPatch;
    expect(sentUnrelated).toEqual({ platform: 'gitlab', focusAreas: ['security'] });
    expect(sentUnrelated).not.toHaveProperty('autoConfigureWebhooks');
  });

  it('sends ONLY edited fields + organizationId + platform for an org github patch', async () => {
    const opts = getSaveOptions('org_42', 'github');

    const patch: ConfigPatch = { gateThreshold: 'critical' };
    await opts.mutationFn?.(patch);

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    const sent = orgPatchMutateMock.mock.calls[0]?.[0] as OrgPatch;
    expect(sent).toEqual({
      organizationId: 'org_42',
      platform: 'github',
      gateThreshold: 'critical',
    });
    expect(sent).not.toHaveProperty('reviewStyle');
    expect(sent).not.toHaveProperty('focusAreas');
    expect(sent).not.toHaveProperty('selectedRepositoryIds');
    expect(sent).not.toHaveProperty('repositoryModelOverrides');
    expect(sent).not.toHaveProperty('autoConfigureWebhooks');
    expect(personalPatchMutateMock).not.toHaveBeenCalled();
    expect(personalSaveMutateMock).not.toHaveBeenCalled();
    expect(orgSaveMutateMock).not.toHaveBeenCalled();
  });

  it('forwards sandboxAllocation on the org branch including null to clear, and omits it when absent', async () => {
    const opts = getSaveOptions('org_42', 'github');

    await opts.mutationFn?.({ sandboxAllocation: 'aws-ec2-8g' });
    expect(orgPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org_42',
      platform: 'github',
      sandboxAllocation: 'aws-ec2-8g',
    });

    orgPatchMutateMock.mockClear();
    await opts.mutationFn?.({ sandboxAllocation: null });
    expect(orgPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org_42',
      platform: 'github',
      sandboxAllocation: null,
    });

    orgPatchMutateMock.mockClear();
    await opts.mutationFn?.({ focusAreas: ['security'] });
    expect(orgPatchMutateMock.mock.calls[0]?.[0]).not.toHaveProperty('sandboxAllocation');
  });

  it('does not forward sandboxAllocation on the personal branch', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    await opts.mutationFn?.({ sandboxAllocation: 'aws-ec2-8g' });

    const sent = personalPatchMutateMock.mock.calls[0]?.[0] as PersonalPatch;
    expect(sent).toEqual({ platform: 'github' });
    expect(sent).not.toHaveProperty('sandboxAllocation');
  });

  it('does NOT narrow string-id repository overrides for the org path (org schema accepts both)', async () => {
    const opts = getSaveOptions('org_42', 'bitbucket');

    const patch: ConfigPatch = {
      selectedRepositoryIds: ['bitbucket-uuid-1', 'bitbucket-uuid-2'],
      repositoryModelOverrides: [
        { repositoryId: 'bitbucket-uuid-1', repoFullName: 'a/a', modelSlug: 'm' },
      ],
    };
    await opts.mutationFn?.(patch);

    const sent = orgPatchMutateMock.mock.calls[0]?.[0] as OrgPatch;
    // String ids are preserved end-to-end on the org route.
    expect(sent.selectedRepositoryIds).toEqual(['bitbucket-uuid-1', 'bitbucket-uuid-2']);
    expect(sent.repositoryModelOverrides).toEqual([
      { repositoryId: 'bitbucket-uuid-1', repoFullName: 'a/a', modelSlug: 'm' },
    ]);
  });

  it('includes autoConfigureWebhooks on a GitLab org patch only when selectedRepositoryIds is present', async () => {
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ selectedRepositoryIds: [202, 303] });
    const sentSelection = orgPatchMutateMock.mock.calls[0]?.[0] as OrgPatch;
    expect(sentSelection).toEqual({
      organizationId: 'org_42',
      platform: 'gitlab',
      selectedRepositoryIds: [202, 303],
      autoConfigureWebhooks: true,
    });

    orgPatchMutateMock.mockClear();
    await opts.mutationFn?.({ focusAreas: ['security'] });
    const sentUnrelated = orgPatchMutateMock.mock.calls[0]?.[0] as OrgPatch;
    expect(sentUnrelated).toEqual({
      organizationId: 'org_42',
      platform: 'gitlab',
      focusAreas: ['security'],
    });
    expect(sentUnrelated).not.toHaveProperty('autoConfigureWebhooks');
  });
});

describe('useSaveReviewConfig GitLab webhook warning flag', () => {
  const WARNING_KEY = ['codeReviewerGitLabWebhookWarning', 'org_42', 'gitlab'];

  it('leaves the stored warning alone for an edit that does not touch the selection', async () => {
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ focusAreas: ['security'] });

    // The server syncs project hooks only for a selection patch, so an
    // unrelated save must not dismiss a warning it never re-checked.
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('records a selection save whose sync reported errors', async () => {
    orgPatchMutateMock.mockResolvedValue({
      success: true,
      webhookSync: { errors: ['repo 7 webhook sync failed'] },
    });
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ selectedRepositoryIds: [7] });

    expect(setQueryDataMock).toHaveBeenCalledWith(WARNING_KEY, true);
  });

  it('clears the warning once the selection sync reports no errors', async () => {
    orgPatchMutateMock.mockResolvedValue({ success: true, webhookSync: { errors: [] } });
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ selectedRepositoryIds: [7] });

    expect(setQueryDataMock).toHaveBeenCalledWith(WARNING_KEY, false);
  });

  it('leaves the stored warning alone for a mode save, which never syncs hooks', async () => {
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ repositorySelectionMode: 'all' });

    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('leaves the stored warning alone when a selection save reports no sync', async () => {
    // The PATCH routers answer `webhookSync: null` when they skip the sync:
    // no connected integration, or no stored hook secret. Such a save proved
    // nothing about the stored hooks.
    orgPatchMutateMock.mockResolvedValue({ success: true, webhookSync: null });
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ selectedRepositoryIds: [7] });

    expect(setQueryDataMock).not.toHaveBeenCalled();
  });
});

describe('useSaveReviewConfig GitLab skipped repositories reconciliation', () => {
  const SKIPPED_KEY = ['codeReviewerGitLabSkippedRepositories', 'org_42', 'gitlab'] as const;
  const SKIPPED = [
    {
      projectId: 7,
      repoFullName: 'acme/payments',
      reason: 'Project access token could not be created.',
    },
    {
      projectId: 8,
      repoFullName: 'acme/billing',
      reason: 'Project access token could not be created.',
    },
  ];

  function seedSkippedList() {
    getQueryDataMock.mockImplementation((key: unknown) =>
      Array.isArray(key) && key[0] === SKIPPED_KEY[0] ? SKIPPED : undefined
    );
  }

  it('drops a skipped repository once a selection save selects it again', async () => {
    seedSkippedList();
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ selectedRepositoryIds: [7, 9] });

    expect(setQueryDataMock).toHaveBeenCalledWith(SKIPPED_KEY, [SKIPPED[1]]);
  });

  it('clears the skipped list when the selection switches to all', async () => {
    seedSkippedList();
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ repositorySelectionMode: 'all' });

    expect(setQueryDataMock).toHaveBeenCalledWith(SKIPPED_KEY, []);
  });

  it('leaves the skipped list alone for an edit that does not touch the selection', async () => {
    seedSkippedList();
    const opts = getSaveOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ focusAreas: ['security'] });

    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('does not reconcile a non-GitLab platform', async () => {
    seedSkippedList();
    const opts = getSaveOptions('org_42', 'github');

    await opts.mutationFn?.({ selectedRepositoryIds: [7] });

    expect(setQueryDataMock).not.toHaveBeenCalled();
  });
});

describe('useSaveReviewConfig onError', () => {
  it('toasts the thrown error message and does not call invalidateQueries from onError', async () => {
    personalPatchMutateMock.mockReset();
    personalPatchMutateMock.mockResolvedValue({
      success: false,
      webhookSync: null,
    });
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    let thrown: unknown = null;
    try {
      await opts.mutationFn?.({ reviewStyle: 'strict' });
    } catch (error) {
      thrown = error;
      opts.onError?.(error);
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('Failed to save review config');
    expect(toastErrorMock).toHaveBeenCalledWith('Failed to save review config');
    // onSettled is the only place invalidateQueries should fire; onError
    // must not also invalidate (would clobber a follow-up optimistic save).
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('propagates a transport-level rejection from patchReviewConfig verbatim but toasts the app copy', async () => {
    personalPatchMutateMock.mockReset();
    personalPatchMutateMock.mockRejectedValue(new Error('Network unreachable'));
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    let thrown: unknown = null;
    try {
      await opts.mutationFn?.({ reviewStyle: 'strict' });
    } catch (error) {
      thrown = error;
      opts.onError?.(error);
    }

    // The promise rejection keeps the transport detail for the caller; the
    // toast never shows a raw transport or server sentence.
    expect((thrown as Error).message).toBe('Network unreachable');
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('codeReviewer.configSaveFailed'));
  });

  it('explains the organization trial gate instead of quoting the server sentence', async () => {
    orgPatchMutateMock.mockReset();
    orgPatchMutateMock.mockRejectedValue(
      makeServerError('FORBIDDEN', ORGANIZATION_TRIAL_EXPIRED_MESSAGE)
    );
    const opts = getSaveOptions('org-1', 'github');

    try {
      await opts.mutationFn?.({ focusAreas: ['bugs'] });
    } catch (error) {
      opts.onError?.(error);
    }

    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.organizationTrialEnded'));
    expect(toastErrorMock).not.toHaveBeenCalledWith(ORGANIZATION_TRIAL_EXPIRED_MESSAGE);
  });

  it('offers a billing role the plan step beside the copy that offers it', async () => {
    billing.canManage = true;
    billing.action = {
      label: i18n.t('organization.hub.manageBilling'),
      onPress: vi.fn<() => void>(),
    };
    orgPatchMutateMock.mockReset();
    orgPatchMutateMock.mockRejectedValue(
      makeServerError('FORBIDDEN', ORGANIZATION_TRIAL_EXPIRED_MESSAGE)
    );
    const opts = getSaveOptions('org-1', 'github');

    try {
      await opts.mutationFn?.({ focusAreas: ['bugs'] });
    } catch (error) {
      opts.onError?.(error);
    }

    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.organizationTrialEndedBilling'), {
      action: { label: billing.action.label, onClick: billing.action.onPress },
    });
    expect(toastErrorMock).not.toHaveBeenCalledWith(i18n.t('common.organizationTrialEnded'));
  });

  it('keeps the copy and no step for a member of the organization', async () => {
    orgPatchMutateMock.mockReset();
    orgPatchMutateMock.mockRejectedValue(
      makeServerError('FORBIDDEN', ORGANIZATION_TRIAL_EXPIRED_MESSAGE)
    );
    const opts = getSaveOptions('org-1', 'github');

    try {
      await opts.mutationFn?.({ focusAreas: ['bugs'] });
    } catch (error) {
      opts.onError?.(error);
    }

    // One argument: no step rides a refusal this reader cannot take.
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.organizationTrialEnded'));
    expect(toastErrorMock.mock.calls[0]).toHaveLength(1);
  });

  it('offers the plan step only for the trial refusal, not for another refusal on the same role', async () => {
    billing.canManage = true;
    billing.action = {
      label: i18n.t('organization.hub.manageBilling'),
      onPress: vi.fn<() => void>(),
    };
    orgPatchMutateMock.mockReset();
    orgPatchMutateMock.mockRejectedValue(makeServerError('FORBIDDEN', 'Not a reviewer manager'));
    const opts = getSaveOptions('org-1', 'github');

    try {
      await opts.mutationFn?.({ focusAreas: ['bugs'] });
    } catch (error) {
      opts.onError?.(error);
    }

    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('codeReviewer.configSaveFailed'));
    expect(toastErrorMock.mock.calls[0]).toHaveLength(1);
  });
});

describe('useSaveReviewConfig (generation guard)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    getQueryDataMock.mockReset();
    setQueryDataMock.mockReset();
    cancelQueriesMock.mockReset();
    toastErrorMock.mockReset();
  });

  it('a failing older save does not roll back while a newer save owns the config', async () => {
    getQueryDataMock.mockReturnValue({ reviewStyle: 'lenient' });
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');
    const older = await opts.onMutate?.({ reviewStyle: 'strict' });
    const newer = await opts.onMutate?.({ reviewStyle: 'lenient' });

    setQueryDataMock.mockClear();
    opts.onError?.(new Error('boom'), { reviewStyle: 'strict' }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();

    opts.onError?.(new Error('boom'), { reviewStyle: 'lenient' }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledTimes(2);
  });

  it('a failing latest save rolls back its snapshot and toasts', async () => {
    getQueryDataMock.mockReturnValue({ reviewStyle: 'lenient' });
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');
    const context = await opts.onMutate?.({ reviewStyle: 'strict' });

    setQueryDataMock.mockClear();
    opts.onError?.(new Error('boom'), { reviewStyle: 'strict' }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('codeReviewer.configSaveFailed'));
  });
});

describe('useToggleReviewer (generation guard + chain join)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    getQueryDataMock.mockReset();
    setQueryDataMock.mockReset();
    cancelQueriesMock.mockReset();
    toastErrorMock.mockReset();
    personalToggleMutateMock.mockReset();
    personalToggleMutateMock.mockResolvedValue({ success: true });
  });

  it('joins the save chain key (rule 1) and adds no scope.id', async () => {
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');
    await opts.mutationFn?.({ isEnabled: true });
    expect(personalToggleMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'github', isEnabled: true })
    );
    expect(opts.scope).toBeUndefined();
  });

  it('serializes the toggle behind an in-flight save on the same chain key', async () => {
    const saveOpts = getSaveOptions(PERSONAL_SCOPE, 'github');
    const toggleOpts = getToggleOptions(PERSONAL_SCOPE, 'github');

    const saveGate = Promise.withResolvers<unknown>();
    personalPatchMutateMock.mockReset();
    personalPatchMutateMock.mockReturnValueOnce(saveGate.promise);
    personalToggleMutateMock.mockResolvedValue({ success: true });

    const savePromise = saveOpts.mutationFn?.({ reviewStyle: 'strict' });
    const togglePromise = toggleOpts.mutationFn?.({ isEnabled: true });

    await Promise.resolve();
    await Promise.resolve();
    // The toggle's network call must not start while the save is in flight.
    expect(personalToggleMutateMock).not.toHaveBeenCalled();

    saveGate.resolve({ success: true, webhookSync: null });
    await Promise.all([savePromise, togglePromise]);
    expect(personalToggleMutateMock).toHaveBeenCalledTimes(1);
  });

  it('a failing older toggle does not roll back while a newer toggle owns the config', async () => {
    getQueryDataMock.mockReturnValue({ isEnabled: false });
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');
    const older = await opts.onMutate?.({ isEnabled: true });
    const newer = await opts.onMutate?.({ isEnabled: false });

    setQueryDataMock.mockClear();
    opts.onError?.(new Error('boom'), { isEnabled: true }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();

    opts.onError?.(new Error('boom'), { isEnabled: false }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledTimes(2);
  });

  it('a failing latest toggle rolls back its snapshot and toasts', async () => {
    getQueryDataMock.mockReturnValue({ isEnabled: false });
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');
    const context = await opts.onMutate?.({ isEnabled: true });

    setQueryDataMock.mockClear();
    opts.onError?.(new Error('boom'), { isEnabled: true }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    // The toggle's own failure line, not the config-save one.
    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('codeReviewer.updateFailed'));
  });

  it('explains the organization trial gate on the toggle instead of quoting the server sentence', async () => {
    orgToggleMutateMock.mockReset();
    orgToggleMutateMock.mockRejectedValue(
      makeServerError('FORBIDDEN', ORGANIZATION_TRIAL_EXPIRED_MESSAGE)
    );
    const opts = getToggleOptions('org-1', 'github');

    try {
      await opts.mutationFn?.({ isEnabled: true });
    } catch (error) {
      opts.onError?.(error);
    }

    expect(toastErrorMock).toHaveBeenCalledWith(i18n.t('common.organizationTrialEnded'));
    expect(toastErrorMock).not.toHaveBeenCalledWith(ORGANIZATION_TRIAL_EXPIRED_MESSAGE);
  });
});

describe('useToggleReviewer GitLab partial enable', () => {
  const SKIPPED = [
    {
      projectId: 7,
      repoFullName: 'acme/payments',
      reason: 'Project access token could not be created.',
      webhookCleanupFailed: true,
    },
  ];

  beforeEach(() => {
    setQueryDataMock.mockReset();
    toastWarningMock.mockReset();
    personalToggleMutateMock.mockReset();
    personalToggleMutateMock.mockResolvedValue({ success: true });
    orgToggleMutateMock.mockReset();
    orgToggleMutateMock.mockResolvedValue({ success: true });
  });

  it('opts into partial enable for a personal GitLab enable', async () => {
    const opts = getToggleOptions(PERSONAL_SCOPE, 'gitlab');

    await opts.mutationFn?.({ isEnabled: true });

    expect(personalToggleMutateMock).toHaveBeenCalledWith({
      platform: 'gitlab',
      isEnabled: true,
      allowPartialEnable: true,
    });
  });

  it('opts into partial enable for an organization GitLab enable', async () => {
    const opts = getToggleOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ isEnabled: true });

    expect(orgToggleMutateMock).toHaveBeenCalledWith({
      organizationId: 'org_42',
      platform: 'gitlab',
      isEnabled: true,
      allowPartialEnable: true,
    });
  });

  it.each([
    { label: 'github enable', scope: PERSONAL_SCOPE, platform: 'github' as const, isEnabled: true },
    {
      label: 'GitLab disable',
      scope: PERSONAL_SCOPE,
      platform: 'gitlab' as const,
      isEnabled: false,
    },
  ])('omits partial enable for $label', async ({ scope, platform, isEnabled }) => {
    const opts = getToggleOptions(scope, platform);

    await opts.mutationFn?.({ isEnabled });

    expect(personalToggleMutateMock.mock.calls[0]?.[0]).not.toHaveProperty('allowPartialEnable');
  });

  it('omits partial enable for an organization Bitbucket enable', async () => {
    const opts = getToggleOptions('org_42', 'bitbucket');

    await opts.mutationFn?.({ isEnabled: true });

    expect(orgToggleMutateMock.mock.calls[0]?.[0]).not.toHaveProperty('allowPartialEnable');
  });

  it('stores skipped repositories and announces the count after a GitLab enable', async () => {
    personalToggleMutateMock.mockResolvedValue({ success: true, skippedRepositories: SKIPPED });
    const opts = getToggleOptions(PERSONAL_SCOPE, 'gitlab');

    await opts.mutationFn?.({ isEnabled: true });

    expect(setQueryDataMock).toHaveBeenCalledWith(
      gitLabSkippedRepositoriesQueryKey(PERSONAL_SCOPE, 'gitlab'),
      SKIPPED
    );
    expect(toastWarningMock).toHaveBeenCalledWith(
      i18n.t('codeReviewer.gitlabPartialEnable.toast', { count: 1 })
    );
  });

  it('stores skipped repositories under the organization scope', async () => {
    orgToggleMutateMock.mockResolvedValue({ success: true, skippedRepositories: SKIPPED });
    const opts = getToggleOptions('org_42', 'gitlab');

    await opts.mutationFn?.({ isEnabled: true });

    expect(setQueryDataMock).toHaveBeenCalledWith(
      gitLabSkippedRepositoriesQueryKey('org_42', 'gitlab'),
      SKIPPED
    );
    expect(toastWarningMock).toHaveBeenCalledWith(
      i18n.t('codeReviewer.gitlabPartialEnable.toast', { count: 1 })
    );
  });

  it('clears the stored skipped list when a GitLab enable skips nothing', async () => {
    const opts = getToggleOptions(PERSONAL_SCOPE, 'gitlab');

    await opts.mutationFn?.({ isEnabled: true });

    expect(setQueryDataMock).toHaveBeenCalledWith(
      gitLabSkippedRepositoriesQueryKey(PERSONAL_SCOPE, 'gitlab'),
      []
    );
    expect(toastWarningMock).not.toHaveBeenCalled();
  });

  it('clears the stored skipped list when GitLab is disabled', async () => {
    personalToggleMutateMock.mockResolvedValue({ success: true, skippedRepositories: SKIPPED });
    const opts = getToggleOptions(PERSONAL_SCOPE, 'gitlab');

    await opts.mutationFn?.({ isEnabled: false });

    expect(setQueryDataMock).toHaveBeenCalledWith(
      gitLabSkippedRepositoriesQueryKey(PERSONAL_SCOPE, 'gitlab'),
      []
    );
    expect(toastWarningMock).not.toHaveBeenCalled();
  });

  it('does not write a skipped-repositories cache for a non-GitLab toggle', async () => {
    personalToggleMutateMock.mockResolvedValue({ success: true });
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');

    await opts.mutationFn?.({ isEnabled: true });

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(toastWarningMock).not.toHaveBeenCalled();
  });
});

describe('useSaveReviewConfig and useToggleReviewer account boundary', () => {
  it('does not send a queued save after the auth epoch advances', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');
    bumpAuthEpoch();

    await expect(opts.mutationFn?.({ reviewStyle: 'strict' })).rejects.toThrow();
    expect(personalPatchMutateMock).not.toHaveBeenCalled();
  });

  it('does not send a queued toggle after the auth epoch advances', async () => {
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');
    bumpAuthEpoch();

    await expect(opts.mutationFn?.({ isEnabled: true })).rejects.toThrow();
    expect(personalToggleMutateMock).not.toHaveBeenCalled();
  });

  it('does not send a write while sign-out is active', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');
    setSignOutActive(true);

    await expect(opts.mutationFn?.({ reviewStyle: 'strict' })).rejects.toThrow();
    expect(personalPatchMutateMock).not.toHaveBeenCalled();
  });

  it('does not write the GitLab warning when the epoch advances while a save is in flight', async () => {
    const gate = Promise.withResolvers<unknown>();
    orgPatchMutateMock.mockReturnValueOnce(gate.promise);
    const opts = getSaveOptions('org_42', 'gitlab');

    const pending = opts.mutationFn?.({ selectedRepositoryIds: [7] });
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);

    bumpAuthEpoch();
    gate.resolve({ success: true, webhookSync: { errors: ['repo 7 webhook sync failed'] } });

    await expect(pending).rejects.toThrow();
    expect(setQueryDataMock).not.toHaveBeenCalledWith(
      ['codeReviewerGitLabWebhookWarning', 'org_42', 'gitlab'],
      true
    );
  });

  it('rejects an in-flight toggle when the epoch advances before it resolves', async () => {
    const gate = Promise.withResolvers<unknown>();
    personalToggleMutateMock.mockReturnValueOnce(gate.promise);
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');

    const pending = opts.mutationFn?.({ isEnabled: true });
    expect(personalToggleMutateMock).toHaveBeenCalledTimes(1);

    bumpAuthEpoch();
    gate.resolve({ success: true });

    await expect(pending).rejects.toThrow();
  });

  it('does not optimistically update a stale save in onMutate', async () => {
    getQueryDataMock.mockReturnValue({ reviewStyle: 'lenient' });
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');
    bumpAuthEpoch();

    await expect(opts.onMutate?.({ reviewStyle: 'strict' })).rejects.toThrow();
    expect(cancelQueriesMock).not.toHaveBeenCalled();
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('does not optimistically update a save whose epoch changes while cancelQueries is pending', async () => {
    const cancelGate = Promise.withResolvers<undefined>();
    cancelQueriesMock.mockReturnValueOnce(cancelGate.promise);
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    const pending = opts.onMutate?.({ reviewStyle: 'strict' });
    bumpAuthEpoch();
    cancelGate.resolve(undefined);

    await expect(pending).rejects.toThrow();
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('does not optimistically update a stale toggle in onMutate', async () => {
    getQueryDataMock.mockReturnValue({ isEnabled: false });
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');
    setSignOutActive(true);

    await expect(opts.onMutate?.({ isEnabled: true })).rejects.toThrow();
    expect(cancelQueriesMock).not.toHaveBeenCalled();
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('skips rollback and failure toast for a stale save onError', async () => {
    getQueryDataMock.mockReturnValue({ reviewStyle: 'lenient' });
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');
    const context = await opts.onMutate?.({ reviewStyle: 'strict' });

    setQueryDataMock.mockClear();
    bumpAuthEpoch();
    opts.onError?.(new Error('boom'), { reviewStyle: 'strict' }, context);

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('skips rollback and failure toast for a stale toggle onError', async () => {
    getQueryDataMock.mockReturnValue({ isEnabled: false });
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');
    const context = await opts.onMutate?.({ isEnabled: true });

    setQueryDataMock.mockClear();
    setSignOutActive(true);
    opts.onError?.(new Error('boom'), { isEnabled: true }, context);

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('skips invalidation and audit refresh for a stale save onSettled', async () => {
    const opts = getSaveOptions('org_42', 'github');
    const context = await opts.onMutate?.({ focusAreas: ['bugs'] });

    bumpAuthEpoch();
    await opts.onSettled?.(undefined, undefined, { focusAreas: ['bugs'] }, context);

    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
  });

  it('skips invalidation and audit refresh for a stale toggle onSettled', async () => {
    const opts = getToggleOptions('org_42', 'github');
    const context = await opts.onMutate?.({ isEnabled: true });

    setSignOutActive(true);
    await opts.onSettled?.(undefined, undefined, { isEnabled: true }, context);

    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
  });

  it('skips invalidation when a save settles without context under a later epoch', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');
    bumpAuthEpoch();

    await opts.onSettled?.();

    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });
});

// Both the toggle and the full config save settle through the same refresh:
// the config read the write changed, then the organization audit log's page
// one. The personal scope writes no organization audit row, so it has nothing
// to refresh there.
describe('reviewer writes refresh the organization audit log', () => {
  const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('the toggle reconciles the audit log page one for an organization scope', async () => {
    const opts = getToggleOptions(ORG_ID, 'github');

    await opts.onSettled?.();

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: [
        'organizations',
        'reviewAgent',
        'getReviewConfig',
        { organizationId: ORG_ID, platform: 'github' },
      ],
    });
  });

  it('the config save reconciles the audit log page one for an organization scope', async () => {
    const opts = getSaveOptions(ORG_ID, 'gitlab');

    await opts.onSettled?.();

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: [
        'organizations',
        'reviewAgent',
        'getReviewConfig',
        { organizationId: ORG_ID, platform: 'gitlab' },
      ],
    });
  });

  it('the toggle reconciles nothing on the audit log for the personal scope', async () => {
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');

    await opts.onSettled?.();

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    // The personal config read is still invalidated.
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['personalReviewAgent', 'getReviewConfig', { platform: 'github' }],
    });
  });

  it('the config save reconciles nothing on the audit log for the personal scope', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    await opts.onSettled?.();

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['personalReviewAgent', 'getReviewConfig', { platform: 'github' }],
    });
  });
});

type TestConfigCache = {
  focusAreas?: string[];
  reviewStyle?: string;
  gateThreshold?: string;
  selectedRepositoryIds?: (number | string)[];
  isEnabled?: boolean;
};

type TestConfigCacheUpdater = (old: TestConfigCache | undefined) => TestConfigCache | undefined;

function installStatefulCache(initial: TestConfigCache) {
  let cache: TestConfigCache | undefined = initial;
  getQueryDataMock.mockImplementation((key: unknown) =>
    Array.isArray(key) && key[0] === 'codeReviewerGitLabSkippedRepositories' ? undefined : cache
  );
  setQueryDataMock.mockImplementation(
    (_key: unknown, updater: TestConfigCacheUpdater | boolean) => {
      if (typeof updater === 'function') {
        cache = updater(cache);
        return cache;
      }
      return updater;
    }
  );
  return () => cache;
}

describe('useSaveReviewConfig coalesced debounce', () => {
  it('coalesces three rapid save.mutate edits into a single PATCH request', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'performance'] });
    save.mutate({ reviewStyle: 'strict' });
    save.mutate({ focusAreas: ['security', 'performance', 'bugs'] });

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      platform: 'github',
      focusAreas: ['security', 'performance', 'bugs'],
      reviewStyle: 'strict',
    });
  });

  it('applies optimistic updates synchronously and flushes rapid edits as one PATCH', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'performance'] });
    expect(cache()?.focusAreas).toEqual(['security', 'performance']);
    save.mutate({ reviewStyle: 'strict' });
    expect(cache()?.reviewStyle).toBe('strict');
    save.mutate({ focusAreas: ['security', 'performance', 'bugs'] });
    expect(cache()?.focusAreas).toEqual(['security', 'performance', 'bugs']);

    expect(personalPatchMutateMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      platform: 'github',
      focusAreas: ['security', 'performance', 'bugs'],
      reviewStyle: 'strict',
    });
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('rolls back all merged keys to the pre-burst baseline with one toast on failure', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    personalPatchMutateMock.mockResolvedValue({ success: false, webhookSync: null });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    save.mutate({ reviewStyle: 'strict' });
    expect(cache()).toEqual({ focusAreas: ['security', 'bugs'], reviewStyle: 'strict' });

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(cache()).toEqual({ focusAreas: ['security'], reviewStyle: 'balanced' });
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
  });

  it('sends a patch whose field value matches the cached value', async () => {
    vi.useFakeTimers();
    installStatefulCache({ selectedRepositoryIds: [7] });
    const { save } = getSaveHook('org-1', 'gitlab');

    save.mutate({ selectedRepositoryIds: [7] });
    save.mutate({ selectedRepositoryIds: [7] });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(orgPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      platform: 'gitlab',
      selectedRepositoryIds: [7],
      autoConfigureWebhooks: true,
    });
  });

  it('flushes mutateAsync immediately and merges the pending debounced patch', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await save.mutateAsync({ reviewStyle: 'strict' });

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      platform: 'github',
      focusAreas: ['security', 'bugs'],
      reviewStyle: 'strict',
    });
    expect(cache()).toEqual({ focusAreas: ['security', 'bugs'], reviewStyle: 'strict' });

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
  });

  it('flushes a pending config edit before the toggle joins the save chain', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const { toggle } = getToggleHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await toggle.mutateAsync({ isEnabled: true });

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toMatchObject({
      focusAreas: ['security', 'bugs'],
    });
    expect(personalToggleMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      personalToggleMutateMock.mock.invocationCallOrder[0] ?? 0
    );

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
  });

  it('defers settle until a newer debounced batch settles, then settles once', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    const firstGate = makeTestGate<unknown>({ success: true, webhookSync: null });
    orgPatchMutateMock.mockReturnValueOnce(firstGate.promise);
    const { save } = getSaveHook('org-1', 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);

    save.mutate({ reviewStyle: 'strict' });
    firstGate.resolve({ success: true, webhookSync: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    expect(reconcileFirstPageMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(2);
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(reconcileFirstPageMock).toHaveBeenCalledTimes(1);
  });

  it('sends a tap after its sender was evicted from the idle cache', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    personalPatchMutateMock.mockClear();

    vi.advanceTimersByTime(REVIEW_CONFIG_SAVE_SENDER_IDLE_TTL_MS + 1);
    getReviewConfigSaveSender('org-other:github', currentAuthEpoch());
    expect(reviewConfigSaveSenderCount()).toBe(1);

    save.mutate({ reviewStyle: 'strict' });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      platform: 'github',
      reviewStyle: 'strict',
    });
    expect(cache()?.reviewStyle).toBe('strict');
  });

  it('dispatches an armed edit to its original scope after a re-render switches the shared observer', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'] });
    sharedObserverEnabled = true;
    const first = getSaveHook('org-1', 'github');
    const second = getSaveHook('org-2', 'github');
    expect(second.options).not.toBe(first.options);

    first.save.mutate({ focusAreas: ['security', 'bugs'] });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(orgPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      platform: 'github',
      focusAreas: ['security', 'bugs'],
    });
    expect(getReviewConfigSaveSender('org-1:github', currentAuthEpoch()).inFlight).toBe(0);
  });

  it('keeps a newer optimistic edit when an older batch fails and rolls back to the pre-burst baseline when the newer batch also fails', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'] });
    const firstGate = makeTestGate<unknown>({ success: true, webhookSync: null });
    personalPatchMutateMock.mockReturnValueOnce(firstGate.promise);
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);

    save.mutate({ focusAreas: ['security', 'bugs', 'style'] });
    expect(cache()?.focusAreas).toEqual(['security', 'bugs', 'style']);

    firstGate.resolve({ success: false, webhookSync: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(cache()?.focusAreas).toEqual(['security', 'bugs', 'style']);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();

    personalPatchMutateMock.mockResolvedValueOnce({ success: false, webhookSync: null });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(2);
    expect(personalPatchMutateMock.mock.calls[1]?.[0]).toEqual({
      platform: 'github',
      focusAreas: ['security', 'bugs', 'style'],
    });
    expect(cache()?.focusAreas).toEqual(['security']);
  });

  it('does not re-apply a dispatched patch over a newer tap while cancelQueries is pending', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'] });
    const cancelGate = makeTestGate<undefined>(undefined);
    let cancelCall = 0;
    cancelQueriesMock.mockImplementation(() => {
      cancelCall += 1;
      // Call 1: the tap's optimistic update. Call 2: the coalesced chain
      // reservation. Call 3: the mutation's onMutate, which this test gates.
      return cancelCall === 3 ? cancelGate.promise : Promise.resolve(undefined);
    });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(cancelQueriesMock).toHaveBeenCalledTimes(3);

    save.mutate({ focusAreas: ['security', 'style'] });
    expect(cache()?.focusAreas).toEqual(['security', 'style']);

    cancelGate.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache()?.focusAreas).toEqual(['security', 'style']);
  });

  it('returns the typed save result and forwards per-call success options', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'] });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const onMutateSuccess = vi.fn();
    const onAsyncSuccess = vi.fn();

    save.mutate(
      { reviewStyle: 'strict' },
      {
        onSuccess: () => {
          onMutateSuccess();
        },
      }
    );
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(onMutateSuccess).toHaveBeenCalledTimes(1);

    const result = await save.mutateAsync(
      { focusAreas: ['security', 'bugs'] },
      {
        onSuccess: () => {
          onAsyncSuccess();
        },
      }
    );
    expect(result.success).toBe(true);
    expect(onAsyncSuccess).toHaveBeenCalledTimes(1);
  });

  it('runs every merged tap callback when rapid edits coalesce', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const firstSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const firstError = vi.fn<NonNullable<MutationCallOptions['onError']>>();
    const firstSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();
    const secondSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();

    save.mutate(
      { focusAreas: ['security', 'bugs'] },
      { onSuccess: firstSuccess, onError: firstError, onSettled: firstSettled }
    );
    save.mutate({ reviewStyle: 'strict' });
    save.mutate({ gateThreshold: 'critical' }, { onSuccess: secondSuccess });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(firstSuccess).toHaveBeenCalledTimes(1);
    expect(firstError).not.toHaveBeenCalled();
    expect(firstSettled).toHaveBeenCalledTimes(1);
    expect(secondSuccess).toHaveBeenCalledTimes(1);
  });

  it('runs merged error callbacks once when a coalesced save fails', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    personalPatchMutateMock.mockResolvedValueOnce({ success: false, webhookSync: null });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const firstError = vi.fn<NonNullable<MutationCallOptions['onError']>>();
    const firstSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();
    const secondError = vi.fn<NonNullable<MutationCallOptions['onError']>>();

    save.mutate(
      { focusAreas: ['security', 'bugs'] },
      { onError: firstError, onSettled: firstSettled }
    );
    await expect(
      save.mutateAsync({ reviewStyle: 'strict' }, { onError: secondError })
    ).rejects.toThrow();

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(firstError).toHaveBeenCalledTimes(1);
    expect(secondError).toHaveBeenCalledTimes(1);
    expect(firstSettled).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
  });

  it('runs a pending debounced tap callback when mutateAsync flushes the burst', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const debouncedSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const debouncedSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();
    const immediateSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();

    save.mutate(
      { focusAreas: ['security', 'bugs'] },
      { onSuccess: debouncedSuccess, onSettled: debouncedSettled }
    );
    await save.mutateAsync({ reviewStyle: 'strict' }, { onSuccess: immediateSuccess });

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      platform: 'github',
      focusAreas: ['security', 'bugs'],
      reviewStyle: 'strict',
    });
    expect(debouncedSuccess).toHaveBeenCalledTimes(1);
    expect(immediateSuccess).toHaveBeenCalledTimes(1);
    expect(debouncedSettled).toHaveBeenCalledTimes(1);
  });

  it('rejects mutateAsync with AccountChangedError after the auth epoch advances', async () => {
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    bumpAuthEpoch();

    await expect(save.mutateAsync({ reviewStyle: 'strict' })).rejects.toBeInstanceOf(
      AccountChangedError
    );
    expect(personalPatchMutateMock).not.toHaveBeenCalled();
  });

  it('keeps a toggle behind a debounced dispatch whose cancellation is pending', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const cancelGate = makeTestGate<undefined>(undefined);
    cancelQueriesMock.mockReturnValueOnce(undefined).mockReturnValueOnce(cancelGate.promise);
    const { save } = getSaveHook('org-1', 'github');
    const { toggle } = getToggleHook('org-1', 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    const pendingToggle = toggle.mutateAsync({ isEnabled: true });
    expect(orgPatchMutateMock).not.toHaveBeenCalled();
    expect(orgToggleMutateMock).not.toHaveBeenCalled();

    cancelGate.resolve(undefined);
    await pendingToggle;

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(orgToggleMutateMock).toHaveBeenCalledTimes(1);
    expect(orgPatchMutateMock.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      orgToggleMutateMock.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('keeps a toggle behind a mutateAsync dispatch whose cancellation is pending', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const cancelGate = makeTestGate<undefined>(undefined);
    cancelQueriesMock.mockReturnValueOnce(undefined).mockReturnValueOnce(cancelGate.promise);
    const { save } = getSaveHook('org-1', 'github');
    const { toggle } = getToggleHook('org-1', 'github');

    const pendingSave = save.mutateAsync({ focusAreas: ['security', 'bugs'] });
    const pendingToggle = toggle.mutateAsync({ isEnabled: true });
    expect(orgPatchMutateMock).not.toHaveBeenCalled();
    expect(orgToggleMutateMock).not.toHaveBeenCalled();

    cancelGate.resolve(undefined);
    await Promise.all([pendingSave, pendingToggle]);

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(orgToggleMutateMock).toHaveBeenCalledTimes(1);
    expect(orgPatchMutateMock.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      orgToggleMutateMock.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('preserves two rapid toggles in user-action order behind a flushed save', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const saveGate = makeTestGate<unknown>({ success: true, webhookSync: null });
    orgPatchMutateMock.mockReturnValueOnce(saveGate.promise);
    const { save } = getSaveHook('org-1', 'github');
    const { toggle } = getToggleHook('org-1', 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    const first = toggle.mutateAsync({ isEnabled: true });
    const second = toggle.mutateAsync({ isEnabled: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(orgToggleMutateMock).not.toHaveBeenCalled();

    saveGate.resolve({ success: true, webhookSync: null });
    await Promise.all([first, second]);

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(orgToggleMutateMock.mock.calls.map(call => call[0])).toEqual([
      expect.objectContaining({ isEnabled: true }),
      expect.objectContaining({ isEnabled: false }),
    ]);
    expect(orgPatchMutateMock.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      orgToggleMutateMock.mock.invocationCallOrder[0] ?? 0
    );
    expect(orgToggleMutateMock.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      orgToggleMutateMock.mock.invocationCallOrder[1] ?? 0
    );
  });

  it('rolls back a failed toggle after its flushed save succeeds', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    personalToggleMutateMock.mockRejectedValueOnce(new Error('toggle failed'));
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const { toggle } = getToggleHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await expect(toggle.mutateAsync({ isEnabled: true })).rejects.toThrow('toggle failed');

    expect(cache()?.focusAreas).toEqual(['security', 'bugs']);
    expect(cache()?.isEnabled).toBe(false);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
  });

  it('defers a flushed save settle until its toggle settles once', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const toggleGate = makeTestGate<unknown>({ success: true });
    orgToggleMutateMock.mockReturnValueOnce(toggleGate.promise);
    const { save } = getSaveHook('org-1', 'github');
    const { toggle } = getToggleHook('org-1', 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    const pending = toggle.mutateAsync({ isEnabled: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    expect(reconcileFirstPageMock).not.toHaveBeenCalled();

    toggleGate.resolve({ success: true });
    await pending;
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(reconcileFirstPageMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a successful toggle while rolling back a failed flushed save', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    orgPatchMutateMock.mockResolvedValueOnce({ success: false, webhookSync: null });
    orgToggleMutateMock.mockResolvedValueOnce({ success: true });
    const { save } = getSaveHook('org-1', 'github');
    const { toggle } = getToggleHook('org-1', 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    await toggle.mutateAsync({ isEnabled: true });

    expect(cache()).toEqual({ focusAreas: ['security'], isEnabled: true });
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(reconcileFirstPageMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the save mutation callbacks and settlement when a toggle flushes the patch', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const onSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const onError = vi.fn<NonNullable<MutationCallOptions['onError']>>();
    const onSettled = vi.fn<(data?: unknown, error?: unknown) => void>();
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const { toggle } = getToggleHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] }, { onSuccess, onError, onSettled });
    await toggle.mutateAsync({ isEnabled: true });

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled.mock.calls[0]?.[1]).toBeNull();
    expect(cache()).toEqual({ focusAreas: ['security', 'bugs'], isEnabled: true });
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
  });

  it('reports a failed toggle-flushed save through its callbacks and rolls back once', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    personalPatchMutateMock.mockResolvedValueOnce({ success: false, webhookSync: null });
    const onSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const onError = vi.fn<NonNullable<MutationCallOptions['onError']>>();
    const onSettled = vi.fn<(data?: unknown, error?: unknown) => void>();
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const { toggle } = getToggleHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] }, { onSuccess, onError, onSettled });
    await toggle.mutateAsync({ isEnabled: true });

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled.mock.calls[0]?.[1]).toBeInstanceOf(Error);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(cache()).toEqual({ focusAreas: ['security'], isEnabled: true });
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
  });

  it('captures the pre-toggle burst at the call boundary while toggle cancellation is pending', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const cancelGate = makeTestGate<undefined>(undefined);
    let gateCancellation = false;
    cancelQueriesMock.mockImplementation(() =>
      gateCancellation ? cancelGate.promise : Promise.resolve(undefined)
    );
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const { toggle } = getToggleHook(PERSONAL_SCOPE, 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    gateCancellation = true;
    const pendingToggle = toggle.mutateAsync({ isEnabled: true });
    expect(personalPatchMutateMock).not.toHaveBeenCalled();

    // A later edit must stay after the toggle instead of merging into the
    // pre-toggle burst while the toggle's cancellation is pending.
    save.mutate({ reviewStyle: 'strict' });
    expect(cache()?.reviewStyle).toBe('strict');
    cancelGate.resolve(undefined);
    gateCancellation = false;
    await pendingToggle;

    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.calls[0]?.[0]).toEqual({
      platform: 'github',
      focusAreas: ['security', 'bugs'],
    });
    expect(personalToggleMutateMock).toHaveBeenCalledTimes(1);
    expect(personalPatchMutateMock.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      personalToggleMutateMock.mock.invocationCallOrder[0] ?? 0
    );

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(personalPatchMutateMock).toHaveBeenCalledTimes(2);
    expect(personalPatchMutateMock.mock.calls[1]?.[0]).toEqual({
      platform: 'github',
      reviewStyle: 'strict',
    });
    expect(personalToggleMutateMock.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      personalPatchMutateMock.mock.invocationCallOrder[1] ?? 0
    );
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(cache()?.reviewStyle).toBe('strict');
  });

  it('ends the original scope toggle write and settles that scope after the observer switches', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const { save } = getSaveHook('org-1', 'github');
    save.mutate({ focusAreas: ['security', 'bugs'] });

    sharedObserverEnabled = true;
    const toggleGate = makeTestGate<unknown>({ success: true });
    orgToggleMutateMock.mockReturnValueOnce(toggleGate.promise);
    const first = getToggleHook('org-1', 'github');
    const pending = first.toggle.mutateAsync({ isEnabled: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(orgToggleMutateMock).toHaveBeenCalledTimes(1);

    getToggleHook('org-2', 'github');
    toggleGate.resolve({ success: true });
    await pending;

    expect(getReviewConfigSaveSender('org-1:github', currentAuthEpoch()).toggleWrites).toBe(0);
    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      'org-1',
    ]);
  });

  it('defers a toggle settle when a newer save burst is pending', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], isEnabled: false });
    const toggleGate = makeTestGate<unknown>({ success: true });
    orgToggleMutateMock.mockReturnValueOnce(toggleGate.promise);
    const { save } = getSaveHook('org-1', 'github');
    const { toggle } = getToggleHook('org-1', 'github');

    save.mutate({ focusAreas: ['security', 'bugs'] });
    const pending = toggle.mutateAsync({ isEnabled: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).not.toHaveBeenCalled();

    save.mutate({ reviewStyle: 'strict' });
    expect(cache()?.reviewStyle).toBe('strict');
    toggleGate.resolve({ success: true });
    await pending;

    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    expect(reconcileFirstPageMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(2);
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(reconcileFirstPageMock).toHaveBeenCalledTimes(1);
    expect(cache()?.reviewStyle).toBe('strict');
  });

  it('refuses a stale toggle callback after an epoch bump and observer rebind without touching the new account', async () => {
    const cache = installStatefulCache({ isEnabled: false });
    sharedObserverEnabled = true;
    const oldAccount = getToggleHook('00000000-0000-4000-8000-000000000001', 'github');

    bumpAuthEpoch();
    const newAccount = getToggleHook('00000000-0000-4000-8000-000000000002', 'github');
    expect(newAccount.options).not.toBe(oldAccount.options);

    oldAccount.toggle.mutate({ isEnabled: true });
    await Promise.resolve();
    await expect(oldAccount.toggle.mutateAsync({ isEnabled: true })).rejects.toBeInstanceOf(
      AccountChangedError
    );

    expect(orgToggleMutateMock).not.toHaveBeenCalled();
    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(cache()?.isEnabled).toBe(false);
    expect(newAccount.toggle.status).toBe('idle');
    expect(sharedObserverSnapshot).toEqual({
      isPending: false,
      status: 'idle',
      variables: undefined,
    });

    // Also verify active sign-out refuses both wrappers before invoking the observer.
    setSignOutActive(true);
    newAccount.toggle.mutate({ isEnabled: true });
    await Promise.resolve();
    await expect(newAccount.toggle.mutateAsync({ isEnabled: true })).rejects.toBeInstanceOf(
      AccountChangedError
    );
    expect(orgToggleMutateMock).not.toHaveBeenCalled();
    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(sharedObserverSnapshot).toEqual({
      isPending: false,
      status: 'idle',
      variables: undefined,
    });
  });

  it('keeps a new scope slow mutateAsync and its callbacks intact when an earlier scope debounced save fires', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    sharedObserverEnabled = true;

    const scopeA = '00000000-0000-4000-8000-000000000001';
    const scopeB = '00000000-0000-4000-8000-000000000002';
    const scopeBGate = makeTestGate<unknown>({ success: true, webhookSync: null });
    orgPatchMutateMock.mockImplementation((input: OrgPatch) =>
      input.organizationId === scopeB
        ? scopeBGate.promise
        : Promise.resolve({ success: true, webhookSync: null })
    );

    const first = getSaveHook(scopeA, 'github');
    first.save.mutate({ focusAreas: ['security', 'bugs'] });

    const second = getSaveHook(scopeB, 'github');
    const onScopeBSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const onScopeBSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();
    const pendingB = second.save.mutateAsync(
      { reviewStyle: 'strict' },
      { onSuccess: onScopeBSuccess, onSettled: onScopeBSettled }
    );

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(orgPatchMutateMock).toHaveBeenCalledWith({
      organizationId: scopeA,
      platform: 'github',
      focusAreas: ['security', 'bugs'],
    });
    expect(sharedObserverSnapshot).toEqual({
      isPending: true,
      status: 'pending',
      variables: { reviewStyle: 'strict' },
    });

    scopeBGate.resolve({ success: true, webhookSync: null });
    await pendingB;

    expect(onScopeBSuccess).toHaveBeenCalledTimes(1);
    expect(onScopeBSettled).toHaveBeenCalledTimes(1);
    expect(sharedObserverSnapshot).toEqual({
      isPending: false,
      status: 'success',
      variables: { reviewStyle: 'strict' },
    });
  });

  it('runs per-call callbacks for overlapping debounced batches on the shared observer', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'] });
    sharedObserverEnabled = true;
    const firstGate = makeTestGate<unknown>({ success: true, webhookSync: null });
    orgPatchMutateMock.mockReturnValueOnce(firstGate.promise);
    const { save } = getSaveHook('org-1', 'github');
    const firstSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const firstSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();
    const secondSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const secondSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();

    save.mutate(
      { focusAreas: ['security', 'bugs'] },
      { onSuccess: firstSuccess, onSettled: firstSettled }
    );
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);

    // The second batch starts on the same observer while the first PATCH is
    // still in flight; the save chain still serializes the two requests.
    save.mutate({ reviewStyle: 'strict' }, { onSuccess: secondSuccess, onSettled: secondSettled });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(sharedObserverSnapshot).toEqual({
      isPending: true,
      status: 'pending',
      variables: { reviewStyle: 'strict' },
    });

    firstGate.resolve({ success: true, webhookSync: null });
    await vi.advanceTimersByTimeAsync(0);

    expect(orgPatchMutateMock).toHaveBeenCalledTimes(2);
    expect(firstSuccess).toHaveBeenCalledTimes(1);
    expect(firstSettled).toHaveBeenCalledTimes(1);
    expect(secondSuccess).toHaveBeenCalledTimes(1);
    expect(secondSettled).toHaveBeenCalledTimes(1);
  });

  it('runs per-call callbacks for overlapping toggles on the shared observer', async () => {
    installStatefulCache({ isEnabled: false });
    sharedObserverEnabled = true;
    const { toggle } = getToggleHook(PERSONAL_SCOPE, 'github');
    const firstSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const firstSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();
    const secondSuccess = vi.fn<NonNullable<MutationCallOptions['onSuccess']>>();
    const secondSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();

    const first = toggle.mutateAsync(
      { isEnabled: true },
      { onSuccess: firstSuccess, onSettled: firstSettled }
    );
    const second = toggle.mutateAsync(
      { isEnabled: false },
      { onSuccess: secondSuccess, onSettled: secondSettled }
    );
    await Promise.all([first, second]);

    const expectedCallbackContext = {
      client: queryClientMock,
      meta: undefined,
      mutationKey: ['toggleReviewer', `${PERSONAL_SCOPE}:github`, currentAuthEpoch()],
    };
    expect(personalToggleMutateMock).toHaveBeenCalledTimes(2);
    expect(firstSuccess).toHaveBeenCalledExactlyOnceWith(
      { success: true },
      expect.objectContaining({ isEnabled: true }),
      expect.anything(),
      expectedCallbackContext
    );
    expect(firstSettled).toHaveBeenCalledExactlyOnceWith(
      { success: true },
      null,
      expect.objectContaining({ isEnabled: true }),
      expect.anything(),
      expectedCallbackContext
    );
    expect(secondSuccess).toHaveBeenCalledExactlyOnceWith(
      { success: true },
      expect.objectContaining({ isEnabled: false }),
      expect.anything(),
      expectedCallbackContext
    );
    expect(secondSettled).toHaveBeenCalledExactlyOnceWith(
      { success: true },
      null,
      expect.objectContaining({ isEnabled: false }),
      expect.anything(),
      expectedCallbackContext
    );
  });

  it('passes the mutation function context to per-call toggle error callbacks', async () => {
    installStatefulCache({ isEnabled: false });
    const failure = new Error('Network request failed');
    orgToggleMutateMock.mockRejectedValueOnce(failure);
    const { toggle } = getToggleHook('org-1', 'github');
    const onError = vi.fn<NonNullable<MutationCallOptions['onError']>>();
    const onSettled = vi.fn<NonNullable<MutationCallOptions['onSettled']>>();

    await expect(toggle.mutateAsync({ isEnabled: true }, { onError, onSettled })).rejects.toThrow(
      failure
    );

    const expectedCallbackContext = {
      client: queryClientMock,
      meta: undefined,
      mutationKey: ['toggleReviewer', 'org-1:github', currentAuthEpoch()],
    };
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      failure,
      expect.objectContaining({ isEnabled: true }),
      expect.anything(),
      expectedCallbackContext
    );
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(
      undefined,
      failure,
      expect.objectContaining({ isEnabled: true }),
      expect.anything(),
      expectedCallbackContext
    );
  });

  it('rolls back a coalesced save failure that settles during a transient sign-out', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ focusAreas: ['security'], reviewStyle: 'balanced' });
    const gate = makeTestGate<unknown>({ success: false, webhookSync: null });
    personalPatchMutateMock.mockReturnValueOnce(gate.promise);
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');

    save.mutate({ reviewStyle: 'strict' });
    expect(cache()?.reviewStyle).toBe('strict');
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(personalPatchMutateMock).toHaveBeenCalledTimes(1);

    setSignOutActive(true);
    gate.reject(new Error('Network request failed'));
    await vi.advanceTimersByTimeAsync(0);

    // The failed sign-out restores the session without an epoch bump, so the
    // optimistic value that never reached the server must be rolled back.
    expect(cache()?.reviewStyle).toBe('balanced');
    expect(toastErrorMock).not.toHaveBeenCalled();
    setSignOutActive(false);
    expect(cache()?.reviewStyle).toBe('balanced');
  });

  it('keeps an accepted coalesced save and its webhook warning when a transient sign-out begins in flight', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ selectedRepositoryIds: [3] });
    const gate = makeTestGate<unknown>({ success: true, webhookSync: null });
    orgPatchMutateMock.mockReturnValueOnce(gate.promise);
    const { save } = getSaveHook('org-1', 'gitlab');

    save.mutate({ selectedRepositoryIds: [7] });
    expect(cache()?.selectedRepositoryIds).toEqual([7]);
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(orgPatchMutateMock).toHaveBeenCalledTimes(1);

    setSignOutActive(true);
    gate.resolve({
      success: true,
      webhookSync: { errors: ['repo 7 webhook sync failed'] },
    });
    await vi.advanceTimersByTimeAsync(0);

    // The server accepted the edit and the sign-out may still fail and restore
    // this same session/cache, so the optimistic value and the authoritative
    // webhook warning both stay.
    expect(cache()?.selectedRepositoryIds).toEqual([7]);
    expect(setQueryDataMock).toHaveBeenCalledWith(
      ['codeReviewerGitLabWebhookWarning', 'org-1', 'gitlab'],
      true
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
    setSignOutActive(false);
    expect(cache()?.selectedRepositoryIds).toEqual([7]);
  });

  it('routes a detached coalesced save failure through the mutation cache error path', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'] });
    sharedObserverEnabled = true;
    const scopeA = '00000000-0000-4000-8000-000000000001';
    const scopeB = '00000000-0000-4000-8000-000000000002';
    const failure = new Error('Network request failed');
    orgPatchMutateMock.mockImplementation((input: OrgPatch) =>
      input.organizationId === scopeA
        ? Promise.reject(failure)
        : Promise.resolve({ success: true, webhookSync: null })
    );

    const first = getSaveHook(scopeA, 'github');
    first.save.mutate({ focusAreas: ['security', 'bugs'] });
    getSaveHook(scopeB, 'github');

    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(0);

    expect(orgPatchMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: scopeA })
    );
    expect(reportMutationCacheErrorMock).toHaveBeenCalledTimes(1);
    expect(reportMutationCacheErrorMock).toHaveBeenCalledWith(failure);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
  });

  it('does not treat a speculative render for another scope as the committed observer owner', async () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'] });
    sharedObserverEnabled = true;
    const scopeA = '00000000-0000-4000-8000-000000000001';
    const scopeB = '00000000-0000-4000-8000-000000000002';
    const gate = makeTestGate<unknown>({ success: true, webhookSync: null });
    orgPatchMutateMock.mockReturnValueOnce(gate.promise);

    const committed = getSaveHook(scopeA, 'github');
    deferredRenderEffects.defer = true;
    getSaveHook(scopeB, 'github');
    deferredRenderEffects.defer = false;

    committed.save.mutate({ focusAreas: ['security', 'bugs'] });
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);

    expect(sharedObserverSnapshot).toEqual({
      isPending: true,
      status: 'pending',
      variables: { focusAreas: ['security', 'bugs'] },
    });

    gate.resolve({ success: true, webhookSync: null });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('reports an armed debounced save as pending before it dispatches', () => {
    vi.useFakeTimers();
    installStatefulCache({ focusAreas: ['security'] });
    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    expect(save.isPending).toBe(false);
    expect(externalStoreSubscriptions.unsubscribers).toHaveLength(1);

    save.mutate({ reviewStyle: 'strict' });
    expect(externalStoreSubscriptions.notifications).toBeGreaterThan(0);

    const armed = getSaveHook(PERSONAL_SCOPE, 'github');
    expect(armed.save.isPending).toBe(true);
    expect(armed.save.status).toBe('pending');
  });

  it('rolls back a failed toggle even when an unrelated config edit was tapped while the toggle was in flight', async () => {
    vi.useFakeTimers();
    const cache = installStatefulCache({ isEnabled: false, reviewStyle: 'balanced' });
    const toggleGate = makeTestGate<unknown>({ success: true });
    personalToggleMutateMock.mockReturnValueOnce(toggleGate.promise);
    personalPatchMutateMock.mockRejectedValueOnce(new Error('Network request failed'));

    const { save } = getSaveHook(PERSONAL_SCOPE, 'github');
    const { toggle } = getToggleHook(PERSONAL_SCOPE, 'github');

    const pendingToggle = toggle.mutateAsync({ isEnabled: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(cache()).toEqual({ isEnabled: true, reviewStyle: 'balanced' });

    // An unrelated config tap advances the config cache while the toggle is in flight.
    save.mutate({ reviewStyle: 'strict' });
    expect(cache()).toEqual({ isEnabled: true, reviewStyle: 'strict' });

    // The toggle fails; onError must restore isEnabled even though save is pending
    // and onSettled defers the config refetch until the save finishes.
    toggleGate.reject(new Error('Network request failed'));
    await expect(pendingToggle).rejects.toThrow('Network request failed');
    expect(cache()).toEqual({ isEnabled: false, reviewStyle: 'strict' });
    expect(invalidateQueriesMock).not.toHaveBeenCalled();

    // Even when the later save also fails offline (no refetch can repair cache),
    // both fields end restored to their pre-edit values.
    await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    expect(cache()).toEqual({ isEnabled: false, reviewStyle: 'balanced' });
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
  });
});
