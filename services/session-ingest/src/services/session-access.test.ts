import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as WorkerUtils from '@kilocode/worker-utils';

const { queryAccessibleKiloSessionWithSessionScopeMock, hasOrganizationAccessMock, sessionCache } =
  vi.hoisted(() => ({
    queryAccessibleKiloSessionWithSessionScopeMock: vi.fn(),
    hasOrganizationAccessMock: vi.fn(),
    sessionCache: {
      getAccessWithEpoch: vi.fn(),
      putValidated: vi.fn(),
    },
  }));

vi.mock('@kilocode/worker-utils', async importOriginal => ({
  ...(await importOriginal<typeof WorkerUtils>()),
  hasOrganizationAccess: hasOrganizationAccessMock,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({ select: vi.fn() })),
}));

vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleKiloSessionWithSessionScope: queryAccessibleKiloSessionWithSessionScopeMock,
}));

vi.mock('../dos/SessionAccessCacheDO', () => ({
  getSessionAccessCacheDO: vi.fn(() => sessionCache),
}));

const readRetirement = vi.hoisted(() => vi.fn());
vi.mock('./session-creation-fence', () => ({ readCommittedSessionRetirement: readRetirement }));

const { resolveAccessibleKiloSession, verifyVerifiedKiloSessionAccess } =
  await import('./session-access');

const env = {
  HYPERDRIVE: { connectionString: 'postgres://test' },
} as never;

describe('resolveAccessibleKiloSession', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    readRetirement.mockResolvedValue(false);
  });

  it('denies a session when the user no longer has current access', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 0 });
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue(null);

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_removed',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toBeNull();
    expect(sessionCache.putValidated).not.toHaveBeenCalled();
  });

  it('caches an authoritative current organization access result', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 7 });
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    expect(sessionCache.putValidated).toHaveBeenCalledWith(
      {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
        cloudAgentSessionScopeId: null,
      },
      7
    );
  });

  it('falls back to authoritative access when the cache is unavailable', async () => {
    sessionCache.getAccessWithEpoch.mockRejectedValue(new Error('cache unavailable'));
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });
    expect(sessionCache.putValidated).not.toHaveBeenCalled();
  });

  it('allows authoritative access when the cache write fails', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 1 });
    sessionCache.putValidated.mockRejectedValue(new Error('cache unavailable'));
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
  });

  it('propagates authoritative lookup failures', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 1 });
    queryAccessibleKiloSessionWithSessionScopeMock.mockRejectedValue(
      new Error('database unavailable')
    );

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).rejects.toThrow('database unavailable');
    expect(sessionCache.putValidated).not.toHaveBeenCalled();
  });

  it('does not reuse a warm admission when retirement cannot be checked', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    sessionCache.getAccessWithEpoch.mockResolvedValue({
      access: {
        sessionId,
        organizationId: null,
        cloudAgentSessionScopeId: null,
      },
      epoch: 1,
    });
    readRetirement.mockRejectedValue(new Error('retirement unavailable'));
    await expect(
      resolveAccessibleKiloSession(env, { kiloUserId: 'usr_member', kiloSessionId: sessionId })
    ).rejects.toThrow('retirement unavailable');
  });

  it('reuses a recently validated organization access result', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({
      access: {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
        cloudAgentSessionScopeId: null,
      },
      epoch: 1,
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    expect(queryAccessibleKiloSessionWithSessionScopeMock).not.toHaveBeenCalled();
  });

  it('reuses cached access only when the asserted session scope matches', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({
      access: {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
        cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
      },
      epoch: 1,
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
        expectedCloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });
    expect(queryAccessibleKiloSessionWithSessionScopeMock).not.toHaveBeenCalled();
  });

  it('resolves a rowless personal chat through the manifest-first lookup', async () => {
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: 'workspace_11111111-1111-4111-8111-111111111111',
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
        personalOnly: true,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: 'workspace_11111111-1111-4111-8111-111111111111',
    });
    // The personal-only read never trusts the access cache and asks for the personal scope.
    expect(sessionCache.getAccessWithEpoch).not.toHaveBeenCalled();
    expect(queryAccessibleKiloSessionWithSessionScopeMock).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_owner',
      kiloSessionId: 'ses_12345678901234567890123456',
      expectedOrganizationId: null,
    });
  });

  it('falls back to authoritative access for a stale session scope cache entry', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({
      access: {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
        cloudAgentSessionScopeId: null,
      },
      epoch: 4,
    });
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });

    await resolveAccessibleKiloSession(env, {
      kiloUserId: 'usr_member',
      kiloSessionId: 'ses_12345678901234567890123456',
      expectedCloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });

    expect(queryAccessibleKiloSessionWithSessionScopeMock).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_member',
      kiloSessionId: 'ses_12345678901234567890123456',
      expectedCloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });
    expect(sessionCache.putValidated).toHaveBeenCalledWith(
      expect.objectContaining({ cloudAgentSessionScopeId: 'cloud-agent-session-scope-1' }),
      4
    );
  });

  it('starts the retirement read before the cache lookup resolves', async () => {
    const getAccessDeferred = Promise.withResolvers<{
      access: {
        sessionId: string;
        organizationId: string | null;
        cloudAgentSessionScopeId: string | null;
      };
      epoch: number;
    }>();
    sessionCache.getAccessWithEpoch.mockReturnValue(getAccessDeferred.promise);
    readRetirement.mockResolvedValue(false);

    const pending = resolveAccessibleKiloSession(env, {
      kiloUserId: 'usr_member',
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    // Retirement read must already be in flight while getAccess is unresolved.
    expect(readRetirement).toHaveBeenCalledTimes(1);
    expect(readRetirement).toHaveBeenCalledWith(
      env,
      'usr_member',
      'ses_12345678901234567890123456'
    );
    getAccessDeferred.resolve({
      access: {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
        cloudAgentSessionScopeId: null,
      },
      epoch: 2,
    });
    await expect(pending).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    expect(queryAccessibleKiloSessionWithSessionScopeMock).not.toHaveBeenCalled();
  });

  it('denies a cached admission when the overlapped retirement read reports retired', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({
      access: {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
        cloudAgentSessionScopeId: null,
      },
      epoch: 2,
    });
    readRetirement.mockResolvedValue(true);

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toBeNull();
    expect(queryAccessibleKiloSessionWithSessionScopeMock).not.toHaveBeenCalled();
  });

  it('returns authoritative access on cache miss when retirement read fails', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 2 });
    readRetirement.mockRejectedValue(new Error('retirement unavailable'));
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
  });

  it('returns authoritative access on scope mismatch when retirement read fails', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({
      access: {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
        cloudAgentSessionScopeId: null,
      },
      epoch: 2,
    });
    readRetirement.mockRejectedValue(new Error('retirement unavailable'));
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
        expectedCloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });
  });

  it('returns authoritative access when cache and retirement reads both fail', async () => {
    sessionCache.getAccessWithEpoch.mockRejectedValue(new Error('cache unavailable'));
    readRetirement.mockRejectedValue(new Error('retirement unavailable'));
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });
  });

  it('propagates authoritative failure on cache miss when retirement read also fails', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 2 });
    readRetirement.mockRejectedValue(new Error('retirement unavailable'));
    queryAccessibleKiloSessionWithSessionScopeMock.mockRejectedValue(
      new Error('database unavailable')
    );

    await expect(
      resolveAccessibleKiloSession(env, {
        kiloUserId: 'usr_member',
        kiloSessionId: 'ses_12345678901234567890123456',
      })
    ).rejects.toThrow('database unavailable');
  });

  it('resolves before a background cache write settles and registers it with waitUntil', async () => {
    const putDeferred = Promise.withResolvers<void>();
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 7 });
    sessionCache.putValidated.mockReturnValue(putDeferred.promise);
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();

    await expect(
      resolveAccessibleKiloSession(
        env,
        {
          kiloUserId: 'usr_member',
          kiloSessionId: 'ses_12345678901234567890123456',
        },
        { waitUntil }
      )
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    expect(sessionCache.putValidated).toHaveBeenCalledWith(
      {
        sessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
        cloudAgentSessionScopeId: null,
      },
      7
    );
    expect(waitUntil).toHaveBeenCalledTimes(1);
    const cacheWrite = waitUntil.mock.calls[0]?.[0];
    if (!(cacheWrite instanceof Promise)) {
      throw new Error('Expected waitUntil to receive the cache write promise');
    }
    let settled = false;
    void cacheWrite.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    putDeferred.resolve();
    await cacheWrite;
    expect(settled).toBe(true);
  });

  it('absorbs a rejected background cache write registered with waitUntil', async () => {
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 3 });
    sessionCache.putValidated.mockRejectedValue(new Error('cache unavailable'));
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();

    await expect(
      resolveAccessibleKiloSession(
        env,
        {
          kiloUserId: 'usr_member',
          kiloSessionId: 'ses_12345678901234567890123456',
        },
        { waitUntil }
      )
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
  });

  it('awaits the cache write when no execution context is provided', async () => {
    const putDeferred = Promise.withResolvers<void>();
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 7 });
    sessionCache.putValidated.mockReturnValue(putDeferred.promise);
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });

    const pending = resolveAccessibleKiloSession(env, {
      kiloUserId: 'usr_member',
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.waitFor(() => {
      expect(sessionCache.putValidated).toHaveBeenCalled();
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    putDeferred.resolve();
    await expect(pending).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    expect(settled).toBe(true);
  });

  it('stays pending on cache miss until the overlapped retirement read settles', async () => {
    const retirementDeferred = Promise.withResolvers<boolean>();
    sessionCache.getAccessWithEpoch.mockResolvedValue({ access: null, epoch: 2 });
    readRetirement.mockReturnValue(retirementDeferred.promise);
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });

    const pending = resolveAccessibleKiloSession(env, {
      kiloUserId: 'usr_member',
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    // Flush microtasks/timers so cache miss + authoritative DB + putValidated complete.
    await vi.waitFor(() => {
      expect(sessionCache.putValidated).toHaveBeenCalled();
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    retirementDeferred.resolve(false);
    await expect(pending).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
    expect(settled).toBe(true);
  });
});

describe('verifyVerifiedKiloSessionAccess', () => {
  const sessionId = 'ses_12345678901234567890123456';
  const verifiedSession = {
    kiloSessionId: sessionId,
    organizationId: 'org_current',
    cloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
  };

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('rechecks live workspace and organization access for a verified session', async () => {
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue(verifiedSession);
    hasOrganizationAccessMock.mockResolvedValue(true);

    await expect(
      verifyVerifiedKiloSessionAccess(env, {
        kiloUserId: 'usr_member',
        sessionId,
        verifiedSession,
      })
    ).resolves.toEqual(verifiedSession);
    expect(queryAccessibleKiloSessionWithSessionScopeMock).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_member',
      kiloSessionId: sessionId,
      expectedOrganizationId: 'org_current',
      expectedCloudAgentSessionScopeId: 'cloud-agent-session-scope-1',
    });
    expect(hasOrganizationAccessMock).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_member',
      organizationId: 'org_current',
    });
  });

  it('denies a verified session when its workspace is deleting or its scope no longer matches', async () => {
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue(null);

    await expect(
      verifyVerifiedKiloSessionAccess(env, {
        kiloUserId: 'usr_member',
        sessionId,
        verifiedSession,
      })
    ).resolves.toBeNull();
    expect(hasOrganizationAccessMock).not.toHaveBeenCalled();
  });

  it('denies a verified session when the member no longer has direct organization access', async () => {
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue(verifiedSession);
    hasOrganizationAccessMock.mockResolvedValue(false);

    await expect(
      verifyVerifiedKiloSessionAccess(env, {
        kiloUserId: 'usr_removed',
        sessionId,
        verifiedSession,
      })
    ).resolves.toBeNull();
  });

  it('does not require organization membership for a verified personal session', async () => {
    const personal = {
      kiloSessionId: sessionId,
      organizationId: null,
      cloudAgentSessionScopeId: 'workspace_scope',
    };
    queryAccessibleKiloSessionWithSessionScopeMock.mockResolvedValue(personal);

    await expect(
      verifyVerifiedKiloSessionAccess(env, {
        kiloUserId: 'usr_owner',
        sessionId,
        verifiedSession: personal,
      })
    ).resolves.toEqual(personal);
    expect(hasOrganizationAccessMock).not.toHaveBeenCalled();
  });
});
