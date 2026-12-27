import { createCallerForUser } from '@/routers/test-utils';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cliSessions,
  cli_sessions_v2,
  organization_memberships,
  organization_sso_domains,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { unifiedSessionsRouter } from './unified-sessions-router';

describe('unifiedSessionsRouter organization scope', () => {
  let user: User;
  let activeOrganization: Organization;
  let removedOrganization: Organization;
  let deletedOrganization: Organization;
  const sessionIds = [
    `ses_unified_${crypto.randomUUID()}`,
    `ses_unified_${crypto.randomUUID()}`,
    `ses_unified_${crypto.randomUUID()}`,
    `ses_unified_${crypto.randomUUID()}`,
  ];

  beforeAll(async () => {
    user = await insertTestUser();
    activeOrganization = await createTestOrganization(
      `Unified active ${crypto.randomUUID()}`,
      user.id,
      0
    );
    removedOrganization = await createTestOrganization(
      `Unified removed ${crypto.randomUUID()}`,
      user.id,
      0
    );
    deletedOrganization = await createTestOrganization(
      `Unified deleted ${crypto.randomUUID()}`,
      user.id,
      0
    );

    await db.insert(cli_sessions_v2).values([
      {
        session_id: sessionIds[0],
        kilo_user_id: user.id,
        organization_id: null,
        created_on_platform: 'unknown',
      },
      {
        session_id: sessionIds[1],
        kilo_user_id: user.id,
        organization_id: activeOrganization.id,
        created_on_platform: 'unknown',
      },
      {
        session_id: sessionIds[2],
        kilo_user_id: user.id,
        organization_id: removedOrganization.id,
        created_on_platform: 'unknown',
      },
      {
        session_id: sessionIds[3],
        kilo_user_id: user.id,
        organization_id: deletedOrganization.id,
        created_on_platform: 'unknown',
      },
    ]);

    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, removedOrganization.id),
          eq(organization_memberships.kilo_user_id, user.id)
        )
      );
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deletedOrganization.id));
  });

  afterAll(async () => {
    await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, sessionIds));
    await db
      .delete(organization_memberships)
      .where(
        inArray(organization_memberships.organization_id, [
          activeOrganization.id,
          removedOrganization.id,
          deletedOrganization.id,
        ])
      );
    await db
      .delete(organizations)
      .where(
        inArray(organizations.id, [
          activeOrganization.id,
          removedOrganization.id,
          deletedOrganization.id,
        ])
      );
  });

  it('keeps personal and active org sessions in an unfiltered list', async () => {
    const caller = await createCallerForUser(user.id);
    const result = await caller.unifiedSessions.list({});

    const ids = result.cliSessions.map(session => session.session_id);
    expect(ids).toEqual(expect.arrayContaining([sessionIds[0], sessionIds[1]]));
    expect(ids).not.toContain(sessionIds[2]);
    expect(ids).not.toContain(sessionIds[3]);
  });

  it('denies an explicit scope for a soft-deleted organization', async () => {
    const caller = await createCallerForUser(user.id);

    await expect(
      caller.unifiedSessions.list({ organizationId: deletedOrganization.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('unifiedSessionsRouter input bounds', () => {
  it('refuses unbounded search, offset and filter input', async () => {
    const user = await insertTestUser();
    const caller = unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });
    const oversized = [
      { search_string: 'x'.repeat(257) },
      { search_string: 'x', offset: 1_000_000 },
      { search_string: 'x', gitUrl: Array.from({ length: 101 }, () => 'https://a.test/b') },
      { search_string: 'x', gitUrl: 'x'.repeat(2049) },
      { search_string: 'x', createdOnPlatform: Array.from({ length: 101 }, () => 'cli') },
    ];
    for (const input of oversized) {
      await expect(caller.search(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });
});

describe('unifiedSessionsRouter unfiltered SSO policy enforcement', () => {
  type Scope = 'personal' | 'nonSso' | 'direct' | 'parent' | 'child' | 'misconfigured';
  const scopes: Scope[] = ['personal', 'nonSso', 'direct', 'parent', 'child', 'misconfigured'];

  let user: User;
  let nonSsoOrganization: Organization;
  let directSsoOrganization: Organization;
  let parentSsoOrganization: Organization;
  let childSsoOrganization: Organization;
  let misconfiguredOrganization: Organization;
  const organizationIds: string[] = [];
  const rowIds = {} as Record<Scope, { v1: string; v2: string }>;
  const gitUrls = {} as Record<Scope, string>;
  const organizationForScope: Partial<Record<Scope, string>> = {};
  let needle: string;
  let updatedSince: string;

  const idsFor = (...allowed: Scope[]) =>
    allowed.flatMap(scope => [rowIds[scope].v1, rowIds[scope].v2]);

  beforeAll(async () => {
    user = await insertTestUser();
    needle = `unifiedsso${crypto.randomUUID().replaceAll('-', '')}`;
    updatedSince = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    nonSsoOrganization = await createTestOrganization(
      `Unified SSO non-required ${crypto.randomUUID()}`,
      user.id,
      0
    );
    directSsoOrganization = await createTestOrganization(
      `Unified SSO direct ${crypto.randomUUID()}`,
      user.id,
      0
    );
    parentSsoOrganization = await createTestOrganization(
      `Unified SSO parent ${crypto.randomUUID()}`,
      user.id,
      0
    );
    childSsoOrganization = await createTestOrganization(
      `Unified SSO child ${crypto.randomUUID()}`,
      user.id,
      0
    );
    misconfiguredOrganization = await createTestOrganization(
      `Unified SSO misconfigured ${crypto.randomUUID()}`,
      user.id,
      0
    );

    directSsoOrganization = {
      ...directSsoOrganization,
      external_org_id: `workos_${crypto.randomUUID()}`,
    };
    await db
      .update(organizations)
      .set({
        external_org_id: directSsoOrganization.external_org_id,
        parent_organization_id: null,
      })
      .where(eq(organizations.id, directSsoOrganization.id));
    await db
      .update(organizations)
      .set({ external_org_id: `workos_${crypto.randomUUID()}` })
      .where(eq(organizations.id, parentSsoOrganization.id));
    await db
      .update(organizations)
      .set({ parent_organization_id: parentSsoOrganization.id })
      .where(eq(organizations.id, childSsoOrganization.id));

    const [parentWithWorkos] = await db
      .select({ external_org_id: organizations.external_org_id })
      .from(organizations)
      .where(eq(organizations.id, parentSsoOrganization.id));
    const [directWithWorkos] = await db
      .select({ external_org_id: organizations.external_org_id })
      .from(organizations)
      .where(eq(organizations.id, directSsoOrganization.id));
    parentSsoOrganization = {
      ...parentSsoOrganization,
      external_org_id: parentWithWorkos?.external_org_id ?? null,
    };
    directSsoOrganization = {
      ...directSsoOrganization,
      external_org_id: directWithWorkos?.external_org_id ?? null,
    };

    await db.insert(organization_sso_domains).values([
      {
        organization_id: directSsoOrganization.id,
        domain: `${crypto.randomUUID()}.direct-sso.example.com`,
      },
      {
        organization_id: parentSsoOrganization.id,
        domain: `${crypto.randomUUID()}.parent-sso.example.com`,
      },
      {
        organization_id: misconfiguredOrganization.id,
        domain: `not a domain ${crypto.randomUUID()}`,
      },
    ]);

    organizationIds.push(
      nonSsoOrganization.id,
      directSsoOrganization.id,
      parentSsoOrganization.id,
      childSsoOrganization.id,
      misconfiguredOrganization.id
    );
    organizationForScope.nonSso = nonSsoOrganization.id;
    organizationForScope.direct = directSsoOrganization.id;
    organizationForScope.parent = parentSsoOrganization.id;
    organizationForScope.child = childSsoOrganization.id;
    organizationForScope.misconfigured = misconfiguredOrganization.id;

    const v1Rows: (typeof cliSessions.$inferInsert)[] = [];
    const v2Rows: (typeof cli_sessions_v2.$inferInsert)[] = [];
    for (const scope of scopes) {
      const v1 = crypto.randomUUID();
      const v2 = `ses_unified_sso_${crypto.randomUUID()}`;
      const gitUrl = `https://example.com/${needle}/${scope}.git`;
      rowIds[scope] = { v1, v2 };
      gitUrls[scope] = gitUrl;
      const organizationId = organizationForScope[scope] ?? null;
      v1Rows.push({
        session_id: v1,
        kilo_user_id: user.id,
        title: `${needle} ${scope} v1`,
        organization_id: organizationId,
        git_url: gitUrl,
      });
      v2Rows.push({
        session_id: v2,
        kilo_user_id: user.id,
        title: `${needle} ${scope} v2`,
        organization_id: organizationId,
        git_url: gitUrl,
      });
    }
    await db.insert(cliSessions).values(v1Rows);
    await db.insert(cli_sessions_v2).values(v2Rows);
  });

  afterAll(async () => {
    const sessionIdsV1 = scopes.map(scope => rowIds[scope].v1);
    const sessionIdsV2 = scopes.map(scope => rowIds[scope].v2);
    await db.delete(cliSessions).where(inArray(cliSessions.session_id, sessionIdsV1));
    await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, sessionIdsV2));
    if (organizationIds.length > 0) {
      await db
        .delete(organization_sso_domains)
        .where(inArray(organization_sso_domains.organization_id, organizationIds));
      await db
        .delete(organization_memberships)
        .where(inArray(organization_memberships.organization_id, organizationIds));
      await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    }
  });

  function browserCaller(browserSso: {
    ssoOrganizationId?: string;
    workosOrganizationId?: string;
  }) {
    return unifiedSessionsRouter.createCaller({
      user,
      browserSso,
      headersList: new Headers(),
    });
  }

  async function expectUnfilteredScope(caller: ReturnType<typeof browserCaller>, allowed: Scope[]) {
    const expectedIds = idsFor(...allowed);
    const expectedRepositories = allowed.map(scope => gitUrls[scope]);

    const listed = await caller.list({});
    expect(new Set(listed.cliSessions.map(session => session.session_id))).toEqual(
      new Set(expectedIds)
    );

    const searched = await caller.search({ search_string: needle });
    expect(new Set(searched.results.map(session => session.session_id))).toEqual(
      new Set(expectedIds)
    );
    expect(searched.total).toBe(expectedIds.length);
    for (const session of searched.results) {
      expect(session).not.toHaveProperty('total_count');
    }

    const pastEnd = await caller.search({ search_string: needle, offset: 100 });
    expect(pastEnd.results).toEqual([]);
    expect(pastEnd.total).toBe(expectedIds.length);

    const repositories = await caller.recentRepositories({ updatedSince });
    expect(new Set(repositories.repositories.map(repository => repository.gitUrl))).toEqual(
      new Set(expectedRepositories)
    );
  }

  it('excludes SSO-enforced organizations from a non-SSO browser session', async () => {
    await expectUnfilteredScope(browserCaller({}), ['personal', 'nonSso']);
  });

  it('excludes SSO-enforced organizations from a credential with no SSO provenance', async () => {
    const caller = unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });
    await expectUnfilteredScope(caller, ['personal', 'nonSso']);
  });

  it('admits matching direct and inherited organizations for an SSO browser session', async () => {
    await expectUnfilteredScope(browserCaller({ ssoOrganizationId: directSsoOrganization.id }), [
      'personal',
      'nonSso',
      'direct',
    ]);
    await expectUnfilteredScope(
      browserCaller({ workosOrganizationId: directSsoOrganization.external_org_id ?? undefined }),
      ['personal', 'nonSso', 'direct']
    );
    await expectUnfilteredScope(browserCaller({ ssoOrganizationId: parentSsoOrganization.id }), [
      'personal',
      'nonSso',
      'parent',
      'child',
    ]);
  });

  it('excludes SSO-enforced organizations when session SSO provenance does not match', async () => {
    await expectUnfilteredScope(browserCaller({ ssoOrganizationId: nonSsoOrganization.id }), [
      'personal',
      'nonSso',
    ]);
  });

  it('admits matching organizations for an interactive UTS bearer with SSO', async () => {
    const matching = unifiedSessionsRouter.createCaller({
      user,
      userBearerFamily: 'uts',
      credential: 'human_bearer',
      authViaToken: true,
      utsInteractiveSso: {
        amr: ['sso'],
        ssoOrganizationId: parentSsoOrganization.external_org_id ?? undefined,
      },
      headersList: new Headers(),
    });
    await expectUnfilteredScope(matching, ['personal', 'nonSso', 'parent', 'child']);

    const nonSsoAmr = unifiedSessionsRouter.createCaller({
      user,
      userBearerFamily: 'uts',
      credential: 'human_bearer',
      authViaToken: true,
      utsInteractiveSso: {
        amr: ['pwd'],
        ssoOrganizationId: parentSsoOrganization.external_org_id ?? undefined,
      },
      headersList: new Headers(),
    });
    await expectUnfilteredScope(nonSsoAmr, ['personal', 'nonSso']);
  });
});

describe('unifiedSessionsRouter query structure', () => {
  const user = { id: 'query-structure-user' } as User;
  const caller = () => unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });

  it('scans the session union once for empty and past-end searches', async () => {
    const execute = jest.spyOn(db, 'execute');
    try {
      execute.mockResolvedValueOnce({ rows: [{ session_id: null, total_count: '0' }] } as never);
      const empty = await caller().search({
        search_string: 'no-match',
        organizationId: null,
      });
      expect(empty).toEqual({ results: [], total: 0, limit: 10, offset: 0 });
      expect(execute).toHaveBeenCalledTimes(1);
      const emptyQuery = new PgDialect().sqlToQuery(
        execute.mock.calls[0]![0] as Parameters<PgDialect['sqlToQuery']>[0]
      ).sql;
      expect(emptyQuery).toContain('WITH unified AS MATERIALIZED');
      expect(emptyQuery.match(/UNION ALL/g) ?? []).toHaveLength(1);

      execute.mockResolvedValueOnce({ rows: [{ session_id: null, total_count: '7' }] } as never);
      const pastEnd = await caller().search({
        search_string: 'needle',
        offset: 20,
        organizationId: null,
      });
      expect(pastEnd).toEqual({ results: [], total: 7, limit: 10, offset: 20 });
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      execute.mockRestore();
    }
  });

  it('pushes bounded ordering and limits into each list union branch', async () => {
    const execute = jest.spyOn(db, 'execute');
    try {
      const cases = [
        {
          orderBy: 'created_at' as const,
          v1Pattern: /ORDER BY "cli_sessions"\."created_at" DESC\s+LIMIT \$/,
          v2Pattern: /ORDER BY "cli_sessions_v2"\."created_at" DESC\s+LIMIT \$/,
          outerPattern: /ORDER BY created_at DESC\s+LIMIT \$/,
        },
        {
          orderBy: 'updated_at' as const,
          v1Pattern: /ORDER BY "cli_sessions"\."updated_at" DESC\s+LIMIT \$/,
          v2Pattern: /ORDER BY "cli_sessions_v2"\."updated_at" DESC\s+LIMIT \$/,
          outerPattern: /ORDER BY updated_at DESC\s+LIMIT \$/,
        },
      ];

      for (const testCase of cases) {
        execute.mockResolvedValueOnce({ rows: [] } as never);
        await expect(
          caller().list({
            limit: 20,
            orderBy: testCase.orderBy,
            organizationId: null,
          })
        ).resolves.toEqual({ cliSessions: [], nextCursor: null });
        const queryText = new PgDialect().sqlToQuery(
          execute.mock.calls[0]![0] as Parameters<PgDialect['sqlToQuery']>[0]
        ).sql;
        expect(queryText.match(/ORDER BY /g) ?? []).toHaveLength(3);
        expect(queryText.match(/LIMIT \$/g) ?? []).toHaveLength(3);
        expect(queryText).toMatch(testCase.v1Pattern);
        expect(queryText).toMatch(testCase.v2Pattern);
        expect(queryText).toMatch(testCase.outerPattern);
        execute.mockClear();
      }
    } finally {
      execute.mockRestore();
    }
  });
});

describe('unifiedSessionsRouter filter parity', () => {
  let user: User;
  let needle: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    user = await insertTestUser();
    needle = `unifiedfilter${crypto.randomUUID().replaceAll('-', '')}`;
    const v1Normalized = crypto.randomUUID();
    const v1Legacy = crypto.randomUUID();
    const v2Normalized = `ses_unified_filter_${crypto.randomUUID()}`;
    const v2Legacy = `ses_unified_filter_${crypto.randomUUID()}`;
    const v2Known = `ses_unified_filter_${crypto.randomUUID()}`;
    ids.v1Normalized = v1Normalized;
    ids.v1Legacy = v1Legacy;
    ids.v2Normalized = v2Normalized;
    ids.v2Legacy = v2Legacy;
    ids.v2Known = v2Known;

    await db.insert(cliSessions).values([
      {
        session_id: v1Normalized,
        kilo_user_id: user.id,
        title: `${needle} v1 normalized`,
        created_on_platform: 'vscode',
        git_url: 'https://github.com/kilo/unifiedparity',
      },
      {
        session_id: v1Legacy,
        kilo_user_id: user.id,
        title: `${needle} v1 legacy`,
        created_on_platform: 'custom-platform',
        git_url: 'git@github.com:Kilo/UnifiedLegacy.git',
      },
    ]);
    await db.insert(cli_sessions_v2).values([
      {
        session_id: v2Normalized,
        kilo_user_id: user.id,
        title: `${needle} v2 normalized`,
        created_on_platform: 'vscode',
        git_url: 'https://github.com/kilo/unifiedparity',
      },
      {
        session_id: v2Legacy,
        kilo_user_id: user.id,
        title: `${needle} v2 legacy`,
        created_on_platform: 'custom-platform',
        git_url: 'git@github.com:Kilo/UnifiedLegacy.git',
      },
      {
        session_id: v2Known,
        kilo_user_id: user.id,
        title: `${needle} v2 cli`,
        created_on_platform: 'cli',
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, user.id));
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
  });

  it('normalizes git URL filters and preserves exact legacy matches on list and search', async () => {
    const caller = unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });

    const listed = await caller.list({
      gitUrl: 'git@github.com:Kilo/UnifiedParity.git',
      includeSubSessions: true,
    });
    expect(new Set(listed.cliSessions.map(session => session.session_id))).toEqual(
      new Set([ids.v1Normalized, ids.v2Normalized])
    );

    const searched = await caller.search({
      search_string: needle,
      gitUrl: 'ssh://git@github.com/Kilo/UnifiedParity.git',
      includeSubSessions: true,
    });
    expect(new Set(searched.results.map(session => session.session_id))).toEqual(
      new Set([ids.v1Normalized, ids.v2Normalized])
    );

    const legacyListed = await caller.list({
      gitUrl: 'git@github.com:Kilo/UnifiedLegacy.git',
      includeSubSessions: true,
    });
    expect(new Set(legacyListed.cliSessions.map(session => session.session_id))).toEqual(
      new Set([ids.v1Legacy, ids.v2Legacy])
    );
  });

  it('treats other combined with concrete platforms as their union', async () => {
    const caller = unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });

    const listed = await caller.list({
      createdOnPlatform: ['other', 'vscode'],
      includeSubSessions: true,
    });
    const expected = new Set([ids.v1Normalized, ids.v2Normalized, ids.v1Legacy, ids.v2Legacy]);
    expect(new Set(listed.cliSessions.map(session => session.session_id))).toEqual(expected);

    const searched = await caller.search({
      search_string: needle,
      createdOnPlatform: ['other', 'vscode'],
      includeSubSessions: true,
    });
    expect(new Set(searched.results.map(session => session.session_id))).toEqual(expected);
  });
});
