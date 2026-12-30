import type { User } from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { cliSessionsV2Router } from './cli-sessions-v2-router';
import {
  bindSidebarPrefetchAccessScope,
  createSidebarPrefetchAccessScope,
} from './sidebar-prefetch-access';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000003';

const mockEnsureOrganizationAccess = jest.fn();
const mockListWorkspaceSummaries = jest.fn(async (..._args: unknown[]) => ({
  workspaces: [],
  workspaceOrder: 'manual',
  destinationTotals: {},
  truncated: false,
  nextCursor: null,
}));
const mockDbSelect = jest.fn((..._args: unknown[]) => {
  let result: Promise<unknown> | undefined;
  const execute = () => {
    result ??= Promise.resolve([]);
    return result;
  };
  const builder = {
    from() {
      return builder;
    },
    leftJoin() {
      return builder;
    },
    leftJoinLateral() {
      return builder;
    },
    innerJoin() {
      return builder;
    },
    where() {
      return builder;
    },
    orderBy() {
      return builder;
    },
    limit() {
      return builder;
    },
    offset() {
      return builder;
    },
    then<TResult1 = unknown, TResult2 = never>(
      onFulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ) {
      return execute().then(onFulfilled, onRejected);
    },
  };
  return builder;
});

jest.mock('next/server', () => ({
  after: (callback: () => void) => callback(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => mockDbSelect(...args) },
}));
jest.mock('@/lib/cloud-agent/workspace-read-model', () => ({
  listWorkspaceSummaries: (...args: unknown[]) => mockListWorkspaceSummaries(...args),
  readWorkspaceSummaries: jest.fn(),
  readWorkspaceChatPage: jest.fn(),
}));
jest.mock('@/lib/cloud-agent/session-sync-summaries', () => ({
  getHostedSessionSummaries: jest.fn(),
  hostedSummariesConfigured: jest.fn(() => false),
  logHostedSummaryFallback: jest.fn(),
  lookupHostedSessionSummary: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureOrganizationAccess: (...args: unknown[]) => mockEnsureOrganizationAccess(...args),
  };
});

const createCaller = createCallerFactory(cliSessionsV2Router);

const regularUser = { id: USER_ID, is_admin: false } as User;
const staffUser = { id: USER_ID, is_admin: true } as User;

type AccessContextOverrides = {
  userBearerFamily?: 'uts';
  signedOrganizationId?: string;
};

function createScopedCaller(
  options: {
    user?: User;
    overrides?: AccessContextOverrides;
    deadlineAt?: number;
    requestCache?: object;
  } = {}
) {
  const requestCache = options.requestCache ?? {};
  const ctx = {
    user: options.user ?? regularUser,
    requestCache,
    ...options.overrides,
  };
  const scope = createSidebarPrefetchAccessScope(options.deadlineAt ?? Date.now() + 60_000);
  bindSidebarPrefetchAccessScope(ctx, scope);
  return { caller: createCaller(ctx), requestCache, scope };
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

async function flushEventLoop() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await flushEventLoop();
  }
  throw new Error('Condition was not met');
}

beforeEach(() => {
  jest.clearAllMocks();
  mockEnsureOrganizationAccess.mockResolvedValue('member');
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('shares one organization access check across concurrent sidebar list prefetches', async () => {
  const gate = deferred<'member'>();
  mockEnsureOrganizationAccess.mockReturnValueOnce(gate.promise);
  const { caller } = createScopedCaller();

  const listPromise = caller.list({ organizationId: ORGANIZATION_ID, standaloneOnly: true });
  const workspacesPromise = caller.listWorkspaces({ organizationId: ORGANIZATION_ID });
  await waitFor(() => mockEnsureOrganizationAccess.mock.calls.length === 1);
  await flushEventLoop();

  expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
  expect(mockEnsureOrganizationAccess.mock.calls[0]?.[1]).toBe(ORGANIZATION_ID);
  gate.resolve('member');
  await expect(listPromise).resolves.toEqual({ cliSessions: [], nextCursor: null });
  await expect(workspacesPromise).resolves.toMatchObject({ workspaces: [] });
  expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
});

it('shares a failed access check, then resolves a later call independently', async () => {
  const gate = deferred<'member'>();
  mockEnsureOrganizationAccess.mockReturnValueOnce(gate.promise);
  const { caller } = createScopedCaller();

  const listPromise = caller.list({ organizationId: ORGANIZATION_ID });
  const workspacesPromise = caller.listWorkspaces({ organizationId: ORGANIZATION_ID });
  await waitFor(() => mockEnsureOrganizationAccess.mock.calls.length === 1);
  await flushEventLoop();
  gate.reject(new TRPCError({ code: 'FORBIDDEN', message: 'Organization access denied' }));

  await expect(listPromise).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(workspacesPromise).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);

  mockEnsureOrganizationAccess.mockResolvedValue('member');
  await caller.list({ organizationId: ORGANIZATION_ID });
  await caller.listWorkspaces({ organizationId: ORGANIZATION_ID });
  expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(3);
});

it('keeps distinct requests and distinct organizations independent', async () => {
  const firstGate = deferred<'member'>();
  const secondGate = deferred<'member'>();
  mockEnsureOrganizationAccess
    .mockReturnValueOnce(firstGate.promise)
    .mockReturnValueOnce(secondGate.promise);
  const first = createScopedCaller();
  const second = createScopedCaller();

  const firstList = first.caller.list({ organizationId: ORGANIZATION_ID });
  const secondWorkspaces = second.caller.listWorkspaces({ organizationId: ORGANIZATION_ID });
  await waitFor(() => mockEnsureOrganizationAccess.mock.calls.length === 2);
  expect(first.requestCache).not.toBe(second.requestCache);
  firstGate.resolve('member');
  secondGate.resolve('member');
  await Promise.all([firstList, secondWorkspaces]);

  const thirdGate = deferred<'member'>();
  const fourthGate = deferred<'member'>();
  mockEnsureOrganizationAccess
    .mockReturnValueOnce(thirdGate.promise)
    .mockReturnValueOnce(fourthGate.promise);
  const sameRequest = createScopedCaller();
  const organizationList = sameRequest.caller.list({ organizationId: ORGANIZATION_ID });
  const otherOrganizationWorkspaces = sameRequest.caller.listWorkspaces({
    organizationId: OTHER_ORGANIZATION_ID,
  });
  await waitFor(() => mockEnsureOrganizationAccess.mock.calls.length === 4);
  thirdGate.resolve('member');
  fourthGate.resolve('member');
  await Promise.all([organizationList, otherOrganizationWorkspaces]);
});

it('does not coalesce staff admissions', async () => {
  const { caller } = createScopedCaller({ user: staffUser });
  await Promise.all([
    caller.list({ organizationId: ORGANIZATION_ID }),
    caller.listWorkspaces({ organizationId: ORGANIZATION_ID }),
  ]);
  expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(2);
});

it('does not coalesce UTS credentials whose SSO context can differ', async () => {
  const { caller } = createScopedCaller({
    overrides: { userBearerFamily: 'uts', signedOrganizationId: ORGANIZATION_ID },
  });
  await Promise.all([
    caller.list({ organizationId: ORGANIZATION_ID }),
    caller.listWorkspaces({ organizationId: ORGANIZATION_ID }),
  ]);
  expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(2);
});

it('keeps personal scope independent of organization admission', async () => {
  const { caller } = createScopedCaller();
  await Promise.all([
    caller.list({ organizationId: null }),
    caller.listWorkspaces({ organizationId: null }),
  ]);
  expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
});

it('stops sharing when the prefetch deadline passes or the scope is invalidated', async () => {
  let now = 10_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const firstGate = deferred<'member'>();
  const secondGate = deferred<'member'>();
  mockEnsureOrganizationAccess
    .mockReturnValueOnce(firstGate.promise)
    .mockReturnValueOnce(secondGate.promise);
  const expired = createScopedCaller({ deadlineAt: 11_000 });

  const pendingList = expired.caller.list({ organizationId: ORGANIZATION_ID });
  await waitFor(() => mockEnsureOrganizationAccess.mock.calls.length === 1);
  now = 11_000;
  const laterWorkspaces = expired.caller.listWorkspaces({ organizationId: ORGANIZATION_ID });
  await waitFor(() => mockEnsureOrganizationAccess.mock.calls.length === 2);
  firstGate.resolve('member');
  secondGate.resolve('member');
  await Promise.all([pendingList, laterWorkspaces]);

  const thirdGate = deferred<'member'>();
  const fourthGate = deferred<'member'>();
  mockEnsureOrganizationAccess
    .mockReturnValueOnce(thirdGate.promise)
    .mockReturnValueOnce(fourthGate.promise);
  const invalidated = createScopedCaller({ deadlineAt: 12_000 });
  const pendingWithScope = invalidated.caller.list({ organizationId: ORGANIZATION_ID });
  await waitFor(() => mockEnsureOrganizationAccess.mock.calls.length === 3);
  invalidated.scope.invalidate();
  const afterInvalidation = invalidated.caller.listWorkspaces({
    organizationId: ORGANIZATION_ID,
  });
  await waitFor(() => mockEnsureOrganizationAccess.mock.calls.length === 4);
  thirdGate.resolve('member');
  fourthGate.resolve('member');
  await Promise.all([pendingWithScope, afterInvalidation]);
});
