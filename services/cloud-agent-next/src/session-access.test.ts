import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type { Env } from './types.js';

const {
  getWorkerDbMock,
  queryAccessibleCloudAgentSessionMock,
  queryAccessibleCloudAgentSessionsMock,
  admitsOrganizationCredentialMock,
} = vi.hoisted(() => {
  const getWorkerDbMock = vi.fn(() => ({
    select: vi.fn(),
  }));
  return {
    getWorkerDbMock,
    queryAccessibleCloudAgentSessionMock: vi.fn(),
    queryAccessibleCloudAgentSessionsMock: vi.fn(),
    admitsOrganizationCredentialMock: vi.fn(),
  };
});

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: getWorkerDbMock,
}));

vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSession: queryAccessibleCloudAgentSessionMock,
  queryAccessibleCloudAgentSessions: queryAccessibleCloudAgentSessionsMock,
}));

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: admitsOrganizationCredentialMock,
}));

const {
  projectSessionAccessHttpError,
  requireCurrentSessionAccess,
  resolveCurrentSessionsAccess,
  withValidatedSessionAccessCache,
} = await import('./session-access.js');
const { withInteractiveSessionSso } = await import('./interactive-session-sso.js');

function createEnv(): Pick<Env, 'HYPERDRIVE'> {
  return {
    HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
  };
}

describe('requireCurrentSessionAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the authoritative current session identity', async () => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    });

    await expect(
      requireCurrentSessionAccess({
        env: createEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
        expectedOrganizationId: 'org_current',
        expectedKiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    });
  });

  it('reuses session access already validated for the same request', async () => {
    const validatedSessionAccess = {
      kiloUserId: 'usr_owner',
      cloudAgentSessionId: 'agent_owned',
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    };

    await expect(
      requireCurrentSessionAccess({
        env: createEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
        expectedOrganizationId: 'org_current',
        expectedKiloSessionId: 'ses_12345678901234567890123456',
        validatedSessionAccess,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    });
    expect(queryAccessibleCloudAgentSessionMock).not.toHaveBeenCalled();
  });

  it('queries current access when validated access belongs to another session', async () => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });

    await expect(
      requireCurrentSessionAccess({
        env: createEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
        validatedSessionAccess: {
          kiloUserId: 'usr_owner',
          cloudAgentSessionId: 'agent_other',
          kiloSessionId: 'ses_00000000000000000000000000',
          organizationId: null,
        },
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
    expect(queryAccessibleCloudAgentSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cloudAgentSessionId: 'agent_owned' })
    );
  });

  it.each([
    ['missing access', null, {}],
    [
      'organization mismatch',
      { kiloSessionId: 'ses_12345678901234567890123456', organizationId: 'org_other' },
      { expectedOrganizationId: 'org_current' },
    ],
    [
      'Kilo session mismatch',
      { kiloSessionId: 'ses_12345678901234567890123456', organizationId: null },
      { expectedKiloSessionId: 'ses_00000000000000000000000000' },
    ],
  ])('denies %s', async (_name, result, expected) => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue(result);

    await expect(
      requireCurrentSessionAccess({
        env: createEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
        ...expected,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('fails closed when current access cannot be resolved', async () => {
    queryAccessibleCloudAgentSessionMock.mockRejectedValue(new Error('database unavailable'));

    await expect(
      requireCurrentSessionAccess({
        env: createEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('reuses request-scoped validated access for the matching session without querying', async () => {
    const cached = {
      kiloUserId: 'usr_owner',
      cloudAgentSessionId: 'agent_owned',
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    };

    await expect(
      withValidatedSessionAccessCache([cached], () =>
        requireCurrentSessionAccess({
          env: createEnv(),
          kiloUserId: 'usr_owner',
          cloudAgentSessionId: 'agent_owned',
          expectedOrganizationId: 'ORG_CURRENT',
          expectedKiloSessionId: 'ses_12345678901234567890123456',
        })
      )
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    });
    expect(queryAccessibleCloudAgentSessionMock).not.toHaveBeenCalled();
  });

  it('does not bypass expected organization or owner binding with cached access', async () => {
    const cached = {
      kiloUserId: 'usr_owner',
      cloudAgentSessionId: 'agent_owned',
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    };
    queryAccessibleCloudAgentSessionMock.mockResolvedValue(null);

    await expect(
      withValidatedSessionAccessCache([cached], () =>
        requireCurrentSessionAccess({
          env: createEnv(),
          kiloUserId: 'usr_owner',
          cloudAgentSessionId: 'agent_owned',
          expectedOrganizationId: 'org_other',
        })
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      withValidatedSessionAccessCache([cached], () =>
        requireCurrentSessionAccess({
          env: createEnv(),
          kiloUserId: 'usr_other',
          cloudAgentSessionId: 'agent_owned',
        })
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(queryAccessibleCloudAgentSessionMock).toHaveBeenCalledTimes(2);
  });

  it('does not retain cached access after the request scope completes', async () => {
    const cached = {
      kiloUserId: 'usr_owner',
      cloudAgentSessionId: 'agent_owned',
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    };
    queryAccessibleCloudAgentSessionMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'org_current',
    });

    await withValidatedSessionAccessCache([cached], () => Promise.resolve());
    await expect(
      requireCurrentSessionAccess({
        env: createEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
      })
    ).resolves.toMatchObject({ organizationId: 'org_current' });
    expect(queryAccessibleCloudAgentSessionMock).toHaveBeenCalledTimes(1);
  });
});

describe('requireCurrentSessionAccess organization SSO', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryAccessibleCloudAgentSessionMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'organization_current',
    });
  });

  const request = {
    env: createEnv(),
    kiloUserId: 'usr_owner',
    cloudAgentSessionId: 'agent_owned',
  } as const;

  it('refuses an interactive credential whose SSO session signed through another organization', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(false);

    await expect(
      withInteractiveSessionSso({ amr: ['sso'], ssoOrganizationId: 'org_other' }, () =>
        requireCurrentSessionAccess(request)
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(admitsOrganizationCredentialMock).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'organization_current',
      amr: ['sso'],
      ssoOrganizationId: 'org_other',
    });
  });

  it('refuses a personal credential without SSO on an organization session', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(false);

    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () => requireCurrentSessionAccess(request))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(admitsOrganizationCredentialMock).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'organization_current',
      amr: ['oauth'],
    });
  });

  it('admits a session signed through the organization it reaches', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(true);

    await expect(
      withInteractiveSessionSso({ amr: ['sso'], ssoOrganizationId: 'org_target' }, () =>
        requireCurrentSessionAccess(request)
      )
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: 'organization_current',
    });
  });

  it('reuses the organization the request admission already proved', async () => {
    await expect(
      withInteractiveSessionSso(
        { amr: ['sso'], admittedOrganizationId: 'ORGANIZATION_CURRENT' },
        () => requireCurrentSessionAccess(request)
      )
    ).resolves.toMatchObject({ organizationId: 'organization_current' });
    expect(admitsOrganizationCredentialMock).not.toHaveBeenCalled();
  });

  it('leaves a personal session and a non-interactive caller on their own checks', async () => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () => requireCurrentSessionAccess(request))
    ).resolves.toMatchObject({ organizationId: null });
    await expect(requireCurrentSessionAccess(request)).resolves.toMatchObject({
      organizationId: null,
    });
    expect(admitsOrganizationCredentialMock).not.toHaveBeenCalled();
  });

  it('keeps a policy read failure retryable', async () => {
    admitsOrganizationCredentialMock.mockRejectedValue(new Error('database unavailable'));

    await expect(
      withInteractiveSessionSso({ amr: ['sso'] }, () => requireCurrentSessionAccess(request))
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('gates request-scoped cached access with interactive SSO too', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(false);

    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        withValidatedSessionAccessCache(
          [
            {
              kiloUserId: 'usr_owner',
              cloudAgentSessionId: 'agent_owned',
              kiloSessionId: 'ses_12345678901234567890123456',
              organizationId: 'organization_current',
            },
          ],
          () => requireCurrentSessionAccess(request)
        )
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(queryAccessibleCloudAgentSessionMock).not.toHaveBeenCalled();
  });

  it('gates the already-validated access path too', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(false);

    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        requireCurrentSessionAccess({
          ...request,
          validatedSessionAccess: {
            kiloUserId: 'usr_owner',
            cloudAgentSessionId: 'agent_owned',
            kiloSessionId: 'ses_12345678901234567890123456',
            organizationId: 'organization_current',
          },
        })
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(queryAccessibleCloudAgentSessionMock).not.toHaveBeenCalled();
  });
});

describe('resolveCurrentSessionsAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves a page on one database client and filters inaccessible sessions', async () => {
    queryAccessibleCloudAgentSessionsMock.mockResolvedValue([
      { kiloSessionId: 'kilo_a', organizationId: null },
      null,
      { kiloSessionId: 'kilo_c', organizationId: 'org_c' },
    ]);

    const result = await resolveCurrentSessionsAccess({
      env: createEnv(),
      kiloUserId: 'usr_owner',
      cloudAgentSessionIds: ['session_a', 'session_b', 'session_c', 'session_a'],
      expectedOrganizationId: null,
    });

    expect(getWorkerDbMock).toHaveBeenCalledTimes(1);
    expect(queryAccessibleCloudAgentSessionsMock).toHaveBeenCalledTimes(1);
    expect(queryAccessibleCloudAgentSessionsMock).toHaveBeenCalledWith(expect.anything(), [
      { kiloUserId: 'usr_owner', cloudAgentSessionId: 'session_a', expectedOrganizationId: null },
      { kiloUserId: 'usr_owner', cloudAgentSessionId: 'session_b', expectedOrganizationId: null },
      { kiloUserId: 'usr_owner', cloudAgentSessionId: 'session_c', expectedOrganizationId: null },
    ]);
    expect([...result.entries()]).toEqual([
      ['session_a', { kiloSessionId: 'kilo_a', organizationId: null }],
    ]);
  });

  it('maps database failures to SERVICE_UNAVAILABLE', async () => {
    queryAccessibleCloudAgentSessionsMock.mockRejectedValue(new Error('database unavailable'));

    await expect(
      resolveCurrentSessionsAccess({
        env: createEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionIds: ['session_a'],
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('enforces interactive SSO once per organization and drops forbidden organizations', async () => {
    queryAccessibleCloudAgentSessionsMock.mockResolvedValue([
      { kiloSessionId: 'kilo_a', organizationId: 'org_allowed' },
      { kiloSessionId: 'kilo_b', organizationId: 'org_allowed' },
      { kiloSessionId: 'kilo_c', organizationId: 'org_forbidden' },
    ]);
    admitsOrganizationCredentialMock.mockImplementation(
      async (_db: unknown, { organizationId }: { organizationId: string }) =>
        organizationId !== 'org_forbidden'
    );

    const result = await withInteractiveSessionSso({ amr: ['oauth'] }, () =>
      resolveCurrentSessionsAccess({
        env: createEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionIds: ['session_a', 'session_b', 'session_c'],
      })
    );

    expect([...result.keys()]).toEqual(['session_a', 'session_b']);
    expect(admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('propagates an organization SSO policy outage', async () => {
    queryAccessibleCloudAgentSessionsMock.mockResolvedValue([
      { kiloSessionId: 'kilo_a', organizationId: 'org_allowed' },
    ]);
    admitsOrganizationCredentialMock.mockRejectedValue(new Error('database unavailable'));

    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        resolveCurrentSessionsAccess({
          env: createEnv(),
          kiloUserId: 'usr_owner',
          cloudAgentSessionIds: ['session_a'],
        })
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
});

describe('projectSessionAccessHttpError', () => {
  it('projects authorization failures without exposing infrastructure errors', async () => {
    const denied = projectSessionAccessHttpError(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const unavailable = projectSessionAccessHttpError(new Error('database unavailable'));

    expect(denied.status).toBe(403);
    await expect(denied.text()).resolves.toBe('Session access denied');
    expect(unavailable.status).toBe(503);
    await expect(unavailable.text()).resolves.toBe('Session access is temporarily unavailable');
  });
});
