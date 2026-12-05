import { describe, expect, it } from 'vitest';
import {
  GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS,
  createGitHubEgressInstallationResolver,
  parseGitHubEgressOrganizationIds,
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
});
