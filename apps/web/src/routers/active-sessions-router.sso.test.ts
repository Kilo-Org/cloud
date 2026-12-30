import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type { activeSessionsRouter as ActiveSessionsRouter } from './active-sessions-router';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import { KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';

const mockEffectiveMemberships = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockLoadEffectiveMembershipRows = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveEffectiveOrganizationSsoPolicies =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveEffectiveOrganizationSsoPoliciesFromRows =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockAssertOrganizationSso = jest.fn<(...args: unknown[]) => Promise<void>>();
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
    loadEffectiveMembershipRows: (...args: unknown[]) => mockLoadEffectiveMembershipRows(...args),
    loadEffectiveMembershipSsoRows: (...args: unknown[]) => mockEffectiveMemberships(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    assertOrganizationSso: (...args: unknown[]) => mockAssertOrganizationSso(...args),
    resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPolicies(...args),
    resolveEffectiveOrganizationSsoPoliciesFromRows: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPoliciesFromRows(...args),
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
    mockLoadEffectiveMembershipRows.mockReset();
    mockResolveEffectiveOrganizationSsoPolicies.mockReset();
    mockResolveEffectiveOrganizationSsoPoliciesFromRows.mockReset();
    mockAssertOrganizationSso.mockReset();
    mockListActiveSessions.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fails closed when a membership organization is missing from the policy map', async () => {
    mockEffectiveMemberships.mockResolvedValueOnce([{ organizationId }]);
    mockResolveEffectiveOrganizationSsoPoliciesFromRows.mockResolvedValueOnce(new Map());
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
    mockResolveEffectiveOrganizationSsoPoliciesFromRows.mockResolvedValueOnce(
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
    expect(mockEffectiveMemberships).toHaveBeenCalledTimes(1);
    expect(mockEffectiveMemberships).toHaveBeenCalledWith('user-1');
    expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
    expect(mockResolveEffectiveOrganizationSsoPoliciesFromRows).toHaveBeenCalledTimes(1);
    expect(mockResolveEffectiveOrganizationSsoPoliciesFromRows).toHaveBeenCalledWith(
      [expect.objectContaining({ id: organizationId })],
      [organizationId]
    );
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

  it('overlaps scoped membership and SSO before reading sessions', async () => {
    const membership = Promise.withResolvers<unknown>();
    const sso = Promise.withResolvers<void>();
    let membershipStarted = false;
    let ssoStarted = false;
    mockLoadEffectiveMembershipRows.mockImplementationOnce(() => {
      membershipStarted = true;
      return membership.promise;
    });
    mockAssertOrganizationSso.mockImplementationOnce(() => {
      ssoStarted = true;
      return sso.promise;
    });
    mockListActiveSessions.mockResolvedValueOnce({ sessions: [] });
    const caller = activeSessionsRouter.createCaller({
      user,
      userBearerFamily: 'uts',
      userBearerClientId: KILO_MOBILE_CLIENT_ID,
    });

    const pending = caller.list({ organizationId });
    try {
      for (let i = 0; i < 50 && !membershipStarted; i += 1) await Promise.resolve();
      expect(membershipStarted).toBe(true);
      for (let i = 0; i < 50 && !ssoStarted; i += 1) await Promise.resolve();
      expect(ssoStarted).toBe(true);
      expect(mockListActiveSessions).not.toHaveBeenCalled();
    } finally {
      membership.resolve([{ organizationId, role: 'owner' }]);
      sso.resolve();
    }
    await expect(pending).resolves.toEqual({ sessions: [] });
  });

  it('preserves membership denial when SSO rejects first', async () => {
    const membershipError = new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });
    let ssoRejected = false;
    mockAssertOrganizationSso.mockImplementationOnce(async () => {
      ssoRejected = true;
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    });
    mockLoadEffectiveMembershipRows.mockImplementationOnce(async () => {
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      throw membershipError;
    });
    const fetchSpy = jest.spyOn(global, 'fetch');
    const caller = activeSessionsRouter.createCaller({
      user,
      userBearerFamily: 'uts',
      userBearerClientId: KILO_MOBILE_CLIENT_ID,
    });

    await expect(caller.list({ organizationId })).rejects.toMatchObject({
      code: membershipError.code,
      message: membershipError.message,
    });
    expect(ssoRejected).toBe(true);
    expect(mockListActiveSessions).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('overlaps membership and SSO in scopedRoster before denial resolves', async () => {
    const membership = Promise.withResolvers<unknown>();
    const sso = Promise.withResolvers<void>();
    let membershipStarted = false;
    let ssoStarted = false;
    mockLoadEffectiveMembershipRows.mockImplementationOnce(() => {
      membershipStarted = true;
      return membership.promise;
    });
    mockAssertOrganizationSso.mockImplementationOnce(() => {
      ssoStarted = true;
      return sso.promise;
    });
    const fetchSpy = jest.spyOn(global, 'fetch');
    const caller = activeSessionsRouter.createCaller({ user });
    const membershipError = new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });

    const pending = caller.scopedRoster({ organizationId });
    try {
      for (let i = 0; i < 50 && !membershipStarted; i += 1) await Promise.resolve();
      expect(membershipStarted).toBe(true);
      for (let i = 0; i < 50 && !ssoStarted; i += 1) await Promise.resolve();
      expect(ssoStarted).toBe(true);
    } finally {
      membership.reject(membershipError);
      sso.resolve();
    }
    await expect(pending).rejects.toMatchObject({
      code: membershipError.code,
      message: membershipError.message,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('overlaps membership and SSO in interruptScopedSession before denial resolves', async () => {
    const membership = Promise.withResolvers<unknown>();
    const sso = Promise.withResolvers<void>();
    let membershipStarted = false;
    let ssoStarted = false;
    mockLoadEffectiveMembershipRows.mockImplementationOnce(() => {
      membershipStarted = true;
      return membership.promise;
    });
    mockAssertOrganizationSso.mockImplementationOnce(() => {
      ssoStarted = true;
      return sso.promise;
    });
    const fetchSpy = jest.spyOn(global, 'fetch');
    const caller = activeSessionsRouter.createCaller({
      user,
      interactiveUtsBrowser: true,
    });
    const membershipError = new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'You do not have access to this organization',
    });

    const pending = caller.interruptScopedSession({
      organizationId,
      sessionId: 'session-1',
      worktreeId: null,
      connectionId: '22222222-2222-4222-8222-222222222222',
      fence: '33333333-3333-4333-8333-333333333333',
    });
    try {
      for (let i = 0; i < 50 && !membershipStarted; i += 1) await Promise.resolve();
      expect(membershipStarted).toBe(true);
      for (let i = 0; i < 50 && !ssoStarted; i += 1) await Promise.resolve();
      expect(ssoStarted).toBe(true);
    } finally {
      membership.reject(membershipError);
      sso.resolve();
    }
    await expect(pending).rejects.toMatchObject({
      code: membershipError.code,
      message: membershipError.message,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
