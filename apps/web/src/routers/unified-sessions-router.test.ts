import { afterEach, jest } from '@jest/globals';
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
import { and, eq, inArray, type SQL } from 'drizzle-orm';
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

describe('unifiedSessionsRouter cross-table list and search', () => {
  let user: User;
  let needle: string;
  const v1Newest = crypto.randomUUID();
  const v1Third = crypto.randomUUID();
  const v2Second = `ses_unified_order_${crypto.randomUUID()}`;
  const v2Oldest = `ses_unified_order_${crypto.randomUUID()}`;
  const v1Ids = [v1Newest, v1Third];
  const v2Ids = [v2Second, v2Oldest];

  const rows = {
    updated_at: [v1Newest, v2Second, v1Third, v2Oldest],
    created_at: [v2Second, v2Oldest, v1Third, v1Newest],
  } as const;

  beforeAll(async () => {
    user = await insertTestUser();
    needle = `unifiedorder${crypto.randomUUID().replaceAll('-', '')}`;

    await db.insert(cliSessions).values([
      {
        session_id: v1Newest,
        kilo_user_id: user.id,
        title: `${needle} v1 newest`,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-04T00:00:00.000Z',
      },
      {
        session_id: v1Third,
        kilo_user_id: user.id,
        title: `${needle} v1 third`,
        created_at: '2026-01-03T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    ]);
    await db.insert(cli_sessions_v2).values([
      {
        session_id: v2Second,
        kilo_user_id: user.id,
        title: `${needle} v2 second`,
        created_at: '2026-01-05T00:00:00.000Z',
        updated_at: '2026-01-03T00:00:00.000Z',
      },
      {
        session_id: v2Oldest,
        kilo_user_id: user.id,
        title: `${needle} v2 oldest`,
        created_at: '2026-01-04T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await db.delete(cliSessions).where(inArray(cliSessions.session_id, v1Ids));
    await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, v2Ids));
  });

  it.each(['updated_at', 'created_at'] as const)(
    'orders and paginates merged v1/v2 sessions by %s',
    async orderBy => {
      const caller = await createCallerForUser(user.id);
      const first = await caller.unifiedSessions.list({
        organizationId: null,
        limit: 2,
        orderBy,
      });
      expect(first.cliSessions.map(session => session.session_id)).toEqual(
        rows[orderBy].slice(0, 2)
      );
      expect(first.nextCursor).not.toBeNull();

      const second = await caller.unifiedSessions.list({
        organizationId: null,
        limit: 2,
        orderBy,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second.cliSessions.map(session => session.session_id)).toEqual(rows[orderBy].slice(2));
      expect(second.nextCursor).toBeNull();
    }
  );

  it.each(['updated_at', 'created_at'] as const)(
    'pushes a bounded ORDER BY and LIMIT into each UNION branch for %s',
    async orderBy => {
      const executeSpy = jest.spyOn(db, 'execute');
      const caller = await createCallerForUser(user.id);
      await caller.unifiedSessions.list({ organizationId: null, limit: 2, orderBy });

      expect(executeSpy).toHaveBeenCalledTimes(1);
      const text = new PgDialect()
        .sqlToQuery(executeSpy.mock.calls[0]?.[0] as SQL)
        .sql.replace(/\s+/g, ' ');
      const unionIndex = text.indexOf('UNION ALL');
      const unifiedIndex = text.indexOf(') unified');
      expect(unionIndex).toBeGreaterThan(-1);
      expect(unifiedIndex).toBeGreaterThan(unionIndex);
      const firstBranch = text.slice(0, unionIndex);
      const secondBranch = text.slice(unionIndex, unifiedIndex);
      const outerQuery = text.slice(unifiedIndex);

      expect(firstBranch).toMatch(new RegExp(`ORDER BY\\s+${orderBy} DESC LIMIT \\$\\d+`));
      expect(secondBranch).toMatch(new RegExp(`ORDER BY\\s+${orderBy} DESC LIMIT \\$\\d+`));
      expect(outerQuery).toMatch(
        new RegExp(`\\) unified ORDER BY\\s+${orderBy} DESC LIMIT \\$\\d+`)
      );
    }
  );

  it('executes search in one statement and returns exact totals for offsets past the end', async () => {
    const executeSpy = jest.spyOn(db, 'execute');
    const caller = await createCallerForUser(user.id);

    const page = await caller.unifiedSessions.search({
      organizationId: null,
      search_string: needle,
      limit: 2,
      offset: 1,
    });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(page.results.map(session => session.session_id)).toEqual(rows.updated_at.slice(1, 3));
    expect(page.results.every(session => !('count' in session))).toBe(true);
    expect(page.total).toBe(4);
    expect(page.limit).toBe(2);
    expect(page.offset).toBe(1);

    const pastEnd = await caller.unifiedSessions.search({
      organizationId: null,
      search_string: needle,
      limit: 2,
      offset: 10,
    });
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(pastEnd.results).toEqual([]);
    expect(pastEnd.total).toBe(4);
    expect(pastEnd.limit).toBe(2);
    expect(pastEnd.offset).toBe(10);
  });

  it('returns zero total and empty results when search matches nothing', async () => {
    const caller = await createCallerForUser(user.id);
    const result = await caller.unifiedSessions.search({
      organizationId: null,
      search_string: `missing-${crypto.randomUUID()}`,
    });
    expect(result).toEqual({ results: [], total: 0, limit: 10, offset: 0 });
  });
});
