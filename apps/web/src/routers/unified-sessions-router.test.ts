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

describe('unifiedSessionsRouter bounded query work', () => {
  let user: User;
  const ids: Record<'v1New' | 'v1Old' | 'v2Mid' | 'v2Oldest', string> = {
    v1New: '',
    v1Old: '',
    v2Mid: '',
    v2Oldest: '',
  };
  const needle = `unifiedbounded${crypto.randomUUID().replaceAll('-', '')}`;
  const missingNeedle = `unifiedmissing${crypto.randomUUID().replaceAll('-', '')}`;

  beforeAll(async () => {
    user = await insertTestUser();
    ids.v1New = crypto.randomUUID();
    ids.v1Old = crypto.randomUUID();
    ids.v2Mid = `ses_unified_bounded_${crypto.randomUUID()}`;
    ids.v2Oldest = `ses_unified_bounded_${crypto.randomUUID()}`;

    await db.insert(cliSessions).values([
      {
        session_id: ids.v1New,
        kilo_user_id: user.id,
        title: `${needle} v1 new`,
        created_on_platform: 'vscode',
        created_at: '2026-01-04T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
      {
        session_id: ids.v1Old,
        kilo_user_id: user.id,
        title: `${needle} v1 old`,
        created_on_platform: 'vscode',
        created_at: '2026-01-02T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await db.insert(cli_sessions_v2).values([
      {
        session_id: ids.v2Mid,
        kilo_user_id: user.id,
        title: `${needle} v2 mid`,
        created_on_platform: 'vscode',
        created_at: '2026-01-03T00:00:00.000Z',
        updated_at: '2026-01-04T00:00:00.000Z',
      },
      {
        session_id: ids.v2Oldest,
        kilo_user_id: user.id,
        title: `${needle} v2 oldest`,
        created_on_platform: 'vscode',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-03T00:00:00.000Z',
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(cliSessions).where(eq(cliSessions.kilo_user_id, user.id));
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
  });

  async function captureQueries<T>(run: () => Promise<T>) {
    const realExecute = db.execute.bind(db);
    const statements: string[] = [];
    const executeSpy = jest.spyOn(db, 'execute').mockImplementation((async (
      query: Parameters<typeof db.execute>[0]
    ) => {
      statements.push(new PgDialect().sqlToQuery(query as SQL).sql);
      return realExecute(query);
    }) as typeof db.execute);
    try {
      return { result: await run(), statements };
    } finally {
      executeSpy.mockRestore();
    }
  }

  it('returns matching, zero-match, and past-end search pages in one query', async () => {
    const caller = unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });

    const matching = await captureQueries(() =>
      caller.search({ search_string: needle, limit: 2, offset: 1 })
    );
    expect(matching.statements).toHaveLength(1);
    expect(matching.result.results.map(session => session.session_id)).toEqual([
      ids.v2Oldest,
      ids.v1New,
    ]);
    expect(matching.result.total).toBe(4);
    expect(matching.result.limit).toBe(2);
    expect(matching.result.offset).toBe(1);
    for (const session of matching.result.results) {
      expect(session).not.toHaveProperty('total_count');
    }

    const zeroMatch = await captureQueries(() => caller.search({ search_string: missingNeedle }));
    expect(zeroMatch.statements).toHaveLength(1);
    expect(zeroMatch.result.results).toEqual([]);
    expect(zeroMatch.result.total).toBe(0);

    const pastEnd = await captureQueries(() =>
      caller.search({ search_string: needle, limit: 2, offset: 4 })
    );
    expect(pastEnd.statements).toHaveLength(1);
    expect(pastEnd.result.results).toEqual([]);
    expect(pastEnd.result.total).toBe(4);
    expect(pastEnd.result.limit).toBe(2);
    expect(pastEnd.result.offset).toBe(4);

    for (const { statements } of [matching, zeroMatch, pastEnd]) {
      const text = statements[0] ?? '';
      expect(text).toMatch(/WITH unified AS MATERIALIZED/i);
      expect(text.match(/FROM "cli_sessions"/g)).toHaveLength(1);
      expect(text.match(/FROM "cli_sessions_v2"/g)).toHaveLength(1);
    }
  });

  it('pushes bounded per-branch ordering into list and preserves cursors', async () => {
    const caller = unifiedSessionsRouter.createCaller({ user, headersList: new Headers() });

    const createdFirst = await captureQueries(() =>
      caller.list({ limit: 2, orderBy: 'created_at', includeSubSessions: true })
    );
    expect(createdFirst.statements).toHaveLength(1);
    const createdText = createdFirst.statements[0] ?? '';
    expect(createdText.match(/ORDER BY "cli_sessions"\."created_at" DESC/g)).toHaveLength(1);
    expect(createdText.match(/ORDER BY "cli_sessions_v2"\."created_at" DESC/g)).toHaveLength(1);
    expect(createdText.match(/\bORDER BY\b/g)).toHaveLength(3);
    expect(createdText.match(/\bLIMIT\b/g)).toHaveLength(3);
    expect(createdFirst.result.cliSessions.map(session => session.session_id)).toEqual([
      ids.v1New,
      ids.v2Mid,
    ]);
    expect(createdFirst.result.nextCursor).toBe('2026-01-03T00:00:00.000Z');

    const createdNext = await captureQueries(() =>
      caller.list({
        limit: 2,
        orderBy: 'created_at',
        cursor: createdFirst.result.nextCursor ?? undefined,
        includeSubSessions: true,
      })
    );
    expect(createdNext.result.cliSessions.map(session => session.session_id)).toEqual([
      ids.v1Old,
      ids.v2Oldest,
    ]);
    expect(createdNext.result.nextCursor).toBeNull();

    const updatedFirst = await captureQueries(() =>
      caller.list({ limit: 2, orderBy: 'updated_at', includeSubSessions: true })
    );
    expect(updatedFirst.statements).toHaveLength(1);
    const updatedText = updatedFirst.statements[0] ?? '';
    expect(updatedText.match(/ORDER BY "cli_sessions"\."updated_at" DESC/g)).toHaveLength(1);
    expect(updatedText.match(/ORDER BY "cli_sessions_v2"\."updated_at" DESC/g)).toHaveLength(1);
    expect(updatedText.match(/\bORDER BY\b/g)).toHaveLength(3);
    expect(updatedText.match(/\bLIMIT\b/g)).toHaveLength(3);
    expect(updatedFirst.result.cliSessions.map(session => session.session_id)).toEqual([
      ids.v2Mid,
      ids.v2Oldest,
    ]);
    expect(updatedFirst.result.nextCursor).toBe('2026-01-03T00:00:00.000Z');

    const updatedNext = await captureQueries(() =>
      caller.list({
        limit: 2,
        orderBy: 'updated_at',
        cursor: updatedFirst.result.nextCursor ?? undefined,
        includeSubSessions: true,
      })
    );
    expect(updatedNext.result.cliSessions.map(session => session.session_id)).toEqual([
      ids.v1New,
      ids.v1Old,
    ]);
    expect(updatedNext.result.nextCursor).toBeNull();
  });
});
