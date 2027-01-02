import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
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
import { and, eq, inArray, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { unifiedSessionsRouter } from './unified-sessions-router';

const testRouter = createTRPCRouter({ unifiedSessions: unifiedSessionsRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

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

  it('restricts an unbound interactive UTS bearer with SSO to personal rows', async () => {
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
    await expectUnfilteredScope(matching, ['personal']);
    await expect(matching.list({ organizationId: parentSsoOrganization.id })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );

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
    await expectUnfilteredScope(nonSsoAmr, ['personal']);
  });

  it('restricts personal UTS grants to personal rows and refuses organization scopes', async () => {
    const caller = unifiedSessionsRouter.createCaller({
      user,
      userBearerFamily: 'uts',
      headersList: new Headers(),
    });
    await expectUnfilteredScope(caller, ['personal']);
    await expect(caller.list({ organizationId: nonSsoOrganization.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      caller.recentRepositories({ updatedSince, organizationId: nonSsoOrganization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('enforces the live SSO policy for a mobile personal UTS grant naming an organization', async () => {
    const caller = unifiedSessionsRouter.createCaller({
      user,
      userBearerFamily: 'uts',
      userBearerClientId: 'kilo-mobile',
      headersList: new Headers(),
    });
    await expect(caller.list({ organizationId: directSsoOrganization.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const listed = await caller.list({ organizationId: nonSsoOrganization.id });
    expect(new Set(listed.cliSessions.map(session => session.session_id))).toEqual(
      new Set(idsFor('nonSso'))
    );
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

describe('unifiedSessionsRouter query work counts', () => {
  const dialect = new PgDialect();
  const user = defineTestUser({ id: 'unified-query-work-user' });
  const createCaller = () =>
    unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });

  type SearchRow = {
    session_id: string | null;
    title: string | null;
    git_url: string | null;
    cloud_agent_session_id: string | null;
    created_on_platform: string | null;
    organization_id: string | null;
    created_at: string | null;
    updated_at: string | null;
    version: number | null;
    last_mode: string | null;
    last_model: string | null;
    git_branch: string | null;
    parent_session_id: string | null;
    status: string | null;
    status_updated_at: string | null;
    source: 'v1' | 'v2' | null;
    total_count: string;
  };

  function sessionRow(overrides: Partial<SearchRow>): SearchRow {
    return {
      session_id: 'ses-default',
      title: 'Session',
      git_url: null,
      cloud_agent_session_id: null,
      created_on_platform: 'cli',
      organization_id: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
      version: 0,
      last_mode: null,
      last_model: null,
      git_branch: null,
      parent_session_id: null,
      status: null,
      status_updated_at: null,
      source: 'v2',
      total_count: '3',
      ...overrides,
    };
  }

  function emptyPageRow(totalCount: string): SearchRow {
    return {
      session_id: null,
      title: null,
      git_url: null,
      cloud_agent_session_id: null,
      created_on_platform: null,
      organization_id: null,
      created_at: null,
      updated_at: null,
      version: null,
      last_mode: null,
      last_model: null,
      git_branch: null,
      parent_session_id: null,
      status: null,
      status_updated_at: null,
      source: null,
      total_count: totalCount,
    };
  }

  it('executes one materialized CTE for non-empty, zero-match, and past-end searches', async () => {
    const cases: {
      name: string;
      offset: number;
      mockedRows: SearchRow[];
      expectedSessionIds: string[];
      expectedTotal: number;
      expectedLimit: number;
    }[] = [
      {
        name: 'non-empty results',
        offset: 0,
        mockedRows: [
          sessionRow({ session_id: 'ses-b', source: 'v2', total_count: '5' }),
          sessionRow({ session_id: 'ses-a', source: 'v1', total_count: '5' }),
        ],
        expectedSessionIds: ['ses-b', 'ses-a'],
        expectedTotal: 5,
        expectedLimit: 2,
      },
      {
        name: 'zero-match search',
        offset: 0,
        mockedRows: [emptyPageRow('0')],
        expectedSessionIds: [],
        expectedTotal: 0,
        expectedLimit: 2,
      },
      {
        name: 'past-end offset',
        offset: 100,
        mockedRows: [emptyPageRow('5')],
        expectedSessionIds: [],
        expectedTotal: 5,
        expectedLimit: 2,
      },
    ];

    for (const testCase of cases) {
      const statements: SQL[] = [];
      const executeSpy = jest.spyOn(db, 'execute').mockImplementation((async (statement: SQL) => {
        statements.push(statement);
        return { rows: testCase.mockedRows };
      }) as never);

      try {
        const result = await createCaller().search({
          search_string: 'needle',
          limit: testCase.expectedLimit,
          offset: testCase.offset,
          organizationId: null,
        });

        expect(statements).toHaveLength(1);
        const rendered = dialect.sqlToQuery(statements[0]!);
        expect(rendered.sql).toContain('WITH matched AS MATERIALIZED');
        expect(rendered.sql).toContain('COUNT(*) AS total_count');
        expect(rendered.sql).toContain('LEFT JOIN page ON true');
        expect(rendered.sql).toContain('ORDER BY page.updated_at DESC');
        expect(rendered.sql).not.toMatch(/SELECT COUNT\(\*\) AS count/);
        expect(rendered.sql).not.toContain('COUNT(*) OVER()');

        expect(result).toEqual({
          results: testCase.expectedSessionIds.map(id => {
            const row = testCase.mockedRows.find(candidate => candidate.session_id === id);
            if (!row) throw new Error(`missing mocked row ${id}`);
            const { total_count: _totalCount, ...session } = row;
            return session;
          }),
          total: testCase.expectedTotal,
          limit: testCase.expectedLimit,
          offset: testCase.offset,
        });
        for (const session of result.results) {
          expect(session).not.toHaveProperty('total_count');
        }
      } finally {
        executeSpy.mockRestore();
      }
    }
  });

  it('returns empty results and zero total when the search query returns no rows', async () => {
    const executeSpy = jest.spyOn(db, 'execute').mockImplementation((async () => ({
      rows: [],
    })) as never);

    try {
      const result = await createCaller().search({
        search_string: 'needle',
        limit: 10,
        offset: 0,
        organizationId: null,
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ results: [], total: 0, limit: 10, offset: 0 });
    } finally {
      executeSpy.mockRestore();
    }
  });

  const listSession = (overrides: {
    session_id: string;
    created_at: string;
    updated_at: string;
  }) => ({
    session_id: overrides.session_id,
    title: overrides.session_id,
    git_url: null,
    cloud_agent_session_id: null,
    created_on_platform: 'cli',
    organization_id: null,
    created_at: overrides.created_at,
    updated_at: overrides.updated_at,
    version: 0,
    last_mode: null,
    last_model: null,
    git_branch: null,
    parent_session_id: null,
    status: null,
    status_updated_at: null,
    source: 'v2' as const,
  });

  it.each([
    {
      orderBy: 'created_at' as const,
      cursor: '2026-01-04T00:00:00.000Z',
      rows: [
        listSession({
          session_id: 'ses-c1',
          created_at: '2026-01-03T00:00:00.000Z',
          updated_at: '2026-02-09T00:00:00.000Z',
        }),
        listSession({
          session_id: 'ses-c2',
          created_at: '2026-01-02T00:00:00.000Z',
          updated_at: '2026-02-08T00:00:00.000Z',
        }),
        listSession({
          session_id: 'ses-c3',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-02-07T00:00:00.000Z',
        }),
      ],
      expectedIds: ['ses-c1', 'ses-c2'],
      expectedNextCursor: '2026-01-02T00:00:00.000Z',
    },
    {
      orderBy: 'updated_at' as const,
      cursor: '2026-02-10T00:00:00.000Z',
      rows: [
        listSession({
          session_id: 'ses-u1',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-02-05T00:00:00.000Z',
        }),
        listSession({
          session_id: 'ses-u2',
          created_at: '2026-01-02T00:00:00.000Z',
          updated_at: '2026-02-04T00:00:00.000Z',
        }),
        listSession({
          session_id: 'ses-u3',
          created_at: '2026-01-03T00:00:00.000Z',
          updated_at: '2026-02-03T00:00:00.000Z',
        }),
      ],
      expectedIds: ['ses-u1', 'ses-u2'],
      expectedNextCursor: '2026-02-04T00:00:00.000Z',
    },
  ])(
    'returns merged descending order, cursor, and per-branch bounded SQL for $orderBy',
    async ({ orderBy, cursor, rows, expectedIds, expectedNextCursor }) => {
      const statements: SQL[] = [];
      const executeSpy = jest.spyOn(db, 'execute').mockImplementation((async (statement: SQL) => {
        statements.push(statement);
        return { rows };
      }) as never);

      try {
        const result = await createCaller().list({
          limit: 2,
          orderBy,
          cursor,
          organizationId: null,
        });

        expect(statements).toHaveLength(1);
        const rendered = dialect.sqlToQuery(statements[0]!);
        const normalized = rendered.sql.replace(/\s+/g, ' ');
        expect(normalized).toContain(`ORDER BY "cli_sessions"."${orderBy}" DESC LIMIT $`);
        expect(normalized).toContain(`ORDER BY "cli_sessions_v2"."${orderBy}" DESC LIMIT $`);
        expect(normalized).toContain(`ORDER BY ${orderBy} DESC LIMIT $`);
        expect(normalized).toContain(`"cli_sessions"."${orderBy}" < $`);
        expect(normalized).toContain(`"cli_sessions_v2"."${orderBy}" < $`);
        expect(rendered.params).toContain(cursor);

        expect(result.cliSessions.map(session => session.session_id)).toEqual(expectedIds);
        expect(result.nextCursor).toBe(expectedNextCursor);
      } finally {
        executeSpy.mockRestore();
      }
    }
  );
});
