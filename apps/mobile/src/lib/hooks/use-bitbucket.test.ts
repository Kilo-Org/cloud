import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';

import {
  useBitbucketReadiness,
  useConnectBitbucket,
  useDisconnectBitbucket,
  useReplaceBitbucketToken,
  useSelectBitbucketWorkspace,
} from './use-bitbucket';

type MutationOptions = {
  mutationFn?: (vars: never) => Promise<unknown>;
  onSuccess?: () => Promise<void>;
};

const invalidateQueriesMock = vi.fn(() => Promise.resolve());
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const connectMutateMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ success: true })));
const replaceTokenMutateMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ success: true })));
const selectWorkspaceMutateMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ success: true })));
const disconnectMutateMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ success: true })));

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const queryClientMock = { invalidateQueries: invalidateQueriesMock };

let lastCapturedOptions: MutationOptions | null = null;
let lastQueryOptions: { enabled?: boolean } | null = null;

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQuery: (opts: { enabled?: boolean }) => {
    lastQueryOptions = opts;
    return { data: undefined };
  },
  useQueryClient: () => queryClientMock,
}));

// The real module stays loaded (its probe never runs here); only the reconcile
// is replaced, so it records the call instead of touching a query cache this
// suite never builds.
vi.mock('@/lib/query/infinite-retention', async importOriginal => {
  const actual = await importOriginal<typeof InfiniteRetentionModule>();
  return { ...actual, reconcileFirstPage: reconcileFirstPageMock };
});

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      reviewAgent: {
        getBitbucketReadiness: {
          queryKey: (input: unknown) => ['readiness', input],
          queryOptions: () => ({ queryKey: ['readiness'] }),
        },
      },
      cloudAgentNext: {
        listBitbucketRepositories: { queryKey: (input: unknown) => ['repositories', input] },
      },
      bitbucket: { getStatus: { queryKey: (input: unknown) => ['status', input] } },
    },
    platformIntegrations: { listSetupStatus: { queryKey: (input: unknown) => ['setup', input] } },
  }),
  trpcClient: {
    organizations: {
      bitbucket: {
        connect: { mutate: connectMutateMock },
        disconnect: { mutate: disconnectMutateMock },
        replaceToken: { mutate: replaceTokenMutateMock },
        selectWorkspace: { mutate: selectWorkspaceMutateMock },
      },
    },
  },
}));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PERSONAL_SCOPE = 'personal';

function connectOptions(scope: string): MutationOptions {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useConnectBitbucket(scope);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useConnectBitbucket were not captured');
  }
  return lastCapturedOptions;
}

function readinessOptions(scope: string, enabled?: boolean): { enabled?: boolean } {
  lastQueryOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useBitbucketReadiness(scope, enabled);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastQueryOptions) {
    throw new Error('query options for useBitbucketReadiness were not captured');
  }
  return lastQueryOptions;
}

function replaceTokenOptions(scope: string): MutationOptions {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useReplaceBitbucketToken(scope);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useReplaceBitbucketToken were not captured');
  }
  return lastCapturedOptions;
}

function selectWorkspaceOptions(scope: string): MutationOptions {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useSelectBitbucketWorkspace(scope);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useSelectBitbucketWorkspace were not captured');
  }
  return lastCapturedOptions;
}

function disconnectOptions(scope: string): MutationOptions {
  lastCapturedOptions = null;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  useDisconnectBitbucket(scope);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error('mutation options for useDisconnectBitbucket were not captured');
  }
  return lastCapturedOptions;
}

beforeEach(() => {
  lastCapturedOptions = null;
  lastQueryOptions = null;
  invalidateQueriesMock.mockClear();
  reconcileFirstPageMock.mockClear();
  connectMutateMock.mockClear();
  replaceTokenMutateMock.mockClear();
  selectWorkspaceMutateMock.mockClear();
  disconnectMutateMock.mockClear();
});

describe('useBitbucketReadiness enablement', () => {
  it('enables the org readiness query by default', () => {
    expect(readinessOptions(ORG_ID).enabled).toBe(true);
  });

  it('disables the query when the caller opts out', () => {
    expect(readinessOptions(ORG_ID, false).enabled).toBe(false);
  });

  it('keeps the query disabled for the personal scope', () => {
    expect(readinessOptions(PERSONAL_SCOPE).enabled).toBe(false);
    expect(readinessOptions(PERSONAL_SCOPE, true).enabled).toBe(false);
  });
});

describe('useConnectBitbucket audit log refresh', () => {
  it('reconciles the audit log page one for an organization scope', async () => {
    await connectOptions(ORG_ID).onSuccess?.();

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    // The stale-read refreshes this hook already made stay exactly as they were.
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(5);
  });

  it('leaves the audit log alone for the personal scope', async () => {
    await connectOptions(PERSONAL_SCOPE).onSuccess?.();

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    // The connection refreshes still run: only the audit reconcile is scoped.
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(5);
  });
});

describe('useReplaceBitbucketToken audit log refresh', () => {
  it('reconciles the audit log page one for an organization scope', async () => {
    await replaceTokenOptions(ORG_ID).onSuccess?.();

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(5);
  });

  it('leaves the audit log alone for the personal scope', async () => {
    await replaceTokenOptions(PERSONAL_SCOPE).onSuccess?.();

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(5);
  });
});

describe('useSelectBitbucketWorkspace', () => {
  it('sends the workspace uuid and slug for the organization', async () => {
    const options = selectWorkspaceOptions(ORG_ID);
    const mutationFn = options.mutationFn as unknown as (vars: {
      workspaceUuid: string;
      workspaceSlug: string;
    }) => Promise<unknown>;

    await mutationFn({ workspaceUuid: 'ws-uuid', workspaceSlug: 'acme' });

    expect(selectWorkspaceMutateMock).toHaveBeenCalledExactlyOnceWith({
      organizationId: ORG_ID,
      workspaceUuid: 'ws-uuid',
      workspaceSlug: 'acme',
    });
  });

  it('reconciles the audit log page one for an organization scope', async () => {
    await selectWorkspaceOptions(ORG_ID).onSuccess?.();

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(5);
  });

  it('leaves the audit log alone for the personal scope', async () => {
    await selectWorkspaceOptions(PERSONAL_SCOPE).onSuccess?.();

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(5);
  });
});

describe('useDisconnectBitbucket', () => {
  it('sends the integration id for the organization', async () => {
    const options = disconnectOptions(ORG_ID);
    const mutationFn = options.mutationFn as unknown as (vars: {
      integrationId: string;
    }) => Promise<unknown>;

    await mutationFn({ integrationId: 'oauth-1' });

    expect(disconnectMutateMock).toHaveBeenCalledExactlyOnceWith({
      organizationId: ORG_ID,
      integrationId: 'oauth-1',
    });
  });

  it('reconciles the audit log page one for an organization scope', async () => {
    await disconnectOptions(ORG_ID).onSuccess?.();

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(5);
  });

  it('leaves the audit log alone for the personal scope', async () => {
    await disconnectOptions(PERSONAL_SCOPE).onSuccess?.();

    expect(reconcileFirstPageMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(5);
  });
});
