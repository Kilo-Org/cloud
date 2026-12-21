import { beforeEach, describe, expect, it } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { asc, eq, type SQL } from 'drizzle-orm';
import {
  GITHUB_EGRESS_ROUTE_CACHE_TTL_MS,
  clearGitHubEgressRouteCacheForTest,
  createGitHubEgressRouteResolver,
  resolveGitHubEgressInstallationRoute,
  resolveGitHubEgressRouteForInstallation,
  resolveGitHubEgressRouteForOrganization,
  type GitHubEgressRouteDb,
} from './github-egress-route';

const ENROLLED_ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const OTHER_ORGANIZATION = '22222222-2222-4222-8222-22222222221b';

const workerDb = getWorkerDb('postgres://unused:unused@localhost:0/unused');

type OrganizationRow = { enabled: boolean; readAt?: string };
type InstallationRow = { organizationId: string | null; enabled?: boolean | null; readAt?: string };

function renderOrganizationQuery(selection: Record<string, unknown>, condition: SQL): string {
  return workerDb
    .select(selection as never)
    .from(organizations)
    .where(condition)
    .limit(1)
    .toSQL().sql;
}

function renderInstallationQuery(selection: Record<string, unknown>, condition: SQL): string {
  return workerDb
    .select(selection as never)
    .from(platform_integrations)
    .innerJoin(organizations, eq(organizations.id, platform_integrations.owned_by_organization_id))
    .where(condition)
    .orderBy(asc(platform_integrations.owned_by_organization_id))
    .toSQL().sql;
}

function organizationDb(
  rows: () => OrganizationRow[],
  options: {
    onSelect?: (selection: Record<string, unknown>) => void;
    onQuery?: (query: string) => void;
  } = {}
): GitHubEgressRouteDb {
  return {
    select: (selection: Record<string, unknown>) => {
      options.onSelect?.(selection);
      return {
        from: () => ({
          where: (condition: SQL) => {
            options.onQuery?.(renderOrganizationQuery(selection, condition));
            return { limit: async () => rows() };
          },
        }),
      };
    },
  } as unknown as GitHubEgressRouteDb;
}

beforeEach(() => {
  clearGitHubEgressRouteCacheForTest();
});

function installationDb(
  rows: () => InstallationRow[],
  options: {
    onSelect?: (selection: Record<string, unknown>) => void;
    onQuery?: (query: string) => void;
  } = {}
): GitHubEgressRouteDb {
  return {
    select: (selection: Record<string, unknown>) => {
      options.onSelect?.(selection);
      return {
        from: () => ({
          innerJoin: () => ({
            where: (condition: SQL) => ({
              orderBy: async () => {
                options.onQuery?.(renderInstallationQuery(selection, condition));
                return rows();
              },
            }),
          }),
        }),
      };
    },
  } as unknown as GitHubEgressRouteDb;
}

describe('resolveGitHubEgressRouteForOrganization', () => {
  it('uses the shared route when the legacy allowlist contains the organization without reading the database', async () => {
    const db = organizationDb(
      () => {
        throw new Error('the database must not be read');
      },
      {
        onSelect: () => {
          throw new Error('the database must not be read');
        },
      }
    );
    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: ENROLLED_ORGANIZATION,
        legacyOrganizationIds: ` ${OTHER_ORGANIZATION},${ENROLLED_ORGANIZATION}, `,
        db,
      })
    ).resolves.toBe('shared');
    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: ENROLLED_ORGANIZATION,
        legacyOrganizationIds: ` ${ENROLLED_ORGANIZATION.toUpperCase()} `,
        db,
      })
    ).resolves.toBe('shared');
    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: ENROLLED_ORGANIZATION,
        legacyOrganizationIds: '*,',
        db: organizationDb(() => [{ enabled: false }]),
      })
    ).resolves.toBe('direct');
  });

  it('uses the shared route only when the organization admin setting is true', async () => {
    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: ENROLLED_ORGANIZATION,
        db: organizationDb(() => [{ enabled: true }]),
      })
    ).resolves.toBe('shared');
    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: OTHER_ORGANIZATION,
        db: organizationDb(() => [{ enabled: false }]),
      })
    ).resolves.toBe('direct');
    await expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: OTHER_ORGANIZATION,
        db: organizationDb(() => []),
      })
    ).resolves.toBe('direct');
  });

  it('stays direct without a database read for a missing organization id', async () => {
    const db = organizationDb(
      () => {
        throw new Error('the database must not be read');
      },
      {
        onSelect: () => {
          throw new Error('the database must not be read');
        },
      }
    );
    await expect(
      resolveGitHubEgressRouteForOrganization({ organizationId: undefined, db })
    ).resolves.toBe('direct');
    await expect(
      resolveGitHubEgressRouteForOrganization({ organizationId: null, db })
    ).resolves.toBe('direct');
  });

  it('caches the setting for the cache lifetime and ignores a deleted organization', async () => {
    let time = 0;
    let selects = 0;
    const conditions: string[] = [];
    const selections: Record<string, unknown>[] = [];
    const db = organizationDb(() => [{ enabled: true }], {
      onSelect: selection => {
        selects += 1;
        selections.push(selection);
      },
      onQuery: query => {
        conditions.push(query);
      },
    });
    const resolver = createGitHubEgressRouteResolver({ now: () => time });
    const params = { organizationId: ENROLLED_ORGANIZATION, db };

    await expect(resolver.forOrganization(params)).resolves.toBe('shared');
    await expect(resolver.forOrganization(params)).resolves.toBe('shared');
    expect(selects).toBe(1);

    time = GITHUB_EGRESS_ROUTE_CACHE_TTL_MS - 1;
    await expect(resolver.forOrganization(params)).resolves.toBe('shared');
    expect(selects).toBe(1);

    time = GITHUB_EGRESS_ROUTE_CACHE_TTL_MS;
    await expect(resolver.forOrganization(params)).resolves.toBe('shared');
    expect(selects).toBe(2);

    expect(selections[0]).toHaveProperty('readAt');
    expect(selections[0]).toHaveProperty('enabled');
    expect(conditions[0]).toContain('"organizations"."deleted_at" is null');
    expect(conditions[0]).toContain('github_egress_enabled');
    expect(conditions[0]).toContain('NOW()');
  });
});

describe('resolveGitHubEgressInstallationRoute', () => {
  it('returns the enabled organization for a shared installation', async () => {
    await expect(
      resolveGitHubEgressInstallationRoute({
        installationId: '1',
        db: installationDb(() => [{ organizationId: ENROLLED_ORGANIZATION, enabled: true }]),
      })
    ).resolves.toEqual({ route: 'shared', organizationId: ENROLLED_ORGANIZATION });
    await expect(
      resolveGitHubEgressRouteForInstallation({
        installationId: '1',
        db: installationDb(() => [{ organizationId: ENROLLED_ORGANIZATION, enabled: true }]),
      })
    ).resolves.toBe('shared');
  });

  it('keeps an installation without an enabled organization direct', async () => {
    await expect(
      resolveGitHubEgressInstallationRoute({
        installationId: '1',
        db: installationDb(() => []),
      })
    ).resolves.toEqual({ route: 'direct', organizationId: null });
    await expect(
      resolveGitHubEgressInstallationRoute({
        installationId: '1',
        db: installationDb(() => [{ organizationId: null }]),
      })
    ).resolves.toEqual({ route: 'direct', organizationId: null });
  });

  it('finds the enabled organization in any row of a shared installation', async () => {
    await expect(
      resolveGitHubEgressInstallationRoute({
        installationId: '1',
        db: installationDb(() => [
          { organizationId: null },
          { organizationId: ENROLLED_ORGANIZATION, enabled: true },
        ]),
      })
    ).resolves.toEqual({ route: 'shared', organizationId: ENROLLED_ORGANIZATION });
  });

  it('stays direct without a database read for a missing installation id', async () => {
    const db = installationDb(
      () => {
        throw new Error('the database must not be read');
      },
      {
        onSelect: () => {
          throw new Error('the database must not be read');
        },
      }
    );
    await expect(
      resolveGitHubEgressInstallationRoute({ installationId: undefined, db })
    ).resolves.toEqual({ route: 'direct', organizationId: null });
    await expect(resolveGitHubEgressInstallationRoute({ installationId: '', db })).resolves.toEqual(
      { route: 'direct', organizationId: null }
    );
  });

  it('excludes an auth-invalid association unless the mint is an authorized recovery', async () => {
    const conditions: string[] = [];
    const db = installationDb(() => [{ organizationId: ENROLLED_ORGANIZATION, enabled: true }], {
      onQuery: query => {
        conditions.push(query);
      },
    });

    await resolveGitHubEgressInstallationRoute({ installationId: '1', db });
    await resolveGitHubEgressInstallationRoute({
      installationId: '2',
      db,
      allowAuthenticationRecovery: true,
    });

    expect(conditions[0]).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(conditions[1]).not.toContain('"platform_integrations"."auth_invalid_at"');
  });

  it('caches the setting and mapping for the cache lifetime and refreshes after expiry', async () => {
    let time = 0;
    let rows: InstallationRow[] = [];
    let selects = 0;
    const selections: Record<string, unknown>[] = [];
    const conditions: string[] = [];
    const db = installationDb(() => rows, {
      onSelect: selection => {
        selects += 1;
        selections.push(selection);
      },
      onQuery: query => {
        conditions.push(query);
      },
    });
    const resolver = createGitHubEgressRouteResolver({ now: () => time });
    const params = { installationId: '1', db };

    await expect(resolver.forInstallation(params)).resolves.toBe('direct');
    rows = [{ organizationId: ENROLLED_ORGANIZATION, enabled: true }];
    await expect(resolver.forInstallation(params)).resolves.toBe('direct');
    expect(selects).toBe(1);

    time = GITHUB_EGRESS_ROUTE_CACHE_TTL_MS;
    await expect(resolver.forInstallation(params)).resolves.toBe('shared');
    expect(selects).toBe(2);

    expect(selections[0]).toHaveProperty('readAt');
    expect(selections[0]).toHaveProperty('organizationId');
    expect(selections[0]).toHaveProperty('enabled');
    expect(conditions[0]).toContain('github_egress_enabled');
    expect(conditions[0]).toContain('NOW()');
    expect(conditions[0]).toContain('"organizations"."deleted_at" is null');
    expect(conditions[0]).toContain('"platform_integrations"."suspended_at" is null');
    expect(conditions[0]).toContain('"platform_integrations"."github_disconnected_at" is null');
    expect(conditions[0]).toContain(
      'order by "platform_integrations"."owned_by_organization_id" asc'
    );
  });

  it('keeps default and recovery lookups in separate cache entries', async () => {
    let rows: InstallationRow[] = [];
    let selects = 0;
    const db = installationDb(() => rows, {
      onSelect: () => {
        selects += 1;
      },
      onQuery: query => {
        rows = query.includes('"platform_integrations"."auth_invalid_at" is null')
          ? []
          : [{ organizationId: ENROLLED_ORGANIZATION, enabled: true }];
      },
    });
    const resolver = createGitHubEgressRouteResolver();
    const active = { installationId: '1', db };
    const recovery = { ...active, allowAuthenticationRecovery: true };

    await expect(resolver.forInstallation(active)).resolves.toBe('direct');
    await expect(resolver.forInstallation(recovery)).resolves.toBe('shared');
    expect(selects).toBe(2);

    await expect(resolver.forInstallation(active)).resolves.toBe('direct');
    await expect(resolver.forInstallation(recovery)).resolves.toBe('shared');
    expect(selects).toBe(2);
  });

  it('keeps each route cache bounded by the oldest entry', async () => {
    let selects = 0;
    const db = installationDb(() => [{ organizationId: ENROLLED_ORGANIZATION, enabled: true }], {
      onSelect: () => {
        selects += 1;
      },
    });
    const resolver = createGitHubEgressRouteResolver({ maxEntries: 1 });

    await expect(resolver.forInstallation({ installationId: '1', db })).resolves.toBe('shared');
    await expect(resolver.forInstallation({ installationId: '2', db })).resolves.toBe('shared');
    expect(selects).toBe(2);

    await expect(resolver.forInstallation({ installationId: '1', db })).resolves.toBe('shared');
    expect(selects).toBe(3);
  });

  it('honors the legacy allowlist and keys the cache by the allowlist', async () => {
    let selects = 0;
    const db = installationDb(
      () => [
        { organizationId: ENROLLED_ORGANIZATION, enabled: false },
        { organizationId: OTHER_ORGANIZATION, enabled: false },
      ],
      {
        onSelect: () => {
          selects += 1;
        },
      }
    );
    const resolver = createGitHubEgressRouteResolver();

    await expect(
      resolver.forInstallationResolution({
        installationId: '1',
        legacyOrganizationIds: ` ${OTHER_ORGANIZATION} `,
        db,
      })
    ).resolves.toEqual({ route: 'shared', organizationId: OTHER_ORGANIZATION });
    await expect(
      resolver.forInstallationResolution({
        installationId: '1',
        legacyOrganizationIds: ` ${OTHER_ORGANIZATION.toUpperCase()} `,
        db,
      })
    ).resolves.toEqual({ route: 'shared', organizationId: OTHER_ORGANIZATION });
    await expect(
      resolver.forInstallationResolution({
        installationId: '1',
        legacyOrganizationIds: ` ${ENROLLED_ORGANIZATION} `,
        db,
      })
    ).resolves.toEqual({ route: 'shared', organizationId: ENROLLED_ORGANIZATION });
    await expect(resolver.forInstallationResolution({ installationId: '1', db })).resolves.toEqual({
      route: 'direct',
      organizationId: null,
    });
    expect(selects).toBe(3);
  });

  it('does not cache a failed lookup', async () => {
    let selects = 0;
    const failure = new Error('synthetic route query failure');
    const db = installationDb(
      () => {
        if (selects === 1) throw failure;
        return [{ organizationId: ENROLLED_ORGANIZATION, enabled: true }];
      },
      {
        onSelect: () => {
          selects += 1;
        },
      }
    );
    const resolver = createGitHubEgressRouteResolver();
    const params = { installationId: '1', db };

    await expect(resolver.forInstallation(params)).rejects.toBe(failure);
    await expect(resolver.forInstallation(params)).resolves.toBe('shared');
    expect(selects).toBe(2);
  });
});
