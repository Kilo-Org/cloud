import {
  bindSidebarPrefetchAccessScope,
  createSidebarPrefetchAccessScope,
  resolveSidebarPrefetchOrganizationAccess,
  type SidebarPrefetchAccessContext,
} from './sidebar-prefetch-access';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000003';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  return Promise.withResolvers<T>();
}

type ContextOverrides = Omit<Partial<SidebarPrefetchAccessContext>, 'user'> & {
  user?: { id: string; is_admin?: boolean };
};

function makeContext(overrides: ContextOverrides = {}): SidebarPrefetchAccessContext {
  return {
    user: { id: USER_ID, is_admin: false },
    requestCache: {},
    ...overrides,
  } as SidebarPrefetchAccessContext;
}

function bindFreshScope(
  ctx: SidebarPrefetchAccessContext,
  deadlineAt = Date.now() + 10_000
): ReturnType<typeof createSidebarPrefetchAccessScope> {
  const scope = createSidebarPrefetchAccessScope(deadlineAt);
  bindSidebarPrefetchAccessScope(ctx, scope);
  return scope;
}

afterEach(() => {
  jest.restoreAllMocks();
});

it('shares one in-flight organization access check within a prefetch scope', async () => {
  const ctx = makeContext();
  bindFreshScope(ctx);
  const gate = deferred<'member'>();
  const resolve = jest.fn(() => gate.promise);

  const first = resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, resolve);
  const second = resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, resolve);

  expect(resolve).toHaveBeenCalledTimes(1);
  gate.resolve('member');
  await expect(Promise.all([first, second])).resolves.toEqual(['member', 'member']);
});

it('propagates a shared failure and clears the slot after settlement', async () => {
  const ctx = makeContext();
  bindFreshScope(ctx);
  const gate = deferred<'member'>();
  const failure = new Error('membership denied');
  const resolve = jest.fn(() => gate.promise);

  const first = resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, resolve);
  const second = resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, resolve);
  expect(resolve).toHaveBeenCalledTimes(1);
  gate.reject(failure);
  await expect(first).rejects.toBe(failure);
  await expect(second).rejects.toBe(failure);

  const next = jest.fn(async () => 'member' as const);
  await expect(resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, next)).resolves.toBe(
    'member'
  );
  expect(next).toHaveBeenCalledTimes(1);
});

it('never reuses a settled result for a sequential call', async () => {
  const ctx = makeContext();
  bindFreshScope(ctx);
  const resolve = jest.fn(async () => 'member' as const);

  await expect(
    resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, resolve)
  ).resolves.toBe('member');
  await expect(
    resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, resolve)
  ).resolves.toBe('member');
  expect(resolve).toHaveBeenCalledTimes(2);
});

it('does not coalesce different organizations, requests, or users', async () => {
  const ctx = makeContext();
  bindFreshScope(ctx);
  const otherRequest = makeContext();
  bindFreshScope(otherRequest);
  const otherUser = makeContext({
    user: { id: '00000000-0000-4000-8000-000000000009', is_admin: false },
  });
  bindFreshScope(otherUser);
  const gate = deferred<'member'>();
  const resolve = jest.fn(() => gate.promise);

  const calls = [
    resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(ctx, OTHER_ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(otherRequest, ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(otherUser, ORGANIZATION_ID, resolve),
  ];
  expect(resolve).toHaveBeenCalledTimes(4);
  gate.resolve('member');
  await expect(Promise.all(calls)).resolves.toEqual(['member', 'member', 'member', 'member']);
});

it('leaves staff, UTS, personal, and unbounded calls independent', async () => {
  const staff = makeContext({ user: { id: USER_ID, is_admin: true } });
  bindFreshScope(staff);
  const uts = makeContext({ userBearerFamily: 'uts', signedOrganizationId: ORGANIZATION_ID });
  bindFreshScope(uts);
  const unbound = makeContext();
  const resolve = jest.fn(async () => 'member' as const);

  await Promise.all([
    resolveSidebarPrefetchOrganizationAccess(staff, ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(staff, ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(uts, ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(uts, ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(unbound, ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(unbound, ORGANIZATION_ID, resolve),
    resolveSidebarPrefetchOrganizationAccess(makeContext(), null, resolve),
    resolveSidebarPrefetchOrganizationAccess(makeContext(), null, resolve),
  ]);
  expect(resolve).toHaveBeenCalledTimes(8);
});

it('expires reuse at the prefetch deadline without waiting on a timer', async () => {
  let now = 1_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  const ctx = makeContext();
  bindFreshScope(ctx, 1_500);
  const gate = deferred<'member'>();
  const shared = jest.fn(() => gate.promise);
  const independent = jest.fn(async () => 'member' as const);

  const first = resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, shared);
  now = 1_500;
  const second = resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, independent);
  expect(shared).toHaveBeenCalledTimes(1);
  expect(independent).toHaveBeenCalledTimes(1);
  gate.resolve('member');
  await expect(Promise.all([first, second])).resolves.toEqual(['member', 'member']);
});

it('stops coalescing after explicit invalidation, including for a pending check', async () => {
  const ctx = makeContext();
  const scope = bindFreshScope(ctx);
  const gate = deferred<'member'>();
  const shared = jest.fn(() => gate.promise);
  const independent = jest.fn(async () => 'member' as const);

  const first = resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, shared);
  scope.invalidate();
  const second = resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, independent);
  expect(shared).toHaveBeenCalledTimes(1);
  expect(independent).toHaveBeenCalledTimes(1);
  gate.resolve('member');
  await expect(Promise.all([first, second])).resolves.toEqual(['member', 'member']);

  await Promise.all([
    resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, independent),
    resolveSidebarPrefetchOrganizationAccess(ctx, ORGANIZATION_ID, independent),
  ]);
  expect(independent).toHaveBeenCalledTimes(3);
});
