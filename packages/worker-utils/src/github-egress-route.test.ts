import { describe, expect, it } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import { platform_integrations } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import {
  GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS,
  createGitHubEgressInstallationResolver,
  parseGitHubEgressOrganizationIds,
  resolveGitHubEgressInstallationRoute,
  resolveGitHubEgressRouteForOrganization,
  type GitHubEgressInstallationDb,
} from './github-egress-route';

const ENROLLED_ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const OTHER_ORGANIZATION = '22222222-2222-4222-8222-22222222222b';

type OrganizationRow = { organizationId: string | null };

/** The one query shape the resolver builds: select().from().innerJoin().where(). */
function fakeDb(
  rows: () => OrganizationRow[],
  onSelect: () => void = () => {}
): GitHubEgressInstallationDb {
  return {
    select: () => {
      onSelect();
      return {
        from: () => ({
          innerJoin: () => ({ where: async () => rows() }),
        }),
      };
    },
  } as unknown as GitHubEgressInstallationDb;
}

/** A fake database that also renders the `where` condition as SQL for inspection. */
function inspectingDb(
  rows: () => OrganizationRow[],
  onQuery: (sql: string) => void
): GitHubEgressInstallationDb {
  return {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: async (condition: unknown) => {
            const query = getWorkerDb('postgres://unused:unused@localhost:0/unused')
              .select()
              .from(platform_integrations)
              .where(condition as SQL)
              .toSQL();
            onQuery(query.sql);
            return rows();
          },
        }),
      }),
    }),
  } as unknown as GitHubEgressInstallationDb;
}

describe('parseGitHubEgressOrganizationIds', () => {
  it('enrolls no organization when the value is unset or blank', () => {
    for (const value of [undefined, null, '', '   ', ' , , ']) {
      expect(parseGitHubEgressOrganizationIds(value).size).toBe(0);
    }
  });

  it('trims whitespace, drops blank entries and keeps exact ids', () => {
    const parsed = parseGitHubEgressOrganizationIds(
      ` ${ENROLLED_ORGANIZATION} , ,${OTHER_ORGANIZATION},`
    );
    expect([...parsed]).toEqual([ENROLLED_ORGANIZATION, OTHER_ORGANIZATION]);
  });

  it('does not treat any entry as a wildcard', () => {
    expect(parseGitHubEgressOrganizationIds('*').has(ENROLLED_ORGANIZATION)).toBe(false);
  });
});

describe('resolveGitHubEgressRouteForOrganization', () => {
  it('uses the shared route for an enrolled organization', () => {
    expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: ENROLLED_ORGANIZATION,
        organizationIds: ENROLLED_ORGANIZATION,
      })
    ).toBe('shared');
  });

  it('keeps an unlisted, unknown or missing organization direct', () => {
    for (const organizationId of [OTHER_ORGANIZATION, 'unknown', undefined, null]) {
      expect(
        resolveGitHubEgressRouteForOrganization({
          organizationId,
          organizationIds: ENROLLED_ORGANIZATION,
        })
      ).toBe('direct');
    }
  });

  it('stays direct when the allowlist is unset or blank', () => {
    for (const organizationIds of [undefined, '', ' , ']) {
      expect(
        resolveGitHubEgressRouteForOrganization({
          organizationId: ENROLLED_ORGANIZATION,
          organizationIds,
        })
      ).toBe('direct');
    }
  });

  it('matches an exact id only', () => {
    expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: ENROLLED_ORGANIZATION.toUpperCase(),
        organizationIds: ENROLLED_ORGANIZATION,
      })
    ).toBe('direct');
    expect(
      resolveGitHubEgressRouteForOrganization({
        organizationId: ENROLLED_ORGANIZATION,
        organizationIds: `*`,
      })
    ).toBe('direct');
  });
});

describe('createGitHubEgressInstallationResolver', () => {
  it('keeps a missing installation or an unset allowlist direct without a database read', async () => {
    const db = fakeDb(
      () => {
        throw new Error('the database must not be read');
      },
      () => {
        throw new Error('the database must not be read');
      }
    );
    const resolver = createGitHubEgressInstallationResolver();
    await expect(
      resolver.forInstallation({
        installationId: undefined,
        organizationIds: ENROLLED_ORGANIZATION,
        db,
      })
    ).resolves.toBe('direct');
    await expect(
      resolver.forInstallation({ installationId: '1', organizationIds: '', db })
    ).resolves.toBe('direct');
  });

  it('resolves an installation through its active organization association', async () => {
    const resolver = createGitHubEgressInstallationResolver();
    await expect(
      resolver.forInstallation({
        installationId: '1',
        organizationIds: ENROLLED_ORGANIZATION,
        db: fakeDb(() => [{ organizationId: ENROLLED_ORGANIZATION }]),
      })
    ).resolves.toBe('shared');
    await expect(
      resolver.forInstallation({
        installationId: '2',
        organizationIds: ENROLLED_ORGANIZATION,
        db: fakeDb(() => [{ organizationId: OTHER_ORGANIZATION }]),
      })
    ).resolves.toBe('direct');
    await expect(
      resolver.forInstallation({
        installationId: '3',
        organizationIds: ENROLLED_ORGANIZATION,
        db: fakeDb(() => []),
      })
    ).resolves.toBe('direct');
    await expect(
      resolver.forInstallation({
        installationId: '4',
        organizationIds: ENROLLED_ORGANIZATION,
        db: fakeDb(() => [{ organizationId: null }]),
      })
    ).resolves.toBe('direct');
  });

  it('uses the shared route when any owner of a shared installation is enrolled', async () => {
    const resolver = createGitHubEgressInstallationResolver();
    await expect(
      resolver.forInstallation({
        installationId: '1',
        organizationIds: OTHER_ORGANIZATION,
        db: fakeDb(() => [
          { organizationId: ENROLLED_ORGANIZATION },
          { organizationId: OTHER_ORGANIZATION },
        ]),
      })
    ).resolves.toBe('shared');
  });

  it('excludes an auth-invalid association unless the mint is an authorized recovery', async () => {
    const conditions: string[] = [];
    const db = inspectingDb(
      () => [{ organizationId: ENROLLED_ORGANIZATION }],
      sql => {
        conditions.push(sql);
      }
    );
    const resolver = createGitHubEgressInstallationResolver();

    await expect(
      resolver.forInstallation({
        installationId: '1',
        organizationIds: ENROLLED_ORGANIZATION,
        db,
      })
    ).resolves.toBe('shared');
    await expect(
      resolver.forInstallation({
        installationId: '2',
        organizationIds: ENROLLED_ORGANIZATION,
        db,
        allowAuthenticationRecovery: true,
      })
    ).resolves.toBe('shared');

    expect(conditions[0]).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(conditions[1]).not.toContain('"platform_integrations"."auth_invalid_at"');
  });

  it('keeps the default and recovery lookups in separate cache entries', async () => {
    let selects = 0;
    const db = fakeDb(
      () => {
        selects += 1;
        // The first lookup through the default route finds no active association.
        return selects === 1 ? [] : [{ organizationId: ENROLLED_ORGANIZATION }];
      },
      () => {}
    );
    const resolver = createGitHubEgressInstallationResolver();
    const active = { installationId: '1', organizationIds: ENROLLED_ORGANIZATION, db };
    const recovery = { ...active, allowAuthenticationRecovery: true };

    await expect(resolver.forInstallation(active)).resolves.toBe('direct');
    await expect(resolver.forInstallation(recovery)).resolves.toBe('shared');
    expect(selects).toBe(2);

    await expect(resolver.forInstallation(active)).resolves.toBe('direct');
    await expect(resolver.forInstallation(recovery)).resolves.toBe('shared');
    expect(selects).toBe(2);
  });

  it('reads the mapping once per installation within the cache lifetime', async () => {
    let time = 0;
    let selects = 0;
    const db = fakeDb(
      () => [{ organizationId: ENROLLED_ORGANIZATION }],
      () => {
        selects += 1;
      }
    );
    const resolver = createGitHubEgressInstallationResolver({ now: () => time });
    const params = { installationId: '1', organizationIds: ENROLLED_ORGANIZATION, db };

    await expect(resolver.forInstallation(params)).resolves.toBe('shared');
    await expect(resolver.forInstallation(params)).resolves.toBe('shared');
    expect(selects).toBe(1);

    time = GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS - 1;
    await expect(resolver.forInstallation(params)).resolves.toBe('shared');
    expect(selects).toBe(1);

    time = GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS;
    await expect(resolver.forInstallation(params)).resolves.toBe('shared');
    expect(selects).toBe(2);
  });

  it('forgets a negative mapping on the same schedule', async () => {
    let time = 0;
    let selects = 0;
    const db = fakeDb(
      () => [],
      () => {
        selects += 1;
      }
    );
    const resolver = createGitHubEgressInstallationResolver({ now: () => time });
    const params = { installationId: '1', organizationIds: ENROLLED_ORGANIZATION, db };

    await expect(resolver.forInstallation(params)).resolves.toBe('direct');
    await expect(resolver.forInstallation(params)).resolves.toBe('direct');
    expect(selects).toBe(1);
    time = GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS;
    await expect(resolver.forInstallation(params)).resolves.toBe('direct');
    expect(selects).toBe(2);
  });

  it('keeps the cache bounded by the oldest entry', async () => {
    let selects = 0;
    const db = fakeDb(
      () => [{ organizationId: ENROLLED_ORGANIZATION }],
      () => {
        selects += 1;
      }
    );
    const resolver = createGitHubEgressInstallationResolver({ maxEntries: 1 });

    await resolver.forInstallation({
      installationId: '1',
      organizationIds: ENROLLED_ORGANIZATION,
      db,
    });
    await resolver.forInstallation({
      installationId: '2',
      organizationIds: ENROLLED_ORGANIZATION,
      db,
    });
    expect(selects).toBe(2);

    // The second lookup pushed the first entry out, so this one reads the mapping again.
    await resolver.forInstallation({
      installationId: '1',
      organizationIds: ENROLLED_ORGANIZATION,
      db,
    });
    expect(selects).toBe(3);
  });

  it('forgets every mapping on clear', async () => {
    let selects = 0;
    const db = fakeDb(
      () => [{ organizationId: ENROLLED_ORGANIZATION }],
      () => {
        selects += 1;
      }
    );
    const resolver = createGitHubEgressInstallationResolver();
    const params = { installationId: '1', organizationIds: ENROLLED_ORGANIZATION, db };

    await resolver.forInstallation(params);
    await resolver.forInstallation(params);
    expect(selects).toBe(1);
    resolver.clear();
    await resolver.forInstallation(params);
    expect(selects).toBe(2);
  });

  it('returns the enrolled owner beside the shared route and no organization on the direct route', async () => {
    const resolver = createGitHubEgressInstallationResolver();

    await expect(
      resolver.forInstallationResolution({
        installationId: '1',
        organizationIds: ENROLLED_ORGANIZATION,
        db: fakeDb(() => [{ organizationId: OTHER_ORGANIZATION }]),
      })
    ).resolves.toEqual({ route: 'direct', organizationId: null });
    await expect(
      resolver.forInstallationResolution({
        installationId: '2',
        organizationIds: ENROLLED_ORGANIZATION,
        db: fakeDb(() => [
          { organizationId: OTHER_ORGANIZATION },
          { organizationId: ENROLLED_ORGANIZATION },
        ]),
      })
    ).resolves.toEqual({ route: 'shared', organizationId: ENROLLED_ORGANIZATION });
    await expect(
      resolver.forInstallationResolution({
        installationId: '',
        organizationIds: ENROLLED_ORGANIZATION,
        db: fakeDb(() => []),
      })
    ).resolves.toEqual({ route: 'direct', organizationId: null });
  });

  it('shares one cached mapping between the route and the resolution', async () => {
    let selects = 0;
    const db = fakeDb(
      () => [{ organizationId: ENROLLED_ORGANIZATION }],
      () => {
        selects += 1;
      }
    );
    const resolver = createGitHubEgressInstallationResolver();
    const params = { installationId: '1', organizationIds: ENROLLED_ORGANIZATION, db };

    await expect(resolver.forInstallation(params)).resolves.toBe('shared');
    await expect(resolver.forInstallationResolution(params)).resolves.toEqual({
      route: 'shared',
      organizationId: ENROLLED_ORGANIZATION,
    });
    expect(selects).toBe(1);
  });
});

describe('resolveGitHubEgressInstallationRoute', () => {
  it('returns the enrolled owner for a shared installation', async () => {
    await expect(
      resolveGitHubEgressInstallationRoute({
        installationId: '1',
        organizationIds: ENROLLED_ORGANIZATION,
        db: fakeDb(() => [{ organizationId: ENROLLED_ORGANIZATION }]),
      })
    ).resolves.toEqual({ route: 'shared', organizationId: ENROLLED_ORGANIZATION });
  });

  it('stays direct without a lookup for a missing installation or allowlist', async () => {
    const db = fakeDb(() => {
      throw new Error('the database must not be read');
    });
    await expect(
      resolveGitHubEgressInstallationRoute({
        installationId: undefined,
        organizationIds: ENROLLED_ORGANIZATION,
        db,
      })
    ).resolves.toEqual({ route: 'direct', organizationId: null });
    await expect(
      resolveGitHubEgressInstallationRoute({
        installationId: '1',
        organizationIds: ' , ',
        db,
      })
    ).resolves.toEqual({ route: 'direct', organizationId: null });
  });
});
