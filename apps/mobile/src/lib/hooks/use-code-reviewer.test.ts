/* eslint-disable max-lines -- one file for the save/toggle serialization and generation-guard rollback suites */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type ConfigPatch, PERSONAL_SCOPE } from '@/lib/code-reviewer-config';
import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';

import {
  useGitHubStatus,
  useGitLabStatus,
  useReviewConfig,
  useSaveReviewConfig,
  useToggleReviewer,
} from './use-code-reviewer';

/** A tRPC client rejection, as `readTrpcErrorField` reads it. */
function makeServerError(code: string, message: string): Error {
  return Object.assign(new Error(message), { data: { code, message } });
}

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onMutate?: (vars: unknown) => Promise<unknown> | unknown;
  onError?: (error: unknown, vars?: unknown, context?: unknown) => void;
  onSettled?: (
    ...args: [data?: unknown, error?: unknown, vars?: unknown, context?: unknown]
  ) => Promise<void> | void;
  onSuccess?: (data: unknown) => void;
  scope?: { id: string };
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
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const queryClientMock = {
  cancelQueries: cancelQueriesMock,
  getQueryData: getQueryDataMock,
  setQueryData: setQueryDataMock,
  invalidateQueries: invalidateQueriesMock,
};

let lastCapturedOptions: MutationOptions | null = null;
const queryCalls: { queryKey?: unknown[]; enabled?: boolean }[] = [];

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    return { mutate: vi.fn() };
  },
  useQuery: (options: { queryKey?: unknown[]; enabled?: boolean }) => {
    queryCalls.push(options);
    return { data: undefined };
  },
  useQueryClient: () => queryClientMock,
  hashKey: (key: unknown) => JSON.stringify(key),
}));

// `use-code-reviewer` settles its writes through `settleReviewerWrite`, which
// reconciles the organization audit log for an organization scope. Only that
// one export is replaced, so the rest of the module stays real and the call is
// recorded without touching a query cache this suite never builds.
vi.mock('@/lib/query/infinite-retention', async importOriginal => {
  const actual = await importOriginal<typeof InfiniteRetentionModule>();
  return { ...actual, reconcileFirstPage: reconcileFirstPageMock };
});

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

beforeEach(() => {
  lastCapturedOptions = null;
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
  reconcileFirstPageMock.mockClear();
  billing.canManage = false;
  billing.action = undefined;
  // Default: each patch mutate resolves to a successful payload. Tests
  // override per-case when they need a different outcome.
  personalPatchMutateMock.mockResolvedValue({ success: true, webhookSync: null });
  orgPatchMutateMock.mockResolvedValue({ success: true, webhookSync: null });
  personalToggleMutateMock.mockResolvedValue({ success: true });
  orgToggleMutateMock.mockResolvedValue({ success: true });
});

afterEach(() => {
  setSignOutActive(false);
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
    expect(org?.enabled).toBe(false);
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
    // The config invalidation this write already made stays exactly as it was.
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['organizations', 'reviewAgent', 'getReviewConfig'],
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
      queryKey: ['organizations', 'reviewAgent', 'getReviewConfig'],
    });
  });

  it('the toggle reconciles nothing on the audit log for the personal scope', async () => {
    const opts = getToggleOptions(PERSONAL_SCOPE, 'github');

    await opts.onSettled?.();

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    // The personal config read is still invalidated.
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['personalReviewAgent', 'getReviewConfig'],
    });
  });

  it('the config save reconciles nothing on the audit log for the personal scope', async () => {
    const opts = getSaveOptions(PERSONAL_SCOPE, 'github');

    await opts.onSettled?.();

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['personalReviewAgent', 'getReviewConfig'],
    });
  });
});
