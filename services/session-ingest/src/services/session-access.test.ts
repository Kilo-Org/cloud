import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queryAccessibleKiloSessionWithSessionScopeMock, sessionCache } = vi.hoisted(() => ({
  queryAccessibleKiloSessionWithSessionScopeMock: vi.fn(),
  sessionCache: {
    getAccess: vi.fn(),
    putValidated: vi.fn(),
  },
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

const { resolveAccessibleKiloSession } = await import('./session-access');

const env = {
  HYPERDRIVE: { connectionString: 'postgres://test' },
} as never;

describe('resolveAccessibleKiloSession', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    readRetirement.mockResolvedValue(false);
  });

  it('denies a session when the user no longer has current access', async () => {
    sessionCache.getAccess.mockResolvedValue(null);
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
    sessionCache.getAccess.mockResolvedValue(null);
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
    expect(sessionCache.putValidated).toHaveBeenCalledWith({
      sessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
    });
  });

  it('falls back to authoritative access when the cache is unavailable', async () => {
    sessionCache.getAccess.mockRejectedValue(new Error('cache unavailable'));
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

  it('allows authoritative access when the cache write fails', async () => {
    sessionCache.getAccess.mockResolvedValue(null);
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
    sessionCache.getAccess.mockResolvedValue(null);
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
    sessionCache.getAccess.mockResolvedValue({
      sessionId,
      organizationId: null,
      cloudAgentSessionScopeId: null,
    });
    readRetirement.mockRejectedValue(new Error('retirement unavailable'));
    await expect(
      resolveAccessibleKiloSession(env, { kiloUserId: 'usr_member', kiloSessionId: sessionId })
    ).rejects.toThrow('retirement unavailable');
  });

  it('reuses a recently validated organization access result', async () => {
    sessionCache.getAccess.mockResolvedValue({
      sessionId: 'ses_12345678901234567890123456',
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
    expect(queryAccessibleKiloSessionWithSessionScopeMock).not.toHaveBeenCalled();
  });

  it('reuses cached access only when the asserted session scope matches', async () => {
    sessionCache.getAccess.mockResolvedValue({
      sessionId: 'ses_12345678901234567890123456',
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
    expect(sessionCache.getAccess).not.toHaveBeenCalled();
    expect(queryAccessibleKiloSessionWithSessionScopeMock).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_owner',
      kiloSessionId: 'ses_12345678901234567890123456',
      expectedOrganizationId: null,
    });
  });

  it('falls back to authoritative access for a stale session scope cache entry', async () => {
    sessionCache.getAccess.mockResolvedValue({
      sessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
      cloudAgentSessionScopeId: null,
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
      expect.objectContaining({ cloudAgentSessionScopeId: 'cloud-agent-session-scope-1' })
    );
  });
});
