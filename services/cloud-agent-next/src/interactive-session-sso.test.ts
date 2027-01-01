import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerDb } from '@kilocode/db/client';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type { Env } from './types.js';

const mocks = vi.hoisted(() => ({
  admitsOrganizationCredentialMock: vi.fn(),
  getWorkerDb: vi.fn(),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: mocks.getWorkerDb,
}));

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: mocks.admitsOrganizationCredentialMock,
}));

const {
  currentInteractiveSessionSso,
  filterInteractiveSessionSso,
  requireInteractiveSessionSso,
  withInteractiveSessionSso,
} = await import('./interactive-session-sso.js');

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';
const ORG_C = '00000000-0000-4000-8000-000000000003';
const PARENT_A = '00000000-0000-4000-8000-000000000004';
const PARENT_B = '00000000-0000-4000-8000-000000000005';

function createEnv(): Pick<Env, 'HYPERDRIVE'> {
  return {
    HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
  };
}

function organizationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ORG_A,
    deletedAt: null,
    domains: [] as string[],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [] as string[],
    parentParentOrganizationId: null,
    workosOrganizationId: null,
    parentWorkosOrganizationId: null,
    domainAuthorities: [],
    ...overrides,
  };
}

function ssoAuthority(organizationId: string, domain: string) {
  return {
    id: organizationId,
    domain,
    matchedDomain: domain.toLowerCase(),
    parentOrganizationId: null,
    workosOrganizationId: null,
  };
}

/** A read client whose selects answer from `batches` in order and counts each select. */
function fakeDb(batches: unknown[][]) {
  const queue = [...batches];
  const select = vi.fn((_selection?: unknown) => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.leftJoin = () => chain;
    chain.innerJoin = () => chain;
    chain.where = () => chain;
    chain.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
      Promise.resolve(queue.shift() ?? []).then(resolve, reject);
    return chain;
  });
  return { db: { select } as unknown as WorkerDb, select };
}

function refusingDb(error: Error) {
  const select = vi.fn(() => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.leftJoin = () => chain;
    chain.where = () => chain;
    chain.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
      Promise.reject(error).then(resolve, reject);
    return chain;
  });
  return { db: { select } as unknown as WorkerDb, select };
}

describe('interactive session SSO request scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getWorkerDb.mockReset();
    mocks.getWorkerDb.mockReturnValue({ select: vi.fn() });
    mocks.admitsOrganizationCredentialMock.mockReset();
  });

  it('reuses an admission for the same organization within one request regardless of casing', async () => {
    mocks.admitsOrganizationCredentialMock.mockResolvedValue(true);
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await requireInteractiveSessionSso(env, 'org_current');
      await requireInteractiveSessionSso(env, 'ORG_CURRENT');
    });

    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent checks for the same organization within one request', async () => {
    let resolveAdmission: (admitted: boolean) => void = () => {};
    mocks.admitsOrganizationCredentialMock.mockImplementation(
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

    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(1);
  });

  it('checks distinct organizations separately within one request', async () => {
    mocks.admitsOrganizationCredentialMock.mockResolvedValue(true);
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await requireInteractiveSessionSso(env, 'org_one');
      await requireInteractiveSessionSso(env, 'org_two');
    });

    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache refusals within one request', async () => {
    mocks.admitsOrganizationCredentialMock.mockResolvedValue(false);
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await expect(requireInteractiveSessionSso(env, 'org_current')).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(requireInteractiveSessionSso(env, 'org_current')).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });

    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache policy read failures within one request', async () => {
    mocks.admitsOrganizationCredentialMock.mockRejectedValue(new Error('database unavailable'));
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, async () => {
      await expect(requireInteractiveSessionSso(env, 'org_current')).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      });
      mocks.admitsOrganizationCredentialMock.mockResolvedValue(true);
      await expect(requireInteractiveSessionSso(env, 'org_current')).resolves.toBeUndefined();
    });

    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('keeps admissions scoped to each request', async () => {
    mocks.admitsOrganizationCredentialMock.mockResolvedValue(true);
    const env = createEnv();

    await withInteractiveSessionSso({ amr: ['oauth'] }, () =>
      requireInteractiveSessionSso(env, 'org_current')
    );
    await withInteractiveSessionSso({ amr: ['oauth'] }, () =>
      requireInteractiveSessionSso(env, 'org_current')
    );

    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);
  });

  it('preserves the public SSO shape without exposing or mutating tracking state', async () => {
    mocks.admitsOrganizationCredentialMock.mockResolvedValue(true);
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

    expect(mocks.admitsOrganizationCredentialMock).not.toHaveBeenCalled();
    expect(mocks.getWorkerDb).not.toHaveBeenCalled();
  });

  it('forwards a WorkerDb policy source directly to the live policy check', async () => {
    const db = { select: vi.fn() } as unknown as WorkerDb;

    mocks.admitsOrganizationCredentialMock.mockResolvedValue(false);
    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        requireInteractiveSessionSso(db, 'org_current')
      )
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledWith(db, {
      organizationId: 'org_current',
      amr: ['oauth'],
    });

    mocks.admitsOrganizationCredentialMock.mockRejectedValue(new Error('policy read failed'));
    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        requireInteractiveSessionSso(db, 'org_current')
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('delegates a single uncached organization to the single-organization check', async () => {
    const env = createEnv();
    mocks.admitsOrganizationCredentialMock.mockResolvedValue(false);
    const items = [
      { id: 'personal', organizationId: null },
      { id: 'refused', organizationId: ORG_A },
    ];

    const filtered = await withInteractiveSessionSso({ amr: ['oauth'] }, () =>
      filterInteractiveSessionSso(env, items, item => item.organizationId)
    );

    expect(filtered.map(item => item.id)).toEqual(['personal']);
    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(1);
    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(1);
  });

  it('batches distinct organizations into one pool and one query', async () => {
    const env = createEnv();
    const fake = fakeDb([
      [
        organizationRow({ id: ORG_A }),
        organizationRow({
          id: ORG_B,
          domains: ['acme.test'],
          domainAuthorities: [ssoAuthority(ORG_B, 'acme.test')],
        }),
      ],
    ]);
    mocks.getWorkerDb.mockReturnValue(fake.db);
    const items = [
      { id: 'personal', organizationId: null },
      { id: 'refused', organizationId: ORG_B.toUpperCase() },
      { id: 'admitted', organizationId: ORG_A },
    ];

    const filtered = await withInteractiveSessionSso({ amr: undefined }, () =>
      filterInteractiveSessionSso(env, items, item => item.organizationId)
    );

    expect(filtered.map(item => item.id)).toEqual(['personal', 'admitted']);
    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(1);
    expect(fake.select).toHaveBeenCalledTimes(1);
    expect(mocks.admitsOrganizationCredentialMock).not.toHaveBeenCalled();
    const selection = fake.select.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(selection).toHaveProperty('domains');
    expect(selection).toHaveProperty('domainAuthorities');
  });

  it('falls back to one batched live authority read for edge-normalized domains', async () => {
    const env = createEnv();
    const edgeDomain = 'münchen.de';
    const normalizedDomain = 'xn--mnchen-3ya.de';
    const fake = fakeDb([
      [
        organizationRow({ id: ORG_A }),
        organizationRow({ id: ORG_B, domains: [edgeDomain], domainAuthorities: [] }),
      ],
      [
        {
          ...ssoAuthority(ORG_B, edgeDomain),
          matchedDomain: normalizedDomain,
        },
      ],
    ]);
    mocks.getWorkerDb.mockReturnValue(fake.db);
    const items = [
      { id: 'open', organizationId: ORG_A },
      { id: 'edge', organizationId: ORG_B },
    ];

    const filtered = await withInteractiveSessionSso(
      { amr: ['sso'], tokenOrganizationId: ORG_B },
      () => filterInteractiveSessionSso(env, items, item => item.organizationId)
    );

    expect(filtered.map(item => item.id)).toEqual(['open', 'edge']);
    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(1);
    expect(fake.select).toHaveBeenCalledTimes(2);
  });

  it('enforces the WorkOS binding of batched organization policies', async () => {
    const env = createEnv();
    const fake = fakeDb([
      [
        organizationRow({
          id: ORG_A,
          domains: ['acme.test'],
          workosOrganizationId: 'org_workos_a',
          domainAuthorities: [
            { ...ssoAuthority(ORG_A, 'acme.test'), workosOrganizationId: 'org_workos_a' },
          ],
        }),
        organizationRow({
          id: ORG_B,
          domains: ['beta.test'],
          workosOrganizationId: 'org_workos_b',
          domainAuthorities: [
            { ...ssoAuthority(ORG_B, 'beta.test'), workosOrganizationId: 'org_workos_b' },
          ],
        }),
      ],
    ]);
    mocks.getWorkerDb.mockReturnValue(fake.db);
    const items = [
      { id: 'matching', organizationId: ORG_A },
      { id: 'mismatching', organizationId: ORG_B },
    ];

    const filtered = await withInteractiveSessionSso(
      { amr: ['sso'], ssoOrganizationId: 'org_workos_a' },
      () => filterInteractiveSessionSso(env, items, item => item.organizationId)
    );

    expect(filtered.map(item => item.id)).toEqual(['matching']);
    expect(mocks.admitsOrganizationCredentialMock).not.toHaveBeenCalled();
    expect(fake.select).toHaveBeenCalledTimes(1);
  });

  it('evaluates batched policies inherited from a direct parent', async () => {
    const env = createEnv();
    const parentAuthority = (
      organizationId: string,
      domain: string,
      workosOrganizationId: string
    ) => ({
      id: organizationId,
      domain,
      matchedDomain: domain,
      parentOrganizationId: null,
      workosOrganizationId,
    });
    const fake = fakeDb([
      [
        organizationRow({
          id: ORG_A,
          parentOrganizationId: PARENT_A,
          parentId: PARENT_A,
          parentDomains: ['parent-a.test'],
          parentWorkosOrganizationId: 'org_workos_parent_a',
          domainAuthorities: [parentAuthority(PARENT_A, 'parent-a.test', 'org_workos_parent_a')],
        }),
        organizationRow({
          id: ORG_B,
          parentOrganizationId: PARENT_B,
          parentId: PARENT_B,
          parentDomains: ['parent-b.test'],
          parentWorkosOrganizationId: 'org_workos_parent_b',
          domainAuthorities: [parentAuthority(PARENT_B, 'parent-b.test', 'org_workos_parent_b')],
        }),
      ],
    ]);
    mocks.getWorkerDb.mockReturnValue(fake.db);
    const items = [
      { id: 'inherited-matching', organizationId: ORG_A },
      { id: 'inherited-mismatching', organizationId: ORG_B },
    ];

    const filtered = await withInteractiveSessionSso(
      {
        amr: ['sso'],
        tokenOrganizationId: PARENT_A,
        ssoOrganizationId: 'org_workos_parent_a',
      },
      () => filterInteractiveSessionSso(env, items, item => item.organizationId)
    );

    expect(filtered.map(item => item.id)).toEqual(['inherited-matching']);
    expect(mocks.admitsOrganizationCredentialMock).not.toHaveBeenCalled();
    expect(fake.select).toHaveBeenCalledTimes(1);
  });

  it('refuses missing and soft-deleted organizations in a batch as FORBIDDEN', async () => {
    const env = createEnv();
    const fake = fakeDb([
      [
        organizationRow({ id: ORG_A }),
        organizationRow({ id: ORG_C, deletedAt: '2026-01-01T00:00:00.000Z' }),
      ],
    ]);
    mocks.getWorkerDb.mockReturnValue(fake.db);
    const items = [
      { id: 'open', organizationId: ORG_A },
      { id: 'missing', organizationId: ORG_B },
      { id: 'deleted', organizationId: ORG_C },
    ];

    const filtered = await withInteractiveSessionSso({ amr: ['sso'] }, () =>
      filterInteractiveSessionSso(env, items, item => item.organizationId)
    );

    expect(filtered.map(item => item.id)).toEqual(['open']);
    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(1);
    expect(fake.select).toHaveBeenCalledTimes(1);
  });

  it('refuses a batched list when the policy read fails and does not cache the failure', async () => {
    const env = createEnv();
    mocks.getWorkerDb.mockReturnValue(refusingDb(new Error('database unavailable')).db);
    const items = [
      { id: 'a', organizationId: ORG_A },
      { id: 'b', organizationId: ORG_B },
    ];

    await withInteractiveSessionSso({ amr: ['sso'] }, async () => {
      await expect(
        filterInteractiveSessionSso(env, items, item => item.organizationId)
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      });

      const fake = fakeDb([[organizationRow({ id: ORG_A }), organizationRow({ id: ORG_B })]]);
      mocks.getWorkerDb.mockReturnValue(fake.db);
      await expect(
        filterInteractiveSessionSso(env, items, item => item.organizationId)
      ).resolves.toBe(items);
      expect(fake.select).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(2);
  });

  it('deregisters a settled batched check while another check is still pending', async () => {
    const env = createEnv();
    const refusedRow = organizationRow({
      id: ORG_B,
      domains: ['refused.test'],
      domainAuthorities: [ssoAuthority(ORG_B, 'refused.test')],
    });
    const fake = fakeDb([[refusedRow, organizationRow({ id: ORG_C })]]);
    mocks.getWorkerDb.mockReturnValue(fake.db);

    await withInteractiveSessionSso({ amr: undefined }, async () => {
      let resolveA: (admitted: boolean) => void = () => {};
      mocks.admitsOrganizationCredentialMock.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            resolveA = resolve;
          })
      );
      const aCheck = requireInteractiveSessionSso(env, ORG_A);
      const items = [
        { id: 'a', organizationId: ORG_A },
        { id: 'b', organizationId: ORG_B },
        { id: 'c', organizationId: ORG_C },
      ];
      const filtered = filterInteractiveSessionSso(env, items, item => item.organizationId);

      await new Promise(resolve => setTimeout(resolve, 0));
      mocks.admitsOrganizationCredentialMock.mockResolvedValue(true);
      await expect(requireInteractiveSessionSso(env, ORG_B)).resolves.toBeUndefined();
      expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(2);

      resolveA(true);
      await expect(aCheck).resolves.toBeUndefined();
      await expect(filtered).resolves.toEqual([items[0], items[2]]);
    });
  });

  it('does not cache a batched refusal and cleans up its in-flight entry', async () => {
    const env = createEnv();
    const refusedRow = organizationRow({
      id: ORG_A,
      domains: ['refused.test'],
      domainAuthorities: [ssoAuthority(ORG_A, 'refused.test')],
    });
    const fake = fakeDb([[refusedRow, organizationRow({ id: ORG_B })], [refusedRow]]);
    mocks.getWorkerDb.mockReturnValue(fake.db);
    const items = [
      { id: 'refused', organizationId: ORG_A },
      { id: 'admitted', organizationId: ORG_B },
    ];

    await withInteractiveSessionSso({ amr: undefined }, async () => {
      const filtered = await filterInteractiveSessionSso(env, items, item => item.organizationId);
      expect(filtered.map(item => item.id)).toEqual(['admitted']);
      await expect(requireInteractiveSessionSso(env, ORG_A)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });

    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(2);
    expect(fake.select).toHaveBeenCalledTimes(1);
    expect(mocks.admitsOrganizationCredentialMock).toHaveBeenCalledTimes(1);
  });

  it('reuses batched admissions for each organization within one request regardless of casing', async () => {
    const env = createEnv();
    const fake = fakeDb([[organizationRow({ id: ORG_A }), organizationRow({ id: ORG_B })]]);
    mocks.getWorkerDb.mockReturnValue(fake.db);
    const items = [
      { id: 'a', organizationId: ORG_A },
      { id: 'b', organizationId: ORG_B },
    ];

    await withInteractiveSessionSso({ amr: undefined }, async () => {
      await expect(
        filterInteractiveSessionSso(env, items, item => item.organizationId)
      ).resolves.toEqual(items);
      await expect(requireInteractiveSessionSso(env, ORG_A.toUpperCase())).resolves.toBeUndefined();
      await expect(requireInteractiveSessionSso(env, ORG_B.toUpperCase())).resolves.toBeUndefined();
    });

    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(1);
    expect(fake.select).toHaveBeenCalledTimes(1);
  });

  it('maps synchronous policy database setup failures without caching them', async () => {
    const env = createEnv();
    const setupError = new Error('bad connection string');
    const batchedItems = [
      { id: 'a', organizationId: ORG_A },
      { id: 'b', organizationId: ORG_B },
    ];

    mocks.getWorkerDb.mockImplementationOnce(() => {
      throw setupError;
    });
    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () =>
        filterInteractiveSessionSso(env, batchedItems, item => item.organizationId)
      )
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
      cause: setupError,
    });

    mocks.getWorkerDb.mockImplementationOnce(() => {
      throw setupError;
    });
    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () => requireInteractiveSessionSso(env, ORG_A))
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
      cause: setupError,
    });

    mocks.admitsOrganizationCredentialMock.mockResolvedValue(true);
    await expect(
      withInteractiveSessionSso({ amr: ['oauth'] }, () => requireInteractiveSessionSso(env, ORG_A))
    ).resolves.toBeUndefined();
    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent checks on a batched in-flight lookup', async () => {
    const env = createEnv();
    let resolveRows: (rows: unknown[]) => void = () => {};
    const pendingRows = new Promise<unknown[]>(resolve => {
      resolveRows = resolve;
    });
    const select = vi.fn(() => {
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.leftJoin = () => chain;
      chain.where = () => chain;
      chain.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
        pendingRows.then(resolve, reject);
      return chain;
    });
    mocks.getWorkerDb.mockReturnValue({ select } as unknown as WorkerDb);
    const items = [
      { id: 'a', organizationId: ORG_A },
      { id: 'b', organizationId: ORG_B },
    ];

    await withInteractiveSessionSso({ amr: ['sso'] }, async () => {
      const batched = filterInteractiveSessionSso(env, items, item => item.organizationId);
      const concurrent = requireInteractiveSessionSso(env, ORG_A);
      resolveRows([organizationRow({ id: ORG_A }), organizationRow({ id: ORG_B })]);
      await expect(concurrent).resolves.toBeUndefined();
      await expect(batched).resolves.toEqual(items);
    });

    expect(mocks.getWorkerDb).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('refuses the whole list when an organization policy read is unavailable', async () => {
    const env = createEnv();
    mocks.admitsOrganizationCredentialMock.mockRejectedValue(new Error('policy read failed'));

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
    expect(mocks.admitsOrganizationCredentialMock).not.toHaveBeenCalled();
    expect(mocks.getWorkerDb).not.toHaveBeenCalled();
  });
});
