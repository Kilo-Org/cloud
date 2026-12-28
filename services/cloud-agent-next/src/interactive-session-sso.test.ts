import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '@kilocode/db/client';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type { Env } from './types.js';

const { admitsOrganizationCredentialMock } = vi.hoisted(() => ({
  admitsOrganizationCredentialMock: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({ select: vi.fn() })),
}));

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: admitsOrganizationCredentialMock,
}));

const {
  currentInteractiveSessionSso,
  filterInteractiveSessionSso,
  requireInteractiveSessionSso,
  withInteractiveSessionSso,
} = await import('./interactive-session-sso.js');

function createEnv(): Pick<Env, 'HYPERDRIVE'> {
  return {
    HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
  };
}

describe('interactive session SSO request scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reuses an admission for the same organization within one request regardless of casing', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(true);
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await requireInteractiveSessionSso(env, 'org_current');
      await requireInteractiveSessionSso(env, 'ORG_CURRENT');
    });

    expect(admitsOrganizationCredentialMock).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent checks for the same organization within one request', async () => {
    let resolveAdmission: (admitted: boolean) => void = () => {};
    admitsOrganizationCredentialMock.mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          resolveAdmission = resolve;
        })
    );
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      const first = requireInteractiveSessionSso(env, 'org_current');
      const second = requireInteractiveSessionSso(env, 'ORG_CURRENT');
      resolveAdmission(true);
      await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    });

    expect(admitsOrganizationCredentialMock).toHaveBeenCalledTimes(1);
  });

  it('checks distinct organizations separately within one request', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(true);
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await requireInteractiveSessionSso(env, 'org_one');
      await requireInteractiveSessionSso(env, 'org_two');
    });

    expect(admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache refusals within one request', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(false);
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await expect(requireInteractiveSessionSso(env, 'org_current')).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(requireInteractiveSessionSso(env, 'org_current')).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });

    expect(admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache policy read failures within one request', async () => {
    admitsOrganizationCredentialMock.mockRejectedValue(new Error('database unavailable'));
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await expect(requireInteractiveSessionSso(env, 'org_current')).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      admitsOrganizationCredentialMock.mockResolvedValue(true);
      await expect(requireInteractiveSessionSso(env, 'org_current')).resolves.toBeUndefined();
    });

    expect(admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('keeps admissions scoped to each request', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(true);
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, () =>
      requireInteractiveSessionSso(env, 'org_current')
    );
    await withInteractiveSessionSso({ amr: ['oauth'] }, () =>
      requireInteractiveSessionSso(env, 'org_current')
    );

    expect(admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('preserves the public SSO shape without exposing or mutating tracking state', async () => {
    admitsOrganizationCredentialMock.mockResolvedValue(true);
    const env = createEnv();
    const sso = { amr: ['oauth'], ssoOrganizationId: 'org_sso' } as const;

    await withInteractiveSessionSso(sso, async () => {
      await requireInteractiveSessionSso(env, 'org_current');
      expect(currentInteractiveSessionSso()).toBe(sso);
      expect(Object.keys(sso)).toEqual(['amr', 'ssoOrganizationId']);
    });
  });

  it('skips policy reads for non-interactive callers and personal sessions', async () => {
    const env = createEnv();

    await requireInteractiveSessionSso(env, 'org_current');
    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await requireInteractiveSessionSso(env, null);
      await requireInteractiveSessionSso(env, undefined);
    });

    expect(admitsOrganizationCredentialMock).not.toHaveBeenCalled();
  });

  it('forwards a WorkerDb policy source directly to the live policy check', async () => {
    const db = { select: vi.fn() } as unknown as WorkerDb;

    admitsOrganizationCredentialMock.mockResolvedValue(false);
    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        requireInteractiveSessionSso(db, 'org_current')
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(admitsOrganizationCredentialMock).toHaveBeenCalledWith(db, {
      organizationId: 'org_current',
      amr: ['oauth'],
    });

    admitsOrganizationCredentialMock.mockRejectedValue(new Error('policy read failed'));
    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        requireInteractiveSessionSso(db, 'org_current')
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('filters items whose organization policy refuses the interactive credential', async () => {
    const env = createEnv();
    admitsOrganizationCredentialMock.mockImplementation(
      async (_db: unknown, params: { organizationId: string }) =>
        params.organizationId !== 'org_refused'
    );
    const items = [
      { id: 'personal', organizationId: null },
      { id: 'refused', organizationId: 'ORG_REFUSED' },
      { id: 'admitted', organizationId: 'org_admitted' },
    ];

    const filtered = await withInteractiveSessionSso({ amr: ['oauth'] }, () =>
      filterInteractiveSessionSso(env, items, item => item.organizationId)
    );

    expect(filtered.map(item => item.id)).toEqual(['personal', 'admitted']);
  });

  it('refuses the whole list when an organization policy read is unavailable', async () => {
    const env = createEnv();
    admitsOrganizationCredentialMock.mockRejectedValue(new Error('policy read failed'));

    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        filterInteractiveSessionSso(
          env,
          [{ organizationId: 'org_current' }],
          item => item.organizationId
        )
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('keeps every item unchanged without an interactive request scope', async () => {
    const env = createEnv();
    const items = [{ organizationId: 'org_current' }];

    await expect(
      filterInteractiveSessionSso(env, items, item => item.organizationId)
    ).resolves.toBe(items);
    expect(admitsOrganizationCredentialMock).not.toHaveBeenCalled();
  });
});
