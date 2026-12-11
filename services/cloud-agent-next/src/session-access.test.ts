import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type * as SessionSyncHostedLifecycle from './session-sync-hosted-lifecycle.js';
import type * as HostedWorkspaceReadModule from './persistence/hosted-workspace-read.js';
import type * as WorkerUtilsModule from '@kilocode/worker-utils';
import type { Env } from './types.js';

const {
  queryAccessibleCloudAgentSessionMock,
  queryAccessibleKiloSessionMock,
  queryRetiringHostedSessionMock,
  admitsOrganizationCredentialMock,
  lookupHostedSessionMock,
  resolveHostedRootSessionMock,
  hasOrganizationAccessMock,
} = vi.hoisted(() => ({
  queryAccessibleCloudAgentSessionMock: vi.fn(),
  queryAccessibleKiloSessionMock: vi.fn(),
  queryRetiringHostedSessionMock: vi.fn(),
  admitsOrganizationCredentialMock: vi.fn(),
  lookupHostedSessionMock: vi.fn(),
  resolveHostedRootSessionMock: vi.fn(),
  hasOrganizationAccessMock: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({ select: vi.fn() })),
}));

vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSession: queryAccessibleCloudAgentSessionMock,
  queryAccessibleKiloSession: queryAccessibleKiloSessionMock,
  queryRetiringHostedSession: queryRetiringHostedSessionMock,
}));

vi.mock('@kilocode/worker-utils', async importOriginal => ({
  ...(await importOriginal<typeof WorkerUtilsModule>()),
  hasOrganizationAccess: hasOrganizationAccessMock,
}));

vi.mock('./persistence/hosted-workspace-read.js', async importOriginal => ({
  ...(await importOriginal<typeof HostedWorkspaceReadModule>()),
  resolveHostedRootSession: resolveHostedRootSessionMock,
}));

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: admitsOrganizationCredentialMock,
}));

vi.mock('./session-sync-hosted-lifecycle.js', async importOriginal => ({
  ...(await importOriginal<typeof SessionSyncHostedLifecycle>()),
  lookupHostedSession: lookupHostedSessionMock,
}));

const { projectSessionAccessHttpError, requireCurrentSessionAccess, resolveCloneSource } =
  await import('./session-access.js');
const { withInteractiveSessionSso } = await import('./interactive-session-sso.js');

function createEnv(): Pick<Env, 'HYPERDRIVE'> {
  return {
    HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
  };
}

function createHostedEnv() {
  return {
    ...createEnv(),
    SESSION_SYNC: {} as Fetcher,
    STS: {} as Env['STS'],
  };
}

describe('requireCurrentSessionAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryRetiringHostedSessionMock.mockResolvedValue(false);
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

  it('resolves a rowless standalone hosted chat from its Session Sync summary', async () => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValue({
      ok: true,
      summary: {
        sessionID: 'ses_12345678901234567890123456',
        tenant: { type: 'user', id: 'usr_owner' },
        cloudAgentSessionId: 'agent_owned',
      },
    });

    await expect(
      requireCurrentSessionAccess({
        env: createHostedEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
        expectedOrganizationId: null,
        expectedKiloSessionId: 'ses_12345678901234567890123456',
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
    expect(lookupHostedSessionMock).toHaveBeenCalledWith(expect.anything(), undefined, {
      userId: 'usr_owner',
      cloudAgentSessionId: 'agent_owned',
    });
  });

  it('denies a rowless chat whose workspace deletion has started', async () => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValue({
      ok: true,
      summary: {
        sessionID: 'ses_12345678901234567890123456',
        tenant: { type: 'user', id: 'usr_owner' },
        cloudAgentSessionId: 'agent_owned',
      },
    });
    queryRetiringHostedSessionMock.mockResolvedValue(true);

    await expect(
      requireCurrentSessionAccess({
        env: createHostedEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(queryRetiringHostedSessionMock).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_owner',
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
  });

  it('does not trust a summary that names another Cloud Agent session or tenant', async () => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValueOnce({
      ok: true,
      summary: {
        sessionID: 'ses_12345678901234567890123456',
        tenant: { type: 'user', id: 'usr_owner' },
        cloudAgentSessionId: 'agent_other',
      },
    });

    await expect(
      requireCurrentSessionAccess({
        env: createHostedEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    lookupHostedSessionMock.mockResolvedValueOnce({
      ok: true,
      summary: {
        sessionID: 'ses_12345678901234567890123456',
        tenant: { type: 'organization', id: 'org_other' },
        cloudAgentSessionId: 'agent_owned',
      },
    });

    await expect(
      requireCurrentSessionAccess({
        env: createHostedEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
        expectedOrganizationId: 'org_current',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('keeps a failed Session Sync lookup retryable', async () => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValueOnce({
      ok: false,
      code: 'token_unavailable',
      transient: true,
    });

    await expect(
      requireCurrentSessionAccess({
        env: createHostedEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('does not consult Session Sync when the session row already resolves', async () => {
    queryAccessibleCloudAgentSessionMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });

    await expect(
      requireCurrentSessionAccess({
        env: createHostedEnv(),
        kiloUserId: 'usr_owner',
        cloudAgentSessionId: 'agent_owned',
      })
    ).resolves.toMatchObject({ organizationId: null });
    expect(lookupHostedSessionMock).not.toHaveBeenCalled();
  });
});

describe('resolveCloneSource', () => {
  const summary = (overrides: Record<string, unknown> = {}) => ({
    sessionID: 'ses_12345678901234567890123456',
    tenant: { type: 'user' as const, id: 'usr_owner' },
    cloudAgentSessionId: 'agent_owned',
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    queryRetiringHostedSessionMock.mockResolvedValue(false);
    hasOrganizationAccessMock.mockResolvedValue(true);
  });

  it('resolves a standalone hosted chat from its user-scoped Session Sync summary', async () => {
    queryAccessibleKiloSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValue({ ok: true, summary: summary() });

    await expect(
      resolveCloneSource(createHostedEnv(), undefined, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionId: 'agent_owned',
    });
    expect(lookupHostedSessionMock).toHaveBeenCalledWith(expect.anything(), undefined, {
      userId: 'usr_owner',
      sessionId: 'ses_12345678901234567890123456',
    });
    expect(queryAccessibleKiloSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ expectedOrganizationId: null })
    );
  });

  it('returns the workspace Cloud Agent id for a manifest source', async () => {
    queryAccessibleKiloSessionMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
    resolveHostedRootSessionMock.mockResolvedValue({ cloudAgentSessionId: 'agent_manifest' });

    await expect(
      resolveCloneSource(createHostedEnv(), undefined, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: null,
      })
    ).resolves.toEqual({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
      cloudAgentSessionId: 'agent_manifest',
    });
    expect(lookupHostedSessionMock).not.toHaveBeenCalled();
  });

  it('refuses a standalone source in another tenant', async () => {
    queryAccessibleKiloSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValue({
      ok: true,
      summary: summary({ tenant: { type: 'organization', id: 'org_other' } }),
    });

    await expect(
      resolveCloneSource(createHostedEnv(), undefined, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: null,
      })
    ).resolves.toBeNull();
  });

  it('refuses a standalone source whose live organization membership is gone', async () => {
    queryAccessibleKiloSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValue({
      ok: true,
      summary: summary({ tenant: { type: 'organization', id: 'org_current' } }),
    });
    hasOrganizationAccessMock.mockResolvedValue(false);

    await expect(
      resolveCloneSource(createHostedEnv(), undefined, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: 'org_current',
      })
    ).resolves.toBeNull();
  });

  it('refuses a manifest clone source in a deleting workspace', async () => {
    queryAccessibleKiloSessionMock.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
      organizationId: null,
    });
    queryRetiringHostedSessionMock.mockResolvedValue(true);

    await expect(
      resolveCloneSource(createHostedEnv(), undefined, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: null,
      })
    ).resolves.toBeNull();
    expect(resolveHostedRootSessionMock).not.toHaveBeenCalled();
  });

  it('refuses a retired or deleting standalone source', async () => {
    queryAccessibleKiloSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValue({ ok: true, summary: summary() });
    queryRetiringHostedSessionMock.mockResolvedValue(true);

    await expect(
      resolveCloneSource(createHostedEnv(), undefined, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: null,
      })
    ).resolves.toBeNull();
  });

  it('keeps a failed Session Sync lookup retryable', async () => {
    queryAccessibleKiloSessionMock.mockResolvedValue(null);
    lookupHostedSessionMock.mockResolvedValue({
      ok: false,
      code: 'token_unavailable',
      transient: true,
    });

    await expect(
      resolveCloneSource(createHostedEnv(), undefined, {
        kiloUserId: 'usr_owner',
        kiloSessionId: 'ses_12345678901234567890123456',
        organizationId: null,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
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
