import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type { activeSessionsRouter as ActiveSessionsRouter } from './active-sessions-router';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';

const mockEffectiveMemberships = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveEffectiveOrganizationSsoPolicies =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockListActiveSessions = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  SESSION_INGEST_WORKER_URL: 'https://example.test',
}));

jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipRows: (...args: unknown[]) => mockEffectiveMemberships(...args),
    loadEffectiveMembershipRowsForUser: (...args: unknown[]) => mockEffectiveMemberships(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPolicies(...args),
  };
});

const mockAssertOrganizationSso = jest.fn<(...args: unknown[]) => Promise<void>>();

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    assertOrganizationSso: (...args: unknown[]) => mockAssertOrganizationSso(...args),
  };
});

jest.mock('@/lib/active-sessions-list', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@/lib/active-sessions-list');
  return {
    ...actual,
    listActiveSessions: (...args: unknown[]) => mockListActiveSessions(...args),
  };
});

const user = { id: 'user-1' } as unknown as User;
const organizationId = '11111111-1111-4111-8111-111111111111';

let activeSessionsRouter: typeof ActiveSessionsRouter;

function createSsoReadSignal(): { started: Promise<void>; signal: () => void } {
  let signal: () => void = () => {};
  const started = new Promise<void>(resolve => {
    signal = resolve;
  });
  return { started, signal: () => signal() };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected promise to reject');
    },
    (error: unknown) => error
  );
}

describe('active-sessions-router account-wide SSO budget', () => {
  beforeAll(async () => {
    ({ activeSessionsRouter } = await import('./active-sessions-router'));
  });

  beforeEach(() => {
    mockEffectiveMemberships.mockReset();
    mockResolveEffectiveOrganizationSsoPolicies.mockReset();
    mockListActiveSessions.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fails closed when a membership organization is missing from the policy map', async () => {
    mockEffectiveMemberships.mockResolvedValueOnce([{ organizationId }]);
    mockResolveEffectiveOrganizationSsoPolicies.mockResolvedValueOnce(new Map());
    const fetchSpy = jest.spyOn(global, 'fetch');
    const caller = activeSessionsRouter.createCaller({ user });

    await expect(caller.listInstances()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reuses the membership policy map when unfiltered list filters mixed rows', async () => {
    mockEffectiveMemberships.mockResolvedValueOnce([{ organizationId }]);
    mockResolveEffectiveOrganizationSsoPolicies.mockResolvedValueOnce(
      new Map([[organizationId, { status: 'not_required', organizationId }]])
    );
    mockListActiveSessions.mockResolvedValueOnce({
      sessions: [
        { id: 'personal', connectionId: 'conn-p', organizationId: undefined },
        { id: 'org', connectionId: 'conn-o', organizationId },
      ],
    });
    const caller = activeSessionsRouter.createCaller({ user });

    const result = await caller.list();

    expect(result.sessions.map(session => session.id)).toEqual(['personal', 'org']);
    expect(mockResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledTimes(1);
    expect(mockResolveEffectiveOrganizationSsoPolicies).toHaveBeenCalledWith([organizationId]);
  });

  it('bounds the membership read for an unfiltered list', async () => {
    mockListActiveSessions.mockResolvedValueOnce({
      sessions: [{ id: 'personal', connectionId: 'conn-p', organizationId: undefined }],
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const lookup = createSsoReadSignal();
    mockEffectiveMemberships.mockImplementationOnce(() => {
      lookup.signal();
      return new Promise(() => {});
    });
    const caller = activeSessionsRouter.createCaller({ user });

    try {
      const failure = rejectionOf(caller.list());
      await lookup.started;
      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
      const error = await failure;
      expect(error).toBeInstanceOf(TRPCError);
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds the policy resolution for an unfiltered list', async () => {
    mockListActiveSessions.mockResolvedValueOnce({
      sessions: [{ id: 'org', connectionId: 'conn-o', organizationId }],
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const lookup = createSsoReadSignal();
    mockResolveEffectiveOrganizationSsoPolicies.mockImplementationOnce(() => {
      lookup.signal();
      return new Promise(() => {});
    });
    const caller = activeSessionsRouter.createCaller({ user });

    try {
      const failure = rejectionOf(caller.list());
      await lookup.started;
      await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
      const error = await failure;
      expect(error).toBeInstanceOf(TRPCError);
      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('active-sessions-router organization authorization concurrency', () => {
  beforeAll(async () => {
    ({ activeSessionsRouter } = await import('./active-sessions-router'));
  });

  beforeEach(() => {
    mockEffectiveMemberships.mockReset();
    mockAssertOrganizationSso.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('starts membership and SSO policy checks before either settles', async () => {
    const membership = deferred<unknown>();
    const sso = deferred<void>();
    const membershipLookup = createSsoReadSignal();
    mockEffectiveMemberships.mockImplementationOnce(() => {
      membershipLookup.signal();
      return membership.promise;
    });
    mockAssertOrganizationSso.mockImplementationOnce(() => sso.promise);
    const caller = activeSessionsRouter.createCaller({ user, browserSso: {} });
    const membershipError = new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });
    const request = rejectionOf(caller.widgetSnapshot({ organizationId }));

    try {
      await membershipLookup.started;
      await new Promise<void>(resolve => setImmediate(resolve));
      // If SSO only starts after membership settles, this fails before either
      // deferred settles and the finally block releases the request.
      expect(mockAssertOrganizationSso).toHaveBeenCalledTimes(1);
    } finally {
      membership.reject(membershipError);
      sso.resolve();
    }
    expect(await request).toBe(membershipError);
  });

  it('preserves membership-first error precedence when SSO rejects first', async () => {
    const membership = deferred<unknown>();
    const sso = deferred<void>();
    const membershipLookup = createSsoReadSignal();
    mockEffectiveMemberships.mockImplementationOnce(() => {
      membershipLookup.signal();
      return membership.promise;
    });
    mockAssertOrganizationSso.mockImplementationOnce(() => sso.promise);
    const caller = activeSessionsRouter.createCaller({ user, browserSso: {} });
    const membershipError = new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });
    const ssoError = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
    const request = rejectionOf(caller.widgetSnapshot({ organizationId }));

    await membershipLookup.started;
    expect(mockAssertOrganizationSso).toHaveBeenCalledTimes(1);
    sso.reject(ssoError);
    // Let Promise.all reject eagerly if the checks are combined with it,
    // while allSettled still waits for the membership lookup.
    await Promise.resolve();
    membership.reject(membershipError);

    expect(await request).toBe(membershipError);
  });

  it('blocks downstream work when the SSO policy denies an organization member', async () => {
    mockEffectiveMemberships.mockResolvedValueOnce([{ role: 'owner' }]);
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      })
    );
    const fetchSpy = jest.spyOn(global, 'fetch');
    const caller = activeSessionsRouter.createCaller({ user, browserSso: {} });

    await expect(caller.scopedRoster({ organizationId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
