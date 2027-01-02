import { describe, expect, it } from 'vitest';
import { apiRequestLogBlobKey } from '@kilocode/db/schema-types';
import {
  createSourceAdapters,
  sourceQueryDefinitions,
  sourceQueries,
  sourceQueryScopes,
  findPresentWarehouseTables,
  warehouseRequirements,
  SCOPE_PREDICATES,
  CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE,
  CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE,
  CONTRIBUTOR_CHAMPION_EVENT_SCOPE,
  IMPACT_ADVOCATE_REWARD_REDEMPTION_SCOPE,
  IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_SCOPE,
  BOT_REQUEST_USER_SCOPE,
  BOT_REQUEST_CLOUD_AGENT_SESSION_SCOPE,
  IDENTITY_FIELDS,
  LEGACY_SOURCE_FIELDS,
  SOURCE_MANIFEST,
  USER_ONLY_SOURCES,
  WAREHOUSE_SOURCE_COLUMNS,
  warehouseQueries,
  type ReplicaQuery,
  type SourceAdapter,
  type SourceQueryDefinition,
} from './source-adapters';
import { TerminalExportError } from './errors';
import { safeError } from './logging';

type Call = { text: string; values: unknown[] };

function harness(rows: Record<string, unknown>[] = [], profileRows?: Record<string, unknown>[]) {
  const warehouseCalls: Call[] = [];
  const warehouseQuery: ReplicaQuery = async (text, values) => {
    warehouseCalls.push({ text, values });
    // The identity source reads the warehouse for the profile fields only; every other
    // source reads it for its own rows, which is what `rows` stands in for.
    return profileRows ?? rows;
  };
  // One query function, because the warehouse is the only database a source reads. That
  // the primary cannot be reached is now a property of this type rather than an assertion.
  return { warehouseCalls, adapters: createSourceAdapters({ warehouseQuery }) };
}

function requireAdapter(adapters: SourceAdapter[], name: string): SourceAdapter {
  const adapter = adapters.find(candidate => candidate.name === name);
  if (!adapter) throw new Error(`Missing test adapter: ${name}`);
  return adapter;
}

type Gate<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function createGate<T>(): Gate<T> {
  let resolve: Gate<T>['resolve'] = () => {};
  let reject: Gate<T>['reject'] = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushAsync = () => new Promise<void>(resolve => setImmediate(resolve));

/** A full `kilocode_users` row, as the primary returns it. */
const PRIMARY_USER_ROW = {
  id: 'user-1',
  google_user_email: 'live@example.com',
  google_user_name: 'Live Name',
  google_user_image_url: '',
  created_at: '2026-02-16T19:11:40.809Z',
  updated_at: '2026-08-07T02:25:54.919Z',
  hosted_domain: null,
  microdollars_used: 1,
  total_microdollars_acquired: 2,
  next_credit_expiration_at: null,
  auto_top_up_enabled: false,
  default_model: null,
  completed_welcome_form: true,
  linkedin_url: null,
  github_url: null,
  discord_server_membership_verified_at: null,
  openrouter_upstream_safety_identifier: null,
  openrouter_downstream_safety_identifier: null,
  vercel_downstream_safety_identifier: null,
  customer_source: null,
  signup_ip: null,
  normalized_email: null,
  email_domain: null,
};

/**
 * A warehouse `users` row. The warehouse-only columns default to null, which is what the
 * real table holds for most people, and the mapper is strict about their presence: the
 * probe guarantees the SELECT can name them, so an absent key is a fixture error rather
 * than a state production can reach.
 */
function warehouseUserRow(overrides: Record<string, unknown> = {}) {
  return {
    // Null-filled first so the named values below win: the declared list now includes
    // `email` and `name`, which it did not when it was warehouse-only columns.
    ...Object.fromEntries(IDENTITY_FIELDS.map(field => [field, null])),
    user_id: 'user-1',
    email: 'warehouse@example.com',
    name: 'Warehouse Name',
    ...overrides,
  };
}

const READ_PAGE_INPUT = {
  subject: { type: 'user', kiloUserId: 'owner-user' },
  cursor: null,
  limit: 100,
} as const satisfies Parameters<NonNullable<SourceAdapter['readPage']>>[0];

const ORG_READ_PAGE_INPUT = {
  subject: { type: 'organization', organizationId: 'org-1' },
  cursor: null,
  limit: 100,
} as const satisfies Parameters<NonNullable<SourceAdapter['readPage']>>[0];

describe('warehouse scoping guard', () => {
  // A declared scope is only worth checking against if the predicate itself scopes to
  // a subject. Without this, a source could be added with any predicate its author cared
  // to name and satisfy the assertion below by agreeing with itself.
  it.each(Object.entries(sourceQueryScopes))('%s declares a known scope', (_name, scope) => {
    expect(SCOPE_PREDICATES).toContain(scope);
  });

  // Membership in the closed set is not enough on its own: the four predicates are not
  // interchangeable, and each is valid for exactly one table shape. A profile predicate
  // used on an owned child table would match the row's own key rather than its owner,
  // and the two profile predicates are not swappable either — the primary calls this
  // column `id` and the warehouse calls it `user_id`, which is the mismatch that shipped
  // broken. Pinned on the query text rather than the export's name.
  const TABLE_FOR_PREDICATE = {
    'id = $1': /FROM kilocode_users\b/,
    'user_id = $1': /FROM users\b/,
    [CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE]: /FROM contributor_champion_memberships\b/,
    [CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE]: /FROM contributor_champion_contributors\b/,
    [CONTRIBUTOR_CHAMPION_EVENT_SCOPE]: /FROM contributor_champion_events\b/,
    [IMPACT_ADVOCATE_REWARD_REDEMPTION_SCOPE]: /FROM impact_advocate_reward_redemptions\b/,
    [IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_SCOPE]: /FROM impact_advocate_registration_attempts\b/,
    [BOT_REQUEST_USER_SCOPE]: /FROM bot_requests\b/,
    [BOT_REQUEST_CLOUD_AGENT_SESSION_SCOPE]: /FROM bot_request_cloud_agent_sessions\b/,
  } as const;

  it.each(Object.entries(sourceQueries))('%s pairs its predicate with its table', (name, query) => {
    const predicate = sourceQueryScopes[name as keyof typeof sourceQueries];
    const expectedTable = TABLE_FOR_PREDICATE[predicate as keyof typeof TABLE_FOR_PREDICATE];
    if (expectedTable) {
      expect(query).toMatch(expectedTable);
    } else {
      expect(['kilo_user_id = $1', 'organization_id = $1']).toContain(predicate);
    }
  });

  // The two subject variants of a source are the same query but for the owner column,
  // so a copy-paste that left an org query scoped on `kilo_user_id` would still pass
  // every assertion above: it is a known predicate, on the right table, in the WHERE
  // clause. It would also hand an organization's admin the requester's own rows. The
  // name of the query is the only thing that says which subject it is for, so that is
  // what this pins it to.
  it.each(Object.entries(sourceQueryScopes))(
    '%s scopes on the owner column its name claims',
    (name, scope) => {
      if (name.endsWith('OrgQuery')) expect(scope).toBe('organization_id = $1');
      if (name.endsWith('UserQuery')) {
        if (name === 'contributorChampionContributorUserQuery') {
          expect(scope).toBe(CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE);
        } else if (name === 'contributorChampionEventUserQuery') {
          expect(scope).toBe(CONTRIBUTOR_CHAMPION_EVENT_SCOPE);
        } else if (name === 'contributorChampionMembershipUserQuery') {
          expect(scope).toBe(CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE);
        } else if (name === 'impactAdvocateRewardRedemptionUserQuery') {
          expect(scope).toBe(IMPACT_ADVOCATE_REWARD_REDEMPTION_SCOPE);
        } else if (name === 'impactAdvocateRegistrationAttemptUserQuery') {
          expect(scope).toBe(IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_SCOPE);
        } else if (name === 'botRequestUserQuery') {
          expect(scope).toBe(BOT_REQUEST_USER_SCOPE);
        } else if (name === 'botRequestCloudAgentSessionUserQuery') {
          expect(scope).toBe(BOT_REQUEST_CLOUD_AGENT_SESSION_SCOPE);
        } else {
          expect(scope).toBe('kilo_user_id = $1');
        }
      }
    }
  );

  // Anchored on WHERE because `id = $1` is a substring of every `<table>_id = $1`:
  // an unanchored match would accept `organization_id = $1` as if it scoped to a user.
  it.each(Object.entries(sourceQueries))('%s is scoped to a single subject', (name, query) => {
    const predicate = sourceQueryScopes[name as keyof typeof sourceQueries];
    expect(predicate).toBeDefined();
    expect(query).toContain(`WHERE ${predicate}`);
  });

  // Every source query and its scope predicate are declared together once in
  // `sourceQueryDefinitions`, from which `sourceQueries`, `sourceQueryScopes`, and
  // `warehouseQueries` are derived.
  it('derives query and scope maps from paired sourceQueryDefinitions', () => {
    const entries = Object.entries(sourceQueryDefinitions);
    expect(entries.length).toBeGreaterThan(0);
    expect(sourceQueries).toEqual(
      Object.fromEntries(entries.map(([name, definition]) => [name, definition.query]))
    );
    expect(sourceQueryScopes).toEqual(
      Object.fromEntries(entries.map(([name, definition]) => [name, definition.scope]))
    );
    expect(warehouseQueries).toEqual(
      Object.fromEntries(
        entries
          .filter(([name]) => name !== 'warehouseProfileQuery')
          .map(([name, definition]) => [name, definition.query])
      )
    );
    expect(warehouseQueries).not.toHaveProperty('warehouseProfileQuery');
  });

  // The per-source manifest is the single place a source declares its table and query
  // pairs. Adapter identity, the query registries and applicability are all read from
  // it, so the two sides must agree exactly rather than merely happen to match today.
  it('derives adapter identity and query registries from the source manifest', () => {
    const { adapters } = harness();
    expect(Object.keys(SOURCE_MANIFEST)).toEqual(adapters.map(adapter => adapter.name));

    const queryPairs: (readonly [string, SourceQueryDefinition])[] = [];
    for (const entry of Object.values(SOURCE_MANIFEST)) {
      for (const pair of entry.queries) queryPairs.push(pair);
    }
    const manifestQueriesByName = Object.fromEntries(queryPairs);
    expect(new Set(Object.keys(manifestQueriesByName))).toEqual(
      new Set(Object.keys(sourceQueryDefinitions))
    );
    for (const [name, definition] of Object.entries(manifestQueriesByName)) {
      expect(sourceQueryDefinitions[name as keyof typeof sourceQueryDefinitions]).toBe(definition);
    }

    for (const adapter of adapters) {
      const entry = SOURCE_MANIFEST[adapter.name as keyof typeof SOURCE_MANIFEST];
      expect(entry.warehouseTable).toBe(adapter.warehouseTable);
      const hasOrganizationQuery = entry.queries.some(([name]) => name.endsWith('OrgQuery'));
      expect(USER_ONLY_SOURCES.has(adapter.name)).toBe(!hasOrganizationQuery);
    }
  });

  // Each legacy reader map is the one definition of that source's exported fields. Pin
  // the names and order so a field dropped from a map cannot silently disappear from
  // the SELECT list, row parsing and emitted records together.
  const LEGACY_FIELD_NAMES = {
    cli_sessions: ['session_id', 'title', 'git_url', 'git_branch'],
    cloud_agent_code_reviews: [
      'payload_id',
      'repo_full_name',
      'pr_url',
      'pr_title',
      'base_ref',
      'previous_summary_body',
    ],
    code_indexing_manifest: ['project_id', 'git_branch', 'file_path'],
    code_indexing_search: ['project_id', 'query', 'metadata'],
    deployment_events: ['build_id', 'deployment_id', 'payload'],
    source_embeddings: ['project_id', 'file_path', 'git_branch'],
    platform_integrations: ['platform', 'platform_account_login', 'repositories'],
    microdollar_usage_journal: ['payload_id', 'project_id'],
    enrichment_data: ['github_enrichment_data', 'clay_enrichment_data'],
    user_auth_provider: ['email', 'display_name', 'avatar_url', 'hosted_domain'],
  } as const;
  it('derives each legacy adapter SELECT list from its single reader map', () => {
    expect(Object.keys(LEGACY_SOURCE_FIELDS).sort()).toEqual(
      Object.keys(LEGACY_FIELD_NAMES).sort()
    );
    for (const [name, expectedFields] of Object.entries(LEGACY_FIELD_NAMES)) {
      const fields = LEGACY_SOURCE_FIELDS[name as keyof typeof LEGACY_SOURCE_FIELDS];
      expect(Object.keys(fields)).toEqual([...expectedFields]);
      const table = SOURCE_MANIFEST[name as keyof typeof SOURCE_MANIFEST].warehouseTable;
      const definitions = Object.values(sourceQueryDefinitions).filter(
        definition => definition.table === table
      );
      expect(definitions.length).toBeGreaterThan(0);
      for (const definition of definitions) {
        for (const field of expectedFields) {
          expect(definition.query).toMatch(new RegExp(`\\b${field}\\b`));
        }
      }
    }
  });

  // Applicability is derived from the manifest's query pairs rather than maintained by
  // hand, so a source with an organization reading can never be dropped from organization
  // exports, and a user-only source can never be wired into them.
  it('keeps USER_ONLY_SOURCES aligned with the registered query scopes', () => {
    const { adapters } = harness();
    for (const adapter of adapters) {
      const definitions = Object.values(sourceQueryDefinitions).filter(
        definition => definition.table === adapter.warehouseTable
      );
      const hasOrganizationQuery = definitions.some(
        definition => definition.scope === 'organization_id = $1'
      );
      expect(USER_ONLY_SOURCES.has(adapter.name)).toBe(!hasOrganizationQuery);
    }
  });

  // Both subjects are covered for every warehouse source. A source reachable by only one
  // of them would silently return nothing to the other rather than failing.
  //
  // Four declared exceptions, and they have to be declared rather than inferred: an
  // unpaired query is normally the bug this test exists to catch. None of these four has
  // an organization reading to pair with, and `USER_ONLY_SOURCES` keeps organization
  // exports from asking. Naming them here means a source that loses its org variant by
  // accident still fails.
  const USER_ONLY_QUERY_NAMES = [
    'enrichmentUserQuery',
    'audienceUserQuery',
    'userAuthProviderUserQuery',
    'orbCustomerUserQuery',
    'impactAdvocateParticipantUserQuery',
    'impactAdvocateRewardRedemptionUserQuery',
    'impactAdvocateRegistrationAttemptUserQuery',
    'userFeedbackUserQuery',
    'appReportedMessageUserQuery',
    'contributorChampionContributorUserQuery',
    'contributorChampionEventUserQuery',
    'contributorChampionMembershipUserQuery',
    'todoListUserQuery',
    'todoItemUserQuery',
    'todoItemSessionUserQuery',
    'botRequestUserQuery',
    'botRequestCloudAgentSessionUserQuery',
    'agentBriefingSnapshotUserQuery',
    'agentBriefingPreferencesUserQuery',
    'agentBriefingContextPreferencesUserQuery',
  ];
  it('pairs every warehouse source with both subject variants', () => {
    const names = Object.keys(warehouseQueries).filter(
      name => !USER_ONLY_QUERY_NAMES.includes(name)
    );
    const orgNames = names.filter(name => name.endsWith('OrgQuery'));
    const userNames = names.filter(name => name.endsWith('UserQuery'));
    expect(orgNames.length).toBe(userNames.length);
    expect(orgNames.map(name => name.replace(/OrgQuery$/, '')).sort()).toEqual(
      userNames.map(name => name.replace(/UserQuery$/, '')).sort()
    );
  });

  // An organization export must never widen to a member's personal rows, which are
  // exactly the rows with no organization. A predicate that tolerated NULL would do so.
  it.each(Object.entries(sourceQueries).filter(([name]) => name.endsWith('OrgQuery')))(
    '%s never admits rows without an organization',
    (_name, query) => {
      expect(query).not.toMatch(/organization_id\s+IS\s+NULL/i);
      expect(query).not.toMatch(/COALESCE\s*\(\s*organization_id/i);
    }
  );

  it.each(Object.entries(warehouseQueries))('%s orders and limits its page', (_name, query) => {
    expect(query).toContain('ORDER BY');
    expect(query).toContain('LIMIT');
  });

  it.each(Object.entries(sourceQueryDefinitions))(
    '%s declares the table its query reads',
    (_name, definition) => {
      expect(definition.query).toMatch(new RegExp(`FROM ${definition.table}\\b`));
      expect(definition.columns.length).toBeGreaterThan(0);
    }
  );

  // A cursor column selected through a cast under its own name shadows the column it
  // came from: a bare name in ORDER BY resolves to the output column first, so the page
  // is ordered by the cast while the cursor in the WHERE clause — which cannot see output
  // aliases — still compares the underlying column. The page's last row is then not its
  // cursor maximum and the next page skips rows, and no index can serve the ordering, so
  // every page sorts the whole owner's rowset instead of reading one page from the index.
  //
  // Neither failure raises anything: the export is short some rows and slow. Nothing else
  // in this file can catch it, because the query text is valid and the scope is correct,
  // so it is pinned here as a rule about the whole set rather than about the two queries
  // that had it. Qualifying the name, or ordering on an expression, resolves to the input
  // column and satisfies this.
  it.each(Object.entries(sourceQueries))(
    '%s never orders on a name a cast has shadowed',
    (_name, query) => {
      const shadowed = [...query.matchAll(/(\w+)::\w+\s+AS\s+\1\b/gi)].map(match => match[1]);
      const orderBy = /ORDER BY([\s\S]*?)(?:\nLIMIT|$)/i.exec(query)?.[1] ?? '';
      for (const column of shadowed) {
        // Not preceded by a dot: `cli_sessions.most_significant_position` is an input
        // reference, the bare name is the shadowing output column.
        expect(orderBy).not.toMatch(new RegExp(`(^|[\\s,(])${column}\\b`));
      }
    }
  );

  // The probe is only as good as what it asks about. A column selected by a query but
  // absent from the declaration would be read from a table the probe just called ready.
  //
  // Plain column names only. A cast, an alias or a COALESCE is skipped rather than parsed:
  // this exists to catch a column quietly added to a SELECT list, and a half-built SQL
  // parser failing on the composite cursors would cost more than it caught. The scope
  // columns are excluded because `warehouseRequirements` adds those itself, per subject.
  const SCOPE_COLUMN_NAMES = ['kilo_user_id', 'organization_id'];
  function plainSelectedColumns(query: string): string[] {
    const body = query.slice('SELECT '.length, query.indexOf('\nFROM'));
    return body
      .split(',')
      .map(part => part.trim())
      .filter(part => /^[a-z_][a-z0-9_]*$/.test(part))
      .filter(part => !SCOPE_COLUMN_NAMES.includes(part));
  }

  it.each(Object.entries(WAREHOUSE_SOURCE_COLUMNS))(
    '%s declares every column its queries select',
    (table, declared) => {
      const queries = Object.values(sourceQueryDefinitions)
        .filter(definition => definition.table === table)
        .map(definition => definition.query);
      expect(queries.length).toBeGreaterThan(0);
      for (const query of queries) {
        for (const column of plainSelectedColumns(query)) {
          expect(declared).toContain(column);
        }
      }
    }
  );

  // The column the export used to label deleted rows with. Rows prod has deleted are still
  // returned; nothing in the file says which they are, and no query reads the column that
  // would say. Asserted across every query so it cannot return one source at a time.
  it.each(Object.entries(sourceQueries))('%s never selects the deletion column', (_name, query) => {
    expect(query).not.toContain('_snowflake_deleted');
  });
});

describe('warehouse availability probe', () => {
  function probeHarness(schema: Record<string, string[]>) {
    const calls: Call[] = [];
    const warehouseQuery: ReplicaQuery = async (text, values) => {
      calls.push({ text, values });
      return Object.entries(schema).flatMap(([table, columns]) =>
        columns.map(column => ({ table_name: table, column_name: column }))
      );
    };
    return { calls, warehouseQuery };
  }

  it('accepts a table carrying every column its source needs', async () => {
    const { warehouseQuery } = probeHarness({ audiences: ['kilo_user_id', 'segment'] });

    const present = await findPresentWarehouseTables(warehouseQuery, [
      { table: 'audiences', requiredColumns: ['kilo_user_id', 'segment'] },
    ]);

    expect([...present]).toEqual(['audiences']);
  });

  // The case table-existence probing missed: loaded earlier, not yet reloaded with the
  // column a newer query selects. Without this it fails at read time instead.
  it('rejects a table that exists but lacks a required column', async () => {
    const { warehouseQuery } = probeHarness({ audiences: ['kilo_user_id'] });

    const present = await findPresentWarehouseTables(warehouseQuery, [
      { table: 'audiences', requiredColumns: ['kilo_user_id', 'segment'] },
    ]);

    expect([...present]).toEqual([]);
  });

  it('rejects a table that is not there at all', async () => {
    const { warehouseQuery } = probeHarness({});

    const present = await findPresentWarehouseTables(warehouseQuery, [
      { table: 'audiences', requiredColumns: ['kilo_user_id'] },
    ]);

    expect([...present]).toEqual([]);
  });

  // A personal export filters on kilo_user_id and never touches organization_id, so a
  // table whose org column has not landed yet is still perfectly serviceable to it.
  // Requiring both would withhold a section from an export that could have been served.
  it('requires only the scope column the subject actually filters on', () => {
    const { adapters } = harness();
    const requirementFor = (subject: 'user' | 'organization', table: string) =>
      warehouseRequirements(adapters, subject).find(item => item.table === table)
        ?.requiredColumns ?? [];

    expect(requirementFor('user', 'app_builder_projects')).toContain('kilo_user_id');
    expect(requirementFor('user', 'app_builder_projects')).not.toContain('organization_id');
    expect(requirementFor('organization', 'app_builder_projects')).toContain('organization_id');
    expect(requirementFor('organization', 'app_builder_projects')).not.toContain('kilo_user_id');
  });

  // Sources whose cursor reads the opposite scope column declare it in their query
  // definition metadata, so the probe requires both whichever subject is asking.
  it.each([
    ['system_prompt_prefix', ['system_prompt_prefix_id', 'system_prompt_prefix']],
    ['external_usage_daily', ['geoip_country_code']],
    ['microdollar_usage_hourly', ['project_id', 'vercel_ip_country_id', 'vercel_ip_country']],
    ['usage_daily', ['country_code']],
  ] as const)('requires both scope columns and every query column for %s', (table, columns) => {
    const { adapters } = harness();
    for (const subject of ['user', 'organization'] as const) {
      const required =
        warehouseRequirements(adapters, subject).find(item => item.table === table)
          ?.requiredColumns ?? [];
      expect(required).toEqual(
        expect.arrayContaining(['kilo_user_id', 'organization_id', ...columns])
      );
    }
  });

  it('derives every probe column from its source query definitions', () => {
    const { adapters } = harness();
    for (const subject of ['user', 'organization'] as const) {
      const requirements = new Map(
        warehouseRequirements(adapters, subject).map(
          item => [item.table, item.requiredColumns] as const
        )
      );
      for (const definition of Object.values(sourceQueryDefinitions)) {
        const required = requirements.get(definition.table);
        if (!required) continue;
        expect(required).toEqual(expect.arrayContaining([...definition.columns]));
      }
    }
  });

  it('asks about every table the adapters read, in one query', async () => {
    const { calls, warehouseQuery } = probeHarness({});
    const { adapters } = harness();

    await findPresentWarehouseTables(warehouseQuery, warehouseRequirements(adapters, 'user'));

    expect(calls).toHaveLength(1);
    expect(calls[0].values[0]).toEqual([
      'users',
      'app_builder_projects',
      'app_builder_messages',
      'cli_sessions',
      'cli_sessions_v2',
      'session_closed_turns',
      'cloud_agent_code_reviews',
      'cloud_agent_feedback',
      'cloud_agent_workspace_folders',
      'cloud_agent_worktrees',
      'user_feedback',
      'app_reported_messages',
      'system_prompt_prefix',
      'microdollar_usage_metadata',
      'code_indexing_manifest',
      'code_indexing_search',
      'deployment_events',
      'source_embeddings',
      'security_findings',
      'usage_daily',
      'microdollar_usage_hourly',
      'external_usage_daily',
      'platform_integrations',
      'microdollar_usage_journal',
      'impact_advocate_participants',
      'impact_advocate_reward_redemptions',
      'impact_advocate_registration_attempts',
      'orb_customer',
      'int_microdollar_usage_enriched',
      'audiences',
      'enrichment_data',
      'user_auth_provider',
      'contributor_champion_contributors',
      'contributor_champion_events',
      'contributor_champion_memberships',
      'api_request_log_2',
      'todo_lists',
      'todo_items',
      'todo_item_sessions',
      'bot_requests',
      'bot_request_cloud_agent_sessions',
      'agent_briefing_snapshots',
      'agent_briefing_preferences',
      'agent_briefing_context_preferences',
    ]);
  });

  it('never joins the warehouse to the live primary or reads loader bookkeeping', () => {
    for (const query of Object.values(warehouseQueries)) {
      expect(query).not.toContain('kilocode_users');
      expect(query).not.toContain('load_manifest');
    }
    expect(sourceQueries.warehouseProfileQuery).not.toContain('kilocode_users');
    expect(sourceQueries.warehouseProfileQuery).not.toContain('load_manifest');
  });

  // The export no longer reads the primary at all: identity comes entirely from the
  // warehouse, so every column is as of the same moment as the rest of the file.
  it('reads no table on the primary', () => {
    for (const query of Object.values(sourceQueries)) {
      expect(query).not.toContain('kilocode_users');
    }
  });

  // The warehouse names this column `user_id`; the primary names the same value `id`.
  // Selecting `id` here is what shipped broken, so the column names are pinned.
  it('reads the warehouse profile fields by the warehouse column names', () => {
    expect(sourceQueries.warehouseProfileQuery).toMatch(/FROM users\b/);
    expect(sourceQueries.warehouseProfileQuery).toContain('WHERE user_id = $1');
    // Exact, not toContain: the declared list is the whole identity section, so a column
    // appended to one without the other would be read and never emitted, or emitted and
    // never read.
    const selected = sourceQueries.warehouseProfileQuery
      .slice('SELECT '.length, sourceQueries.warehouseProfileQuery.indexOf('\nFROM'))
      .split(', ');
    expect(selected).toEqual([...IDENTITY_FIELDS]);
    // Columns the warehouse does not have, and columns dropped from the returned set on
    // request. Selecting any of them fails at runtime or reintroduces a removed field.
    for (const absent of ['google_user_email', 'google_user_name', 'created_at', 'signup_ip']) {
      expect(sourceQueries.warehouseProfileQuery).not.toContain(absent);
    }
  });
});

describe('source adapters', () => {
  it('exposes every source with a reader and no disabled stubs', () => {
    const { adapters } = harness();
    expect(adapters.filter(adapter => !adapter.readPage)).toEqual([]);
    expect(adapters.map(adapter => adapter.name)).toEqual([
      'kilocode_users',
      'app_builder_projects',
      'app_builder_messages',
      'cli_sessions',
      'cli_sessions_v2',
      'session_closed_turns',
      'cloud_agent_code_reviews',
      'cloud_agent_feedback',
      'cloud_agent_workspace_folders',
      'cloud_agent_worktrees',
      'user_feedback',
      'app_reported_messages',
      'system_prompt_prefix',
      'microdollar_usage_metadata',
      'code_indexing_manifest',
      'code_indexing_search',
      'deployment_events',
      'source_embeddings',
      'security_findings',
      'usage_daily',
      'microdollar_usage_hourly',
      'external_usage_daily',
      'platform_integrations',
      'microdollar_usage_journal',
      'impact_advocate_participants',
      'impact_advocate_reward_redemptions',
      'impact_advocate_registration_attempts',
      'orb_customer',
      'int_microdollar_usage_enriched',
      'audiences',
      'enrichment_data',
      'user_auth_provider',
      'contributor_champion_contributors',
      'contributor_champion_events',
      'contributor_champion_memberships',
      'api_request_log_2',
      'todo_lists',
      'todo_items',
      'todo_item_sessions',
      'bot_requests',
      'bot_request_cloud_agent_sessions',
      'agent_briefing_snapshots',
      'agent_briefing_preferences',
      'agent_briefing_context_preferences',
    ]);
  });

  it('keeps persisted adapter names unique', () => {
    const names = harness().adapters.map(adapter => adapter.name);
    expect(new Set(names).size).toBe(names.length);
  });

  // Identity comes entirely from the warehouse now, so it is as of the same moment as
  // every other source and the primary is not read at all.
  it('reads identity from the warehouse and never from the primary', async () => {
    const { adapters, warehouseCalls } = harness([PRIMARY_USER_ROW], [warehouseUserRow()]);

    await requireAdapter(adapters, 'kilocode_users').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls).toEqual([
      { text: expect.stringContaining('WHERE user_id = $1'), values: ['owner-user'] },
    ]);
  });

  // Every declared column reaches the file, including the two location generations.
  it('returns every declared identity column', async () => {
    const { adapters } = harness(
      [PRIMARY_USER_ROW],
      [
        warehouseUserRow({
          posthog_city: 'Amsterdam',
          posthog_country_name: 'Netherlands',
          current_posthog_city: 'Rotterdam',
          posthog_email: 'analytics@example.com',
        }),
      ]
    );

    const page = await requireAdapter(adapters, 'kilocode_users').readPage?.(READ_PAGE_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    // Every declared column reaches the file, not just the ones this fixture populates.
    for (const field of IDENTITY_FIELDS) expect(byField.has(field)).toBe(true);
    expect(byField.get('posthog_city')).toBe('Amsterdam');
    expect(byField.get('current_posthog_city')).toBe('Rotterdam');
    // Both generations are kept: where someone was and where they are are different facts.
    expect(byField.get('posthog_country_name')).toBe('Netherlands');
    // The analytics copy of identity is distinct from the account's own and is not
    // collapsed into it.
    expect(byField.get('posthog_email')).toBe('analytics@example.com');
    expect(byField.get('email')).toBe('warehouse@example.com');
    // A blank stays a blank rather than failing the export.
    expect(byField.get('vercel_country')).toBeNull();
  });

  // These columns are unconstrained nullable text and the warehouse's load checks count
  // nulls rather than forbidding shapes, which is why the email and name path already
  // tolerates non-strings. A strict mapper here throws a plain Error, which the queue
  // treats as retryable, so one odd cell would burn four retries on a value frozen in the
  // snapshot and then fail the whole export.
  it.each([42, true, {}, [], undefined])(
    'reads a non-string warehouse value as absent rather than failing the export (%p)',
    async bad => {
      const { adapters } = harness(
        [PRIMARY_USER_ROW],
        [warehouseUserRow({ posthog_city: bad, posthog_country: 'NL' })]
      );

      const page = await requireAdapter(adapters, 'kilocode_users').readPage?.(READ_PAGE_INPUT);
      const byField = new Map(page?.records.map(record => [record.field, record.value]));

      expect(byField.get('posthog_city')).toBeNull();
      // The rest of the row still comes through.
      expect(byField.get('posthog_country')).toBe('NL');
    }
  );

  // The identity section is exactly the declared list. The primary-only columns —
  // account, billing, links, routing identifiers, signup_ip — were dropped on request.
  it('returns the declared identity fields and nothing else', async () => {
    const { adapters } = harness([PRIMARY_USER_ROW], [warehouseUserRow()]);

    const page = await requireAdapter(adapters, 'kilocode_users').readPage?.(READ_PAGE_INPUT);
    const fields = page?.records.map(record => record.field) ?? [];
    const value = (field: string) => page?.records.find(record => record.field === field)?.value;

    expect(fields).toEqual([...IDENTITY_FIELDS]);
    expect(value('email')).toBe('warehouse@example.com');
    expect(value('name')).toBe('Warehouse Name');
    for (const dropped of [
      'google_user_email',
      'microdollars_used',
      'created_at',
      'signup_ip',
      'openrouter_upstream_safety_identifier',
      'customer_source',
    ]) {
      expect(fields).not.toContain(dropped);
    }
  });

  // A row absent from the warehouse is permanent for the life of a snapshot, so this
  // must fail on the first attempt rather than consume the queue's retries. Asserted on
  // the class because that is what `handleGenerationFailure` branches on to mark the
  // export failed instead of releasing it for retry.
  it('fails terminally when the warehouse holds no profile row', async () => {
    const { adapters } = harness([PRIMARY_USER_ROW], []);

    await expect(
      requireAdapter(adapters, 'kilocode_users').readPage?.(READ_PAGE_INPUT)
    ).rejects.toBeInstanceOf(TerminalExportError);
  });

  it('reports a missing identity row with a code and a message fit to show the requester', async () => {
    const { adapters } = harness([PRIMARY_USER_ROW], []);

    const error = await requireAdapter(adapters, 'kilocode_users')
      .readPage?.(READ_PAGE_INPUT)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TerminalExportError);
    const terminal = error as TerminalExportError;
    expect(terminal.failureCode).toBe('export_identity_row_missing');
    expect(terminal.redactedMessage).toContain('not found in the data snapshot');
    // The requester's id identifies a person and is carried on the log event already.
    expect(terminal.message).not.toContain(READ_PAGE_INPUT.subject.kiloUserId);
    expect(terminal.redactedMessage).not.toContain(READ_PAGE_INPUT.subject.kiloUserId);
  });

  it('passes the authenticated user to the warehouse and maps project titles', async () => {
    const { adapters, warehouseCalls } = harness([{ id: 'project-1', title: 'Owned project' }]);

    const page = await requireAdapter(adapters, 'app_builder_projects').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('kilo_user_id = $1'),
        values: ['owner-user', null, 100],
      },
    ]);
    expect(page?.records).toEqual([
      { source: 'app_builder_projects', id: 'project-1', field: 'title', value: 'Owned project' },
    ]);
  });

  // Every warehouse source has to switch owner column with the subject. One left on
  // `kilo_user_id` would return the requesting admin's own rows under the
  // organization's name, which is the failure that has no visible symptom.
  it.each([
    'app_builder_projects',
    'app_builder_messages',
    'cli_sessions',
    'cli_sessions_v2',
    'session_closed_turns',
    'system_prompt_prefix',
    'microdollar_usage_metadata',
  ])('scopes %s to the organization for an organization subject', async name => {
    const { adapters, warehouseCalls } = harness([]);

    await requireAdapter(adapters, name).readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls).toHaveLength(1);
    expect(warehouseCalls[0].text).toContain('WHERE organization_id = $1');
    // Anchored on WHERE rather than the bare column name: `system_prompt_prefix` reads
    // `kilo_user_id` legitimately, as the second half of its cursor. What must not
    // appear is the user column as the row filter.
    expect(warehouseCalls[0].text).not.toContain('WHERE kilo_user_id');
    expect(warehouseCalls[0].values[0]).toBe('org-1');
  });

  // The identity row belongs to a person. An organization export reading it would put
  // the requesting admin's email and name in a file about the organization.
  it('reads no identity row for an organization subject', async () => {
    const { adapters, warehouseCalls } = harness([PRIMARY_USER_ROW]);

    const page = await requireAdapter(adapters, 'kilocode_users').readPage?.(ORG_READ_PAGE_INPUT);

    expect(page).toEqual({ records: [], nextCursor: null });
    expect(warehouseCalls).toEqual([]);
  });

  it('serializes message payloads and preserves a jsonb null', async () => {
    const { adapters } = harness([
      { id: 'message-1', data: { role: 'user', text: 'hi' } },
      { id: 'message-2', data: null },
    ]);

    const messages = requireAdapter(adapters, 'app_builder_messages');
    const page = await messages.readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toEqual([
      {
        source: 'app_builder_messages',
        id: 'message-1',
        field: 'data',
        value: '{"role":"user","text":"hi"}',
      },
      { source: 'app_builder_messages', id: 'message-2', field: 'data', value: null },
    ]);
  });

  it('reads fewer message rows per page than the default', () => {
    const messages = requireAdapter(harness().adapters, 'app_builder_messages');
    expect(messages.pageSize).toBe(500);
  });

  // The sync metadata was dropped from this projection on request. The table does hold
  // deleted rows, so the source can no longer tell them apart and must not imply it can:
  // an absent mark reads as "not deleted, or cannot say", never as a claim of live.
  // Distinct from `system_prompt_prefix`, which still carries the column and still labels.
  it('never marks a message as deleted, having given up the column', async () => {
    const { adapters, warehouseCalls } = harness([
      { id: 'message-gone', data: { role: 'user' }, _snowflake_deleted: true },
    ]);

    const page = await requireAdapter(adapters, 'app_builder_messages').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).not.toContain('_snowflake');
    expect(page?.records).toHaveLength(1);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('paginates cli sessions on the journal position pair, not session_id', async () => {
    const { adapters, warehouseCalls } = harness([
      {
        session_id: 'session-1',
        title: 'Session',
        git_url: 'git@example.com:acme/repo.git',
        git_branch: 'main',
        most_significant_position: '10',
        least_significant_position: '20',
      },
    ]);

    const sessions = requireAdapter(adapters, 'cli_sessions');
    const page = await sessions.readPage?.({ ...READ_PAGE_INPUT, limit: 1 });

    expect(warehouseCalls[0]?.values).toEqual(['owner-user', null, null, 1]);
    expect(page?.nextCursor).toEqual({ key: ['10', '20'] });
    expect(page?.records).toEqual([
      { source: 'cli_sessions', id: '10.20', field: 'session_id', value: 'session-1' },
      { source: 'cli_sessions', id: '10.20', field: 'title', value: 'Session' },
      {
        source: 'cli_sessions',
        id: '10.20',
        field: 'git_url',
        value: 'git@example.com:acme/repo.git',
      },
      { source: 'cli_sessions', id: '10.20', field: 'git_branch', value: 'main' },
    ]);
  });

  it('keys repeated journal rows for one session by position, keeping every value', async () => {
    // A meaningful share of real sessions change values across their journal rows, so
    // a timeline rather than duplication. Collapsing them would drop titles and
    // branches the user actually had.
    const { adapters } = harness([
      {
        session_id: 'session-1',
        title: 'Session',
        git_url: null,
        git_branch: 'main',
        most_significant_position: '10',
        least_significant_position: '1',
      },
      {
        session_id: 'session-1',
        title: 'Session renamed',
        git_url: null,
        git_branch: 'feature/x',
        most_significant_position: '10',
        least_significant_position: '2',
      },
    ]);

    const page = await requireAdapter(adapters, 'cli_sessions').readPage?.(READ_PAGE_INPUT);

    const branches = page?.records.filter(record => record.field === 'git_branch');
    expect(branches).toEqual([
      { source: 'cli_sessions', id: '10.1', field: 'git_branch', value: 'main' },
      { source: 'cli_sessions', id: '10.2', field: 'git_branch', value: 'feature/x' },
    ]);

    const sessionIds = page?.records.filter(record => record.field === 'session_id');
    expect(sessionIds?.map(record => record.value)).toEqual(['session-1', 'session-1']);
  });

  it('exports cloud agent feedback fields and serializes recent messages', async () => {
    const row = {
      id: 'feedback-1',
      cloud_agent_session_id: 'session-1',
      session_type: 'cloud-agent',
      model: 'synthetic-model',
      repository: 'acme/synthetic-repo',
      is_streaming: true,
      message_count: 7,
      feedback_text: 'Synthetic feedback canary',
      recent_messages: [
        { role: 'user', text: 'synthetic conversation canary', ts: 1 },
        { role: 'assistant', text: 'synthetic reply canary', ts: 2 },
      ],
    };
    const { adapters, warehouseCalls } = harness([row]);

    const page = await requireAdapter(adapters, 'cloud_agent_feedback').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('WHERE kilo_user_id = $1'),
        values: ['owner-user', null, 100],
      },
    ]);
    expect(page?.records).toEqual([
      {
        source: 'cloud_agent_feedback',
        id: 'feedback-1',
        field: 'cloud_agent_session_id',
        value: 'session-1',
      },
      {
        source: 'cloud_agent_feedback',
        id: 'feedback-1',
        field: 'session_type',
        value: 'cloud-agent',
      },
      {
        source: 'cloud_agent_feedback',
        id: 'feedback-1',
        field: 'model',
        value: 'synthetic-model',
      },
      {
        source: 'cloud_agent_feedback',
        id: 'feedback-1',
        field: 'repository',
        value: 'acme/synthetic-repo',
      },
      {
        source: 'cloud_agent_feedback',
        id: 'feedback-1',
        field: 'is_streaming',
        value: true,
      },
      {
        source: 'cloud_agent_feedback',
        id: 'feedback-1',
        field: 'message_count',
        value: '7',
      },
      {
        source: 'cloud_agent_feedback',
        id: 'feedback-1',
        field: 'feedback_text',
        value: 'Synthetic feedback canary',
      },
      {
        source: 'cloud_agent_feedback',
        id: 'feedback-1',
        field: 'recent_messages',
        value:
          '[{"role":"user","text":"synthetic conversation canary","ts":1},' +
          '{"role":"assistant","text":"synthetic reply canary","ts":2}]',
      },
    ]);
    expect(page?.nextCursor).toBeNull();
  });

  it('exports user feedback fields and serializes context JSON for the user subject', async () => {
    const row = {
      id: 'feedback-1',
      feedback_text: 'Synthetic feedback canary',
      feedback_for: 'cloud-agent',
      feedback_batch: 'batch-1',
      source: 'web',
      context_json: { channel: 'synthetic context canary' },
    };
    const { adapters, warehouseCalls } = harness([row]);

    const page = await requireAdapter(adapters, 'user_feedback').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM user_feedback'),
        values: ['owner-user', null, 100],
      },
    ]);
    expect(warehouseCalls[0]?.text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0]?.text).not.toContain('organization_id');
    expect(page?.records).toEqual([
      {
        source: 'user_feedback',
        id: 'feedback-1',
        field: 'feedback_text',
        value: 'Synthetic feedback canary',
      },
      {
        source: 'user_feedback',
        id: 'feedback-1',
        field: 'feedback_for',
        value: 'cloud-agent',
      },
      {
        source: 'user_feedback',
        id: 'feedback-1',
        field: 'feedback_batch',
        value: 'batch-1',
      },
      {
        source: 'user_feedback',
        id: 'feedback-1',
        field: 'source',
        value: 'web',
      },
      {
        source: 'user_feedback',
        id: 'feedback-1',
        field: 'context_json',
        value: '{"channel":"synthetic context canary"}',
      },
    ]);
    expect(page?.nextCursor).toBeNull();
  });

  it('refuses an organization read of user feedback rather than returning nothing', async () => {
    const { adapters } = harness();

    await expect(
      requireAdapter(adapters, 'user_feedback').readPage?.(ORG_READ_PAGE_INPUT)
    ).rejects.toThrow('no organization scope');
  });

  it('exports app reported messages for the user subject and pages on report_id text', async () => {
    const row = {
      report_id: 'report-1',
      report_type: 'unparsed',
      signature: { keys: ['synthetic signature canary'] },
      message: { text: 'Synthetic message canary' },
      cli_session_id: 'session-1',
      mode: 'code',
      model: 'synthetic/model',
    };
    const { adapters, warehouseCalls } = harness([row]);

    const page = await requireAdapter(adapters, 'app_reported_messages').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['report-0'] },
      limit: 1,
    });

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM app_reported_messages'),
        values: ['owner-user', 'report-0', 1],
      },
    ]);
    expect(warehouseCalls[0]?.text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0]?.text).toContain('report_id::text > $2::text');
    expect(warehouseCalls[0]?.text).toContain('ORDER BY report_id::text');
    expect(warehouseCalls[0]?.text).not.toContain('organization_id');
    expect(page?.records).toEqual([
      {
        source: 'app_reported_messages',
        id: 'report-1',
        field: 'report_type',
        value: 'unparsed',
      },
      {
        source: 'app_reported_messages',
        id: 'report-1',
        field: 'signature',
        value: '{"keys":["synthetic signature canary"]}',
      },
      {
        source: 'app_reported_messages',
        id: 'report-1',
        field: 'message',
        value: '{"text":"Synthetic message canary"}',
      },
      {
        source: 'app_reported_messages',
        id: 'report-1',
        field: 'cli_session_id',
        value: 'session-1',
      },
      { source: 'app_reported_messages', id: 'report-1', field: 'mode', value: 'code' },
      { source: 'app_reported_messages', id: 'report-1', field: 'model', value: 'synthetic/model' },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['report-1'] });
  });

  it('refuses an organization read of app reported messages rather than returning nothing', async () => {
    const { adapters } = harness();

    await expect(
      requireAdapter(adapters, 'app_reported_messages').readPage?.(ORG_READ_PAGE_INPUT)
    ).rejects.toThrow('no organization scope');
  });

  it('scopes cloud agent feedback to the organization and pages on its id', async () => {
    const { adapters, warehouseCalls } = harness([
      {
        id: 'feedback-2',
        cloud_agent_session_id: null,
        session_type: null,
        model: null,
        repository: null,
        is_streaming: null,
        message_count: null,
        feedback_text: 'Synthetic org feedback',
        recent_messages: null,
      },
    ]);
    const adapter = requireAdapter(adapters, 'cloud_agent_feedback');

    const page = await adapter.readPage?.({
      ...ORG_READ_PAGE_INPUT,
      cursor: { key: ['feedback-1'] },
      limit: 1,
    });

    expect(warehouseCalls[0]?.text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[0]?.text).not.toContain('WHERE kilo_user_id');
    expect(warehouseCalls[0]?.values).toEqual(['org-1', 'feedback-1', 1]);
    expect(page?.nextCursor).toEqual({ key: ['feedback-2'] });
  });

  it('feeds a cli session cursor back as both position bounds', async () => {
    const { adapters, warehouseCalls } = harness([]);

    await requireAdapter(adapters, 'cli_sessions').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['10', '20'] },
    });

    expect(warehouseCalls[0]?.values).toEqual(['owner-user', '10', '20', 100]);
  });

  // The prefix id repeats across the triple, so both the record key and the cursor carry
  // the second dimension alongside it.
  it('emits system prompts keyed by the pair that orders them', async () => {
    const { adapters } = harness([
      {
        system_prompt_prefix_id: '42',
        cursor_secondary: 'org-9',
        system_prompt_prefix: 'System prompt',
      },
    ]);

    const page = await requireAdapter(adapters, 'system_prompt_prefix').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      {
        source: 'system_prompt_prefix',
        id: '42.org-9',
        field: 'system_prompt_prefix',
        value: 'System prompt',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['42', 'org-9'] });
  });

  // A personal row has no organization, and the query coalesces it to a sentinel so the
  // tuple comparison stays non-NULL. Without it the row is dropped at a page boundary,
  // which is the defect this cursor was widened to fix.
  it('carries a personal system prompt row through the cursor', async () => {
    const { adapters, warehouseCalls } = harness([
      {
        system_prompt_prefix_id: '7',
        cursor_secondary: '-',
        system_prompt_prefix: 'Personal prompt',
      },
    ]);

    const page = await requireAdapter(adapters, 'system_prompt_prefix').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(warehouseCalls[0].text).toContain("COALESCE(organization_id, '-')");
    expect(page?.nextCursor).toEqual({ key: ['7', '-'] });
  });

  // Deleted rows are RETURNED, they are simply no longer distinguished. The export is a
  // copy of what the warehouse holds about someone rather than a view of what prod still
  // serves, so withholding the marker had to not become withholding the row.
  //
  // All three source states are fed in — deleted, live, and the unknown a not-yet-reloaded
  // table produces — because the marker's absence must mean the same thing for each.
  it('returns a deleted row alongside a live one, marking neither', async () => {
    const { adapters } = harness([
      { system_prompt_prefix_id: '1', cursor_secondary: '-', system_prompt_prefix: 'Live' },
      {
        system_prompt_prefix_id: '2',
        cursor_secondary: '-',
        system_prompt_prefix: 'Deleted',
        _snowflake_deleted: true,
      },
      {
        system_prompt_prefix_id: '3',
        cursor_secondary: '-',
        system_prompt_prefix: 'Unknown',
        _snowflake_deleted: null,
      },
    ]);

    const page = await requireAdapter(adapters, 'system_prompt_prefix').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toEqual([
      { source: 'system_prompt_prefix', id: '1.-', field: 'system_prompt_prefix', value: 'Live' },
      {
        source: 'system_prompt_prefix',
        id: '2.-',
        field: 'system_prompt_prefix',
        value: 'Deleted',
      },
      {
        source: 'system_prompt_prefix',
        id: '3.-',
        field: 'system_prompt_prefix',
        value: 'Unknown',
      },
    ]);
  });

  // Deleted rows are returned, not filtered. The export is a truthful copy of what the
  // warehouse holds, so a deleted row still reaches the person it belonged to. That holds
  // for the sources that no longer carry the flag too: they stopped labelling, not
  // returning.
  it('returns deleted rows rather than dropping them', async () => {
    const { adapters, warehouseCalls } = harness([
      { id: 'project-gone', title: 'Deleted', _snowflake_deleted: true },
    ]);

    const page = await requireAdapter(adapters, 'app_builder_projects').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toHaveLength(1);
    expect(warehouseCalls[0].text).not.toContain('_snowflake_deleted IS NOT TRUE');
  });

  // The projection was reduced on request, so this source can no longer tell a deleted
  // project from a live one and must not imply it can.
  it('never marks a project as deleted, having given up the column', async () => {
    const { adapters, warehouseCalls } = harness([
      { id: 'project-gone', title: 'Deleted', _snowflake_deleted: true },
    ]);

    const page = await requireAdapter(adapters, 'app_builder_projects').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).not.toContain('_snowflake');
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('emits user prompts as their own set, unpaired from system prompts', async () => {
    const { adapters } = harness([{ id: 'usage-1', user_prompt_prefix: 'User prompt' }]);

    const page = await requireAdapter(adapters, 'microdollar_usage_metadata').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      {
        source: 'microdollar_usage_metadata',
        id: 'usage-1',
        field: 'user_prompt_prefix',
        value: 'User prompt',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['usage-1'] });
  });

  it('stops paging when a page is short', async () => {
    const { adapters } = harness([{ id: 'project-1', title: 'Only' }]);

    const page = await requireAdapter(adapters, 'app_builder_projects').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 100,
    });

    expect(page?.nextCursor).toBeNull();
  });

  it('rejects a non-numeric journal position rather than paging from it', async () => {
    const { adapters } = harness([
      {
        session_id: 'session-1',
        title: 'Session',
        git_url: null,
        git_branch: null,
        most_significant_position: '10; DROP TABLE cli_sessions',
        least_significant_position: '20',
      },
    ]);

    await expect(
      requireAdapter(adapters, 'cli_sessions').readPage?.(READ_PAGE_INPUT)
    ).rejects.toThrow('most_significant_position');
  });

  const MANIFEST_ROW = {
    id: 'manifest-1',
    project_id: 'project-a',
    git_branch: 'main',
    file_path: 'src/index.ts',
  };

  it('emits the three manifest fields per row, keyed by the row that carried them', async () => {
    const { adapters } = harness([MANIFEST_ROW]);

    const page = await requireAdapter(adapters, 'code_indexing_manifest').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    // One id across all three, so a file, its branch and its project stay groupable.
    expect(page?.records).toEqual([
      {
        source: 'code_indexing_manifest',
        id: 'manifest-1',
        field: 'project_id',
        value: 'project-a',
      },
      { source: 'code_indexing_manifest', id: 'manifest-1', field: 'git_branch', value: 'main' },
      {
        source: 'code_indexing_manifest',
        id: 'manifest-1',
        field: 'file_path',
        value: 'src/index.ts',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['manifest-1'] });
  });

  // The tight-scoping guard for this source, and the reason it needs one of its own.
  // `organization_id` on a personal row is a uuid derived from the user rather than an
  // organization, which invites a query reaching for both owner columns at once to "catch
  // everything". A user read must name `kilo_user_id` and nothing else, an org read
  // `organization_id` and nothing else, so neither subject can widen into the other's rows.
  // The scope value is the first bind parameter in both, with only cursor and limit after
  // it: no third predicate, and nothing interpolated.
  it('scopes each manifest read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([MANIFEST_ROW]);
    const adapter = requireAdapter(adapters, 'code_indexing_manifest');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, 100]);
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
    expect(warehouseCalls[1].values).toEqual(['org-1', null, 100]);
  });

  it('returns a manifest row prod has deleted, without marking it', async () => {
    const { adapters } = harness([{ ...MANIFEST_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'code_indexing_manifest').readPage?.(
      READ_PAGE_INPUT
    );

    expect(page?.records).toHaveLength(3);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  // Unknown is not deleted: the column is NULL throughout on a table whose reload has not
  // run, so an absent mark has to cover both readings.
  it('leaves a manifest row unmarked when the warehouse cannot say', async () => {
    const { adapters } = harness([{ ...MANIFEST_ROW, _snowflake_deleted: null }]);

    const page = await requireAdapter(adapters, 'code_indexing_manifest').readPage?.(
      READ_PAGE_INPUT
    );

    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  // NOT NULL on the primary, unconstrained in the warehouse. One odd cell must not spend
  // the queue's retries on a value frozen in the snapshot.
  it('reads a non-string manifest value as absent rather than failing the export', async () => {
    const { adapters } = harness([{ ...MANIFEST_ROW, git_branch: 42 }]);

    const page = await requireAdapter(adapters, 'code_indexing_manifest').readPage?.(
      READ_PAGE_INPUT
    );
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('git_branch')).toBeNull();
    expect(byField.get('file_path')).toBe('src/index.ts');
  });

  const SEARCH_ROW = {
    id: 'search-1',
    project_id: 'project-a',
    query: 'how does auth work',
    metadata: { results: [{ filePath: 'src/auth.ts', startLine: 10 }], path: 'src/' },
    created_at: '2026-07-04T09:15:00.000Z',
  };

  it('emits the three search fields per row, keyed by the row that carried them', async () => {
    const { adapters } = harness([SEARCH_ROW]);

    const page = await requireAdapter(adapters, 'code_indexing_search').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    // One id across all three, so a search, what it ran against and what it returned stay
    // groupable as one event. `created_at` was dropped from the projection on request.
    expect(page?.records).toEqual([
      { source: 'code_indexing_search', id: 'search-1', field: 'project_id', value: 'project-a' },
      {
        source: 'code_indexing_search',
        id: 'search-1',
        field: 'query',
        value: 'how does auth work',
      },
      {
        source: 'code_indexing_search',
        id: 'search-1',
        field: 'metadata',
        value: JSON.stringify(SEARCH_ROW.metadata),
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['search-1'] });
  });

  // Both owner columns are notNull() on this table, so unlike its sibling manifest the two
  // scopes overlap rather than partition. Each read must still name one column and not the
  // other: an org read that also matched `kilo_user_id` would return the requester's own
  // personal searches under the organization's name.
  it('scopes each search read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([SEARCH_ROW]);
    const adapter = requireAdapter(adapters, 'code_indexing_search');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, 100]);
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
    expect(warehouseCalls[1].values).toEqual(['org-1', null, 100]);
  });

  // `metadata` is jsonb, so the driver hands back a parsed object. Serialized here rather
  // than dropped, because the result hits are what the search actually returned.
  it('serializes the search metadata payload rather than dropping it', async () => {
    const { adapters } = harness([SEARCH_ROW]);

    const page = await requireAdapter(adapters, 'code_indexing_search').readPage?.(READ_PAGE_INPUT);
    const metadata = page?.records.find(record => record.field === 'metadata')?.value;

    expect(JSON.parse(String(metadata))).toEqual(SEARCH_ROW.metadata);
  });

  it('returns a search row prod has deleted, without marking it', async () => {
    const { adapters } = harness([{ ...SEARCH_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'code_indexing_search').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toHaveLength(3);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  // Reads fewer rows per page than the default, because a row carries a whole result set.
  // The widest source measured, so it is cut below the message source rather than to the
  // same number: both sizes come from bytes per row, not from a shared row count.
  it('cuts the search page size below the message source', async () => {
    const { adapters } = harness([SEARCH_ROW]);

    const search = requireAdapter(adapters, 'code_indexing_search').pageSize;
    const messages = requireAdapter(adapters, 'app_builder_messages').pageSize;
    expect(search).toBe(400);
    expect(search).toBeLessThan(messages ?? 0);
  });

  // The web app caps one submission at 128 KB. A page of the widest rows must fit the budget.
  it('keeps a page of the widest feedback rows inside the page budget', () => {
    const { adapters } = harness();

    const pageSize = requireAdapter(adapters, 'user_feedback').pageSize ?? Infinity;
    expect(pageSize * 128 * 1024).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  // The router caps message JSON at 256 KB, and the signature mirrors array structure:
  // its worst case is a 256 KB array of single-digit numbers, whose each 2-byte `0,`
  // becomes a 9-byte `"number",`. Size the page from that real amplification, not from an
  // assumption that a signature is at most as large as the message.
  it('keeps a page of the widest reported messages inside the page budget', () => {
    const { adapters } = harness();
    const maxMessageBytes = 256 * 1024;
    const elementCount = Math.floor((maxMessageBytes - 6) / 2);
    const worstMessageBytes = Buffer.byteLength(
      JSON.stringify({ '': Array.from({ length: elementCount }, () => 0) })
    );
    const worstSignatureBytes = Buffer.byteLength(
      JSON.stringify({ '': Array.from({ length: elementCount }, () => 'number') })
    );
    expect(worstMessageBytes).toBeLessThanOrEqual(maxMessageBytes);
    expect(worstSignatureBytes).toBeGreaterThan(4 * maxMessageBytes);

    const pageSize = requireAdapter(adapters, 'app_reported_messages').pageSize ?? Infinity;
    expect(pageSize).toBe(1);
    expect(pageSize * (worstMessageBytes + worstSignatureBytes)).toBeLessThanOrEqual(
      2 * 1024 * 1024
    );
  });

  it('reads a non-string search value as absent rather than failing the export', async () => {
    const { adapters } = harness([{ ...SEARCH_ROW, query: 42 }]);

    const page = await requireAdapter(adapters, 'code_indexing_search').readPage?.(READ_PAGE_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('query')).toBeNull();
    expect(byField.get('project_id')).toBe('project-a');
  });

  const DEPLOYMENT_EVENT_ROW = {
    build_id: 'build-a',
    event_id: '7',
    deployment_id: 'deploy-a',
    event_type: 'build.succeeded',
    event_timestamp: '2026-07-04T09:15:00.000Z',
    payload: { status: 'ok' },
  };

  it('keys every deployment event field on the build and event pair', async () => {
    const { adapters } = harness([DEPLOYMENT_EVENT_ROW]);

    const page = await requireAdapter(adapters, 'deployment_events').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    // `event_id` repeats across builds, so the pair is what identifies one event.
    expect(new Set(page?.records.map(record => record.id))).toEqual(new Set(['build-a.7']));
    expect(byField.get('build_id')).toBe('build-a');
    expect(byField.get('deployment_id')).toBe('deploy-a');
    expect(byField.get('payload')).toBe(JSON.stringify({ status: 'ok' }));
    // Dropped from the projection on request.
    expect(byField.has('event_type')).toBe(false);
    expect(byField.has('event_timestamp')).toBe(false);
    expect(byField.has('created_by_user_id')).toBe(false);
    expect(page?.nextCursor).toEqual({ key: ['build-a', '7'] });
  });

  // The table carries a third user column naming whoever created the deployment. It is
  // neither read nor returned, and it never scoped anything: on an org-owned deployment it
  // names a member rather than the owner, so a user read keyed on it would have returned
  // an organization's deployment history as that member's own.
  it('neither reads nor returns the deployment creator', async () => {
    const { adapters, warehouseCalls } = harness([DEPLOYMENT_EVENT_ROW]);
    const adapter = requireAdapter(adapters, 'deployment_events');

    const page = await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    for (const call of warehouseCalls) expect(call.text).not.toContain('created_by_user_id');
    expect(page?.records.some(record => record.field === 'created_by_user_id')).toBe(false);
    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
  });

  it('scopes each deployment event read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([DEPLOYMENT_EVENT_ROW]);
    const adapter = requireAdapter(adapters, 'deployment_events');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, null, 100]);
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
    expect(warehouseCalls[1].values).toEqual(['org-1', null, null, 100]);
  });

  // A bare `event_id` in the ORDER BY would bind to the `::text` output column rather than
  // the bigint input, sorting the page as text while the cursor compares numerically. That
  // is the defect `cli_sessions` and `system_prompt_prefix` were both fixed for, and it is
  // silent, so the qualified form is pinned here rather than left to review.
  it('orders deployment events on the qualified bigint column', async () => {
    const { adapters, warehouseCalls } = harness([DEPLOYMENT_EVENT_ROW]);

    await requireAdapter(adapters, 'deployment_events').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain(
      'ORDER BY deployment_events.build_id, deployment_events.event_id'
    );
    expect(warehouseCalls[0].text).toContain('(build_id, event_id) > ($2::text, $3::bigint)');
  });

  it('carries the deployment event cursor pair back into the next page', async () => {
    const { adapters, warehouseCalls } = harness([DEPLOYMENT_EVENT_ROW]);

    await requireAdapter(adapters, 'deployment_events').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['build-a', '7'] },
    });

    expect(warehouseCalls[0].values).toEqual(['owner-user', 'build-a', '7', 100]);
  });

  it('returns a deployment event prod has deleted, without marking it', async () => {
    const { adapters } = harness([{ ...DEPLOYMENT_EVENT_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'deployment_events').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toHaveLength(3);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  // The joined columns come from a LEFT JOIN through deployment_builds to deployments, so
  // an absent parent row is a null field rather than a failed export.
  it('reads an unjoined deployment event as absent rather than failing the export', async () => {
    const { adapters } = harness([{ ...DEPLOYMENT_EVENT_ROW, deployment_id: null }]);

    const page = await requireAdapter(adapters, 'deployment_events').readPage?.(READ_PAGE_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('deployment_id')).toBeNull();
    expect(byField.get('build_id')).toBe('build-a');
  });

  const ENRICHMENT_ROW = {
    id: 'enrichment-1',
    github_enrichment_data: { login: 'octocat', company: 'GitHub' },
    clay_enrichment_data: { title: 'Engineer' },
  };

  it('emits both enrichment payloads whole, keyed by the row that carried them', async () => {
    const { adapters } = harness([ENRICHMENT_ROW]);

    const page = await requireAdapter(adapters, 'enrichment_data').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      {
        source: 'enrichment_data',
        id: 'enrichment-1',
        field: 'github_enrichment_data',
        value: JSON.stringify(ENRICHMENT_ROW.github_enrichment_data),
      },
      {
        source: 'enrichment_data',
        id: 'enrichment-1',
        field: 'clay_enrichment_data',
        value: JSON.stringify(ENRICHMENT_ROW.clay_enrichment_data),
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['enrichment-1'] });
  });

  // The source has no organization column, so there is no organization reading to serve.
  // An empty page would say the organization holds no enrichment, which is a different
  // claim from the true one: it was never a question this source can answer.
  it('refuses an organization read of enrichment rather than returning nothing', async () => {
    const { adapters } = harness([ENRICHMENT_ROW]);

    await expect(
      requireAdapter(adapters, 'enrichment_data').readPage?.(ORG_READ_PAGE_INPUT)
    ).rejects.toThrow('no organization scope');
  });

  it('scopes the enrichment read to the subject of the enrichment', async () => {
    const { adapters, warehouseCalls } = harness([ENRICHMENT_ROW]);

    await requireAdapter(adapters, 'enrichment_data').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, 100]);
  });

  // The column went with the narrowing, so this source cannot distinguish a deleted row
  // from a live one and must not claim to.
  it('never marks an enrichment record as deleted', async () => {
    const { adapters } = harness([{ ...ENRICHMENT_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'enrichment_data').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toHaveLength(2);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('reads a missing enrichment payload as absent rather than failing the export', async () => {
    const { adapters } = harness([{ ...ENRICHMENT_ROW, clay_enrichment_data: null }]);

    const page = await requireAdapter(adapters, 'enrichment_data').readPage?.(READ_PAGE_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('clay_enrichment_data')).toBeNull();
    expect(byField.get('github_enrichment_data')).toBe(
      JSON.stringify(ENRICHMENT_ROW.github_enrichment_data)
    );
  });

  const JOURNAL_ROW = {
    payload_id: 'payload-1',
    project_id: 'project-a',
    most_significant_position: '4',
    least_significant_position: '9',
  };

  it('keys the usage journal on the position pair rather than the payload id', async () => {
    const { adapters } = harness([JOURNAL_ROW]);

    const page = await requireAdapter(adapters, 'microdollar_usage_journal').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    // `payload_id` is unique in today's data only because the journal is insert-only, so
    // it is exported as a field and never used to identify the row.
    expect(page?.records).toEqual([
      {
        source: 'microdollar_usage_journal',
        id: '4.9',
        field: 'payload_id',
        value: 'payload-1',
      },
      {
        source: 'microdollar_usage_journal',
        id: '4.9',
        field: 'project_id',
        value: 'project-a',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['4', '9'] });
  });

  // The cursor must be the pair, not `payload_id`. A cursor on `payload_id` works on the
  // current data and starts skipping rows at page boundaries the moment an update event
  // appears, which is how it broke on cli_sessions.
  it('pages the usage journal on the position pair', async () => {
    const { adapters, warehouseCalls } = harness([JOURNAL_ROW]);

    await requireAdapter(adapters, 'microdollar_usage_journal').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['4', '9'] },
    });

    expect(warehouseCalls[0].text).toContain(
      '(most_significant_position, least_significant_position) > ($2::bigint, $3::bigint)'
    );
    expect(warehouseCalls[0].text).not.toContain('payload_id >');
    expect(warehouseCalls[0].values).toEqual(['owner-user', '4', '9', 100]);
  });

  // Both positions are bigints selected through a text cast under their own names, so a
  // bare name in the ORDER BY would sort the page as text while the cursor compares
  // numerically. Fourth table where this applies, and the failure is silent every time.
  it('orders the usage journal on the qualified position columns', async () => {
    const { adapters, warehouseCalls } = harness([JOURNAL_ROW]);

    await requireAdapter(adapters, 'microdollar_usage_journal').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain(
      'ORDER BY microdollar_usage_journal.most_significant_position,\n' +
        '  microdollar_usage_journal.least_significant_position'
    );
  });

  it('scopes each usage journal read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([JOURNAL_ROW]);
    const adapter = requireAdapter(adapters, 'microdollar_usage_journal');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
  });

  // The column went with the narrowing, and the journal is insert-only besides, so this
  // source has nothing to mark and must not claim otherwise.
  it('never marks a usage journal record as deleted', async () => {
    const { adapters } = harness([{ ...JOURNAL_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'microdollar_usage_journal').readPage?.(
      READ_PAGE_INPUT
    );

    expect(page?.records).toHaveLength(2);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('fails a usage journal page whose cursor column is unreadable', async () => {
    const { adapters } = harness([{ ...JOURNAL_ROW, least_significant_position: 'not-a-number' }]);

    await expect(
      requireAdapter(adapters, 'microdollar_usage_journal').readPage?.(READ_PAGE_INPUT)
    ).rejects.toThrow('least_significant_position');
  });

  const FINDING_ROW = {
    id: 'finding-1',
    repo_full_name: 'acme/private-api',
    package_name: 'lodash',
    manifest_path: 'package.json',
    title: 'Prototype pollution',
    description: 'A crafted payload can reach Object.prototype.',
    status: 'open',
    ignored_reason: null,
    ignored_by: null,
    fixed_at: null,
    dependabot_html_url: 'https://github.com/acme/private-api/security/dependabot/1',
    cwe_ids: '{CWE-1321}',
    cvss_score: '9.8',
    dependency_scope: 'runtime',
    analysis: { reachable: true },
    raw_data: { number: 1 },
  };

  it('emits every declared finding field, keyed by the finding', async () => {
    const { adapters } = harness([FINDING_ROW]);

    const page = await requireAdapter(adapters, 'security_findings').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    // Derived from one declaration, so the count is what stops a column being selected
    // and then quietly not emitted.
    expect(page?.records).toHaveLength(15);
    for (const record of page?.records ?? []) expect(record.id).toBe('finding-1');
    expect(byField.get('repo_full_name')).toBe('acme/private-api');
    expect(byField.get('title')).toBe('Prototype pollution');
    expect(byField.get('status')).toBe('open');
    expect(byField.get('analysis')).toBe(JSON.stringify(FINDING_ROW.analysis));
    expect(byField.get('raw_data')).toBe(JSON.stringify(FINDING_ROW.raw_data));
    expect(page?.nextCursor).toEqual({ key: ['finding-1'] });
  });

  // The owner columns are the scope and are never emitted: the subject already implies
  // them, and re-exporting them would put an organization's id in a personal file.
  it('never emits the finding owner columns as fields', async () => {
    const { adapters } = harness([{ ...FINDING_ROW, kilo_user_id: 'owner-user' }]);

    const page = await requireAdapter(adapters, 'security_findings').readPage?.(READ_PAGE_INPUT);
    const fields = page?.records.map(record => record.field) ?? [];

    expect(fields).not.toContain('kilo_user_id');
    expect(fields).not.toContain('organization_id');
  });

  // `cvss_score` is numeric(3,1). A driver may hand it back as a string or a number
  // depending on whether a type parser is registered, and reading only one of the two
  // would drop the score on the other.
  it.each([
    ['string', '9.8'],
    ['number', 9.8],
  ])('reads a %s cvss score as a number', async (_label, raw) => {
    const { adapters } = harness([{ ...FINDING_ROW, cvss_score: raw }]);

    const page = await requireAdapter(adapters, 'security_findings').readPage?.(READ_PAGE_INPUT);
    const score = page?.records.find(record => record.field === 'cvss_score')?.value;

    expect(score).toBe(9.8);
  });

  it('reads an unusable cvss score as absent rather than failing the export', async () => {
    const { adapters } = harness([{ ...FINDING_ROW, cvss_score: 'n/a' }]);

    const page = await requireAdapter(adapters, 'security_findings').readPage?.(READ_PAGE_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('cvss_score')).toBeNull();
    expect(byField.get('title')).toBe('Prototype pollution');
  });

  // `cwe_ids` is text[] in prod but reaches the warehouse flattened. Carried verbatim,
  // because splitting it would mean guessing at a serialisation nobody has confirmed.
  it('carries the cwe list verbatim', async () => {
    const { adapters } = harness([FINDING_ROW]);

    const page = await requireAdapter(adapters, 'security_findings').readPage?.(READ_PAGE_INPUT);

    expect(page?.records.find(record => record.field === 'cwe_ids')?.value).toBe('{CWE-1321}');
  });

  // Audit trail rather than attribution: returned so the person can see who dismissed a
  // finding, never used to decide whose finding it is.
  it('exports the dismisser without ever scoping on it', async () => {
    const { adapters, warehouseCalls } = harness([
      { ...FINDING_ROW, ignored_by: 'admin-user', ignored_reason: 'accepted risk' },
    ]);
    const adapter = requireAdapter(adapters, 'security_findings');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    for (const call of warehouseCalls) expect(call.text).not.toContain('ignored_by = $');
    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    const page = await adapter.readPage?.(READ_PAGE_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));
    expect(byField.get('ignored_by')).toBe('admin-user');
    expect(byField.get('ignored_reason')).toBe('accepted risk');
  });

  it('scopes each finding read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([FINDING_ROW]);
    const adapter = requireAdapter(adapters, 'security_findings');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, 100]);
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
    expect(warehouseCalls[1].values).toEqual(['org-1', null, 100]);
  });

  it('never marks a finding as deleted', async () => {
    const { adapters } = harness([{ ...FINDING_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'security_findings').readPage?.(READ_PAGE_INPUT);

    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  const EMBEDDING_ROW = {
    id: 'chunk-1',
    project_id: 'project-a',
    file_path: 'src/index.ts',
    git_branch: 'main',
  };

  it('emits the three embedding fields per chunk, keyed by the row that carried them', async () => {
    const { adapters } = harness([EMBEDDING_ROW]);

    const page = await requireAdapter(adapters, 'source_embeddings').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      { source: 'source_embeddings', id: 'chunk-1', field: 'project_id', value: 'project-a' },
      { source: 'source_embeddings', id: 'chunk-1', field: 'file_path', value: 'src/index.ts' },
      { source: 'source_embeddings', id: 'chunk-1', field: 'git_branch', value: 'main' },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['chunk-1'] });
  });

  // Both owner columns are notNull() on this table, so the two scopes overlap: an
  // organization's rows are simultaneously some individual's. Each read must still name
  // one column and not the other, so a personal lookup routes on kilo_user_id alone.
  it('scopes each embedding read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([EMBEDDING_ROW]);
    const adapter = requireAdapter(adapters, 'source_embeddings');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, 100]);
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
    expect(warehouseCalls[1].values).toEqual(['org-1', null, 100]);
  });

  // The cursor both warehouse indexes are built to serve, as (owner, id).
  it('pages the embeddings on id', async () => {
    const { adapters, warehouseCalls } = harness([EMBEDDING_ROW]);

    await requireAdapter(adapters, 'source_embeddings').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['chunk-1'] },
    });

    expect(warehouseCalls[0].text).toContain('($2::text IS NULL OR id > $2::text)');
    expect(warehouseCalls[0].text).toContain('ORDER BY id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', 'chunk-1', 100]);
  });

  it('never marks an embedding record as deleted', async () => {
    const { adapters } = harness([{ ...EMBEDDING_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'source_embeddings').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toHaveLength(3);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('reads a non-string embedding value as absent rather than failing the export', async () => {
    const { adapters } = harness([{ ...EMBEDDING_ROW, git_branch: 42 }]);

    const page = await requireAdapter(adapters, 'source_embeddings').readPage?.(READ_PAGE_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('git_branch')).toBeNull();
    expect(byField.get('file_path')).toBe('src/index.ts');
  });

  const INTEGRATION_ROW = {
    id: 'integration-1',
    platform: 'github',
    platform_account_login: 'acme',
    repositories: [{ full_name: 'acme/private-api' }],
  };

  it('emits the three integration fields, keyed by the integration', async () => {
    const { adapters } = harness([INTEGRATION_ROW]);

    const page = await requireAdapter(adapters, 'platform_integrations').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      {
        source: 'platform_integrations',
        id: 'integration-1',
        field: 'platform',
        value: 'github',
      },
      {
        source: 'platform_integrations',
        id: 'integration-1',
        field: 'platform_account_login',
        value: 'acme',
      },
      {
        source: 'platform_integrations',
        id: 'integration-1',
        field: 'repositories',
        value: JSON.stringify(INTEGRATION_ROW.repositories),
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['integration-1'] });
  });

  // The table holds 29 columns, including installation ids, permission and scope grants
  // and an auth-invalid reason. Only three are exported, and the query is what enforces
  // that: a field added here without a decision would ship on the next export.
  it('reads only the three declared integration columns', async () => {
    const { adapters, warehouseCalls } = harness([INTEGRATION_ROW]);

    await requireAdapter(adapters, 'platform_integrations').readPage?.(READ_PAGE_INPUT);

    for (const withheld of [
      'platform_installation_id',
      'permissions',
      'scopes',
      'metadata',
      'auth_invalid_reason',
      'created_by_user_id',
      'suspended_by',
      'kilo_requester_user_id',
    ]) {
      expect(warehouseCalls[0].text).not.toContain(withheld);
    }
  });

  // Measured across the whole table: every row carries exactly one of the two owners, with
  // none carrying both and none carrying neither. Each read still names one owner column
  // and not the other.
  it('scopes each integration read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([INTEGRATION_ROW]);
    const adapter = requireAdapter(adapters, 'platform_integrations');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, 100]);
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
    expect(warehouseCalls[1].values).toEqual(['org-1', null, 100]);
  });

  // The source does hold deleted rows, and this source carries the flag to mark them.
  it('returns a integration prod has deleted, without marking it', async () => {
    const { adapters } = harness([{ ...INTEGRATION_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'platform_integrations').readPage?.(
      READ_PAGE_INPUT
    );

    expect(page?.records).toHaveLength(3);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('reads a missing integration value as absent rather than failing the export', async () => {
    const { adapters } = harness([
      { ...INTEGRATION_ROW, platform_account_login: null, repositories: null },
    ]);

    const page = await requireAdapter(adapters, 'platform_integrations').readPage?.(
      READ_PAGE_INPUT
    );
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('platform_account_login')).toBeNull();
    expect(byField.get('repositories')).toBeNull();
    expect(byField.get('platform')).toBe('github');
  });

  const COUNTRY_ROW = { cursor_owner: 'org-9', geoip_country_code: 'NL' };

  it('emits the country and nothing else', async () => {
    const { adapters } = harness([COUNTRY_ROW]);

    const page = await requireAdapter(adapters, 'external_usage_daily').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      { source: 'external_usage_daily', id: 'NL', field: 'geoip_country_code', value: 'NL' },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['org-9', 'NL'] });
  });

  // The row has no key of its own: all three columns together are what makes it distinct,
  // which is why the load carries DISTINCT. The scope pins one, so the cursor is the other
  // two. The previous cursor on this table, (kilo_user_id, usage_date), was never unique.
  it('pages a country row on both columns the scope did not pin', async () => {
    const { adapters, warehouseCalls } = harness([COUNTRY_ROW]);

    await requireAdapter(adapters, 'external_usage_daily').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['org-9', 'NL'] },
    });

    expect(warehouseCalls[0].text).toContain(
      "(COALESCE(organization_id, '-'), COALESCE(geoip_country_code, '-')) > ($2::text, $3::text)"
    );
    expect(warehouseCalls[0].text).not.toContain('usage_date');
    expect(warehouseCalls[0].values).toEqual(['owner-user', 'org-9', 'NL', 100]);
  });

  // A NULL inside a tuple comparison yields NULL rather than false, so an uncoalesced
  // cursor would drop exactly the rows the sentinel exists to keep. The sentinel is a
  // cursor device and never reaches a record.
  it('substitutes the sentinel in the cursor only', async () => {
    const { adapters } = harness([{ cursor_owner: null, geoip_country_code: 'NL' }]);

    const page = await requireAdapter(adapters, 'external_usage_daily').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.nextCursor).toEqual({ key: ['-', 'NL'] });
    expect(page?.records).toEqual([
      { source: 'external_usage_daily', id: 'NL', field: 'geoip_country_code', value: 'NL' },
    ]);
  });

  it('scopes each country read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([COUNTRY_ROW]);
    const adapter = requireAdapter(adapters, 'external_usage_daily');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].values[0]).toBe('owner-user');
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1].values[0]).toBe('org-1');
  });

  it('never marks a country row as deleted', async () => {
    const { adapters } = harness([{ ...COUNTRY_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'external_usage_daily').readPage?.(READ_PAGE_INPUT);

    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  const CODE_REVIEW_ROW = {
    payload_id: 'review-1',
    repo_full_name: 'acme/private-api',
    pr_url: 'https://github.com/acme/private-api/pull/7',
    pr_title: 'Tighten the auth guard',
    base_ref: 'main',
    previous_summary_body: 'An earlier summary.',
    most_significant_position: '11',
    least_significant_position: '2',
  };

  it('keys a code review journal row on the position pair, not the review id', async () => {
    const { adapters } = harness([CODE_REVIEW_ROW]);

    const page = await requireAdapter(adapters, 'cloud_agent_code_reviews').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    const byField = new Map(page?.records.map(record => [record.field, record.value]));
    expect(byField.get('payload_id')).toBe('review-1');
    expect(byField.get('repo_full_name')).toBe('acme/private-api');
    expect(byField.get('pr_title')).toBe('Tighten the auth guard');
    expect(byField.get('base_ref')).toBe('main');
    expect(byField.get('previous_summary_body')).toBe('An earlier summary.');
    expect(page?.records.every(record => record.id === '11.2')).toBe(true);
    expect(page?.nextCursor).toEqual({ key: ['11', '2'] });
  });

  it('distinguishes code review journal rows sharing a most-significant position', async () => {
    const { adapters } = harness([
      CODE_REVIEW_ROW,
      { ...CODE_REVIEW_ROW, least_significant_position: '3' },
    ]);

    const page = await requireAdapter(adapters, 'cloud_agent_code_reviews').readPage?.(
      READ_PAGE_INPUT
    );
    const payloadIds = page?.records.filter(record => record.field === 'payload_id');

    expect(payloadIds?.map(record => record.id)).toEqual(['11.2', '11.3']);
  });

  // A keyset on payload_id would skip the rest of a review at any page boundary inside
  // one, which is the defect cli_sessions and system_prompt_prefix were both fixed for.
  it('pages code reviews on the position pair and never on payload_id', async () => {
    const { adapters, warehouseCalls } = harness([CODE_REVIEW_ROW]);

    await requireAdapter(adapters, 'cloud_agent_code_reviews').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['11', '2'] },
    });

    expect(warehouseCalls[0].text).toContain(
      '(most_significant_position, least_significant_position) > ($2::bigint, $3::bigint)'
    );
    expect(warehouseCalls[0].text).not.toContain('payload_id >');
    expect(warehouseCalls[0].values).toEqual(['owner-user', '11', '2', 100]);
  });

  // Both positions are bigints selected through a text cast under their own names, so a
  // bare name in the ORDER BY would sort the page as text while the cursor compares
  // numerically. Fifth table where this applies, and the failure is silent every time.
  it('orders code reviews on the qualified position columns', async () => {
    const { adapters, warehouseCalls } = harness([CODE_REVIEW_ROW]);

    await requireAdapter(adapters, 'cloud_agent_code_reviews').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain(
      'ORDER BY cloud_agent_code_reviews.most_significant_position,\n' +
        '  cloud_agent_code_reviews.least_significant_position'
    );
  });

  it('scopes each code review read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([CODE_REVIEW_ROW]);
    const adapter = requireAdapter(adapters, 'cloud_agent_code_reviews');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
  });

  // The journal envelope went with the narrowing, so this source can say nothing about
  // deletion and must not imply otherwise.
  it('never marks a code review as deleted', async () => {
    const { adapters } = harness([{ ...CODE_REVIEW_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'cloud_agent_code_reviews').readPage?.(
      READ_PAGE_INPUT
    );

    expect(page?.records).toHaveLength(6);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('fails a code review page whose cursor column is unreadable', async () => {
    const { adapters } = harness([
      { ...CODE_REVIEW_ROW, most_significant_position: 'not-a-number' },
    ]);

    await expect(
      requireAdapter(adapters, 'cloud_agent_code_reviews').readPage?.(READ_PAGE_INPUT)
    ).rejects.toThrow('most_significant_position');
  });

  const AUTH_PROVIDER_ROW = {
    provider: 'google',
    provider_account_id: '110581',
    email: 'person@example.com',
    display_name: 'Example Person',
    avatar_url: 'https://example.test/a.png',
    hosted_domain: 'example.com',
    created_at: '2026-03-04T09:15:00.000Z',
  };

  it('emits every field of a linked account, keyed by the provider pair', async () => {
    const { adapters } = harness([AUTH_PROVIDER_ROW]);

    const page = await requireAdapter(adapters, 'user_auth_provider').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      { source: 'user_auth_provider', field: 'email', value: 'person@example.com' },
      { source: 'user_auth_provider', field: 'display_name', value: 'Example Person' },
      { source: 'user_auth_provider', field: 'avatar_url', value: 'https://example.test/a.png' },
      { source: 'user_auth_provider', field: 'hosted_domain', value: 'example.com' },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['google', '110581'] });
  });

  it('returns every linked account and names neither the provider nor its account id', async () => {
    const { adapters } = harness([
      AUTH_PROVIDER_ROW,
      { ...AUTH_PROVIDER_ROW, provider: 'github', provider_account_id: '4821' },
    ]);

    const page = await requireAdapter(adapters, 'user_auth_provider').readPage?.(READ_PAGE_INPUT);
    const fields = page?.records.map(record => record.field) ?? [];

    expect(page?.records).toHaveLength(8);
    expect(fields).not.toContain('provider');
    expect(fields).not.toContain('provider_account_id');
  });

  // `kilo_user_id` repeats once per linked account, so it cannot page. The cursor is the
  // primary key pair, and it has to travel as both bind parameters or the second page
  // restarts at the first.
  it('pages on the provider pair rather than the owner', async () => {
    const { adapters, warehouseCalls } = harness([AUTH_PROVIDER_ROW]);

    await requireAdapter(adapters, 'user_auth_provider').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['google', '110581'] },
    });

    expect(warehouseCalls[0].text).toContain(
      '(provider, provider_account_id) > ($2::text, $3::text)'
    );
    expect(warehouseCalls[0].text).toContain('ORDER BY provider, provider_account_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', 'google', '110581', 100]);
  });

  // Same statement as `enrichment_data`: the table has no organization column, so an
  // empty page would claim no accounts are linked when the question never applied.
  it('refuses an organization read of linked accounts rather than returning nothing', async () => {
    const { adapters } = harness([AUTH_PROVIDER_ROW]);

    await expect(
      requireAdapter(adapters, 'user_auth_provider').readPage?.(ORG_READ_PAGE_INPUT)
    ).rejects.toThrow('no organization scope');
  });

  it('scopes the linked-account read to the person who signed in', async () => {
    const { adapters, warehouseCalls } = harness([AUTH_PROVIDER_ROW]);

    await requireAdapter(adapters, 'user_auth_provider').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, null, 100]);
  });

  // The source does hold deleted rows, and this source carries the flag to mark them.
  it('returns a linked account prod has deleted, without marking it', async () => {
    const { adapters } = harness([{ ...AUTH_PROVIDER_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'user_auth_provider').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toHaveLength(4);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('reads a missing linked-account value as absent rather than failing the export', async () => {
    const { adapters } = harness([
      { ...AUTH_PROVIDER_ROW, hosted_domain: null, display_name: null },
    ]);

    const page = await requireAdapter(adapters, 'user_auth_provider').readPage?.(READ_PAGE_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('hosted_domain')).toBeNull();
    expect(byField.get('display_name')).toBeNull();
    expect(byField.get('email')).toBe('person@example.com');
  });

  // The cursor half of the row, unlike every other column, is read strictly: a page that
  // could not say where it ended would restart the source and repeat rows forever.
  it('fails a linked-account page that cannot say where it ended', async () => {
    const { adapters } = harness([{ ...AUTH_PROVIDER_ROW, provider_account_id: null }]);

    await expect(
      requireAdapter(adapters, 'user_auth_provider').readPage?.(READ_PAGE_INPUT)
    ).rejects.toThrow('provider_account_id');
  });

  it('emits the audience email as the only field it holds', async () => {
    const { adapters } = harness([{ email: 'marketing@example.com' }]);

    const page = await requireAdapter(adapters, 'audiences').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toEqual([
      { source: 'audiences', field: 'email', value: 'marketing@example.com' },
    ]);
  });

  // `kilo_user_id` is unique across the table, so scoping already selects at most
  // one row and there is nothing left to page. A cursor here would page on the same column
  // the WHERE clause has already pinned.
  it('reads the audience row without a cursor and never asks for a second page', async () => {
    const { adapters, warehouseCalls } = harness([{ email: 'marketing@example.com' }]);

    const page = await requireAdapter(adapters, 'audiences').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    // No keyset predicate: nothing is compared against a prior page's key.
    expect(warehouseCalls[0].text).not.toContain('>');
    // Ordered anyway, so the bound limit truncates deterministically rather than
    // arbitrarily if the table ever stopped being one row per user.
    expect(warehouseCalls[0].text).toContain('ORDER BY email');
    expect(warehouseCalls[0].values).toEqual(['owner-user', 100]);
    expect(page?.nextCursor).toBeNull();
  });

  // No organization column exists on this table, so an empty page would answer a question
  // the source cannot be asked. Same treatment as `enrichment_data`.
  it('refuses an organization read of audiences rather than returning nothing', async () => {
    const { adapters } = harness([{ email: 'marketing@example.com' }]);

    await expect(
      requireAdapter(adapters, 'audiences').readPage?.(ORG_READ_PAGE_INPUT)
    ).rejects.toThrow('no organization scope');
  });

  // A dbt model with no CDC column, so this source can say nothing about deletion.
  it('never marks an audience record as deleted', async () => {
    const { adapters } = harness([{ email: 'marketing@example.com', _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'audiences').readPage?.(READ_PAGE_INPUT);

    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('reads a missing audience email as absent rather than failing the export', async () => {
    const { adapters } = harness([{ email: null }]);

    const page = await requireAdapter(adapters, 'audiences').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toEqual([{ source: 'audiences', field: 'email', value: null }]);
  });

  const IMPACT_ADVOCATE_PARTICIPANT_ROW = {
    id: 'participant-canary-1',
    program_key: 'kiloclaw',
    advocate_id: 'advocate-canary-1',
    advocate_account_id: 'account-canary-1',
    opaque_referral_identifier: 'referral-canary-opaque',
    contact_email: 'canary-participant@example.test',
    locale: 'en-US',
    country_code: 'US',
    registration_state: 'registered',
    last_error_code: 'canary_error',
    last_error_message: 'canary error message',
    created_at: '2026-03-04T09:15:00.000Z',
  };

  it('emits every stored participant field keyed by the participant id', async () => {
    const { adapters } = harness([IMPACT_ADVOCATE_PARTICIPANT_ROW]);

    const page = await requireAdapter(adapters, 'impact_advocate_participants').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      {
        source: 'impact_advocate_participants',
        id: 'participant-canary-1',
        field: 'program_key',
        value: 'kiloclaw',
      },
      {
        source: 'impact_advocate_participants',
        id: 'participant-canary-1',
        field: 'advocate_id',
        value: 'advocate-canary-1',
      },
      {
        source: 'impact_advocate_participants',
        id: 'participant-canary-1',
        field: 'advocate_account_id',
        value: 'account-canary-1',
      },
      {
        source: 'impact_advocate_participants',
        id: 'participant-canary-1',
        field: 'opaque_referral_identifier',
        value: 'referral-canary-opaque',
      },
      {
        source: 'impact_advocate_participants',
        id: 'participant-canary-1',
        field: 'contact_email',
        value: 'canary-participant@example.test',
      },
      {
        source: 'impact_advocate_participants',
        id: 'participant-canary-1',
        field: 'locale',
        value: 'en-US',
      },
      {
        source: 'impact_advocate_participants',
        id: 'participant-canary-1',
        field: 'country_code',
        value: 'US',
      },
      {
        source: 'impact_advocate_participants',
        id: 'participant-canary-1',
        field: 'registration_state',
        value: 'registered',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['participant-canary-1'] });
  });

  it('scopes the participant read to the user and pages by id', async () => {
    const { adapters, warehouseCalls } = harness([IMPACT_ADVOCATE_PARTICIPANT_ROW]);

    await requireAdapter(adapters, 'impact_advocate_participants').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['participant-canary-0'] },
    });

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).toContain('AND ($2::text IS NULL OR id > $2::text)');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', 'participant-canary-0', 100]);
  });

  it('refuses an organization read of participant data rather than returning nothing', async () => {
    const { adapters } = harness([IMPACT_ADVOCATE_PARTICIPANT_ROW]);

    await expect(
      requireAdapter(adapters, 'impact_advocate_participants').readPage?.(ORG_READ_PAGE_INPUT)
    ).rejects.toThrow('no organization scope');
  });

  const IMPACT_ADVOCATE_REWARD_REDEMPTION_ROW = {
    id: 'redemption-canary-1',
    reward_id: 'reward-canary-1',
    state: 'retrying',
    impact_reward_id: 'impact-reward-canary-1',
    request_payload: {
      lookup: { accountId: 'owner-user', userId: 'canary-beneficiary@example.test' },
    },
    lookup_response_payload: { status: 'found', email: 'canary-beneficiary@example.test' },
    redeem_response_payload: { status: 'redeemed' },
    response_status_code: 503,
    dedupe_key: 'canary-dedupe-key',
    attempt_count: 2,
    next_retry_at: '2026-03-05T09:15:00.000Z',
    redeemed_at: null,
    created_at: '2026-03-04T09:15:00.000Z',
    updated_at: '2026-03-04T09:20:00.000Z',
  };

  it('emits every declared reward redemption field keyed by the redemption id', async () => {
    const { adapters } = harness([IMPACT_ADVOCATE_REWARD_REDEMPTION_ROW]);

    const page = await requireAdapter(adapters, 'impact_advocate_reward_redemptions').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      {
        source: 'impact_advocate_reward_redemptions',
        id: 'redemption-canary-1',
        field: 'reward_id',
        value: 'reward-canary-1',
      },
      {
        source: 'impact_advocate_reward_redemptions',
        id: 'redemption-canary-1',
        field: 'state',
        value: 'retrying',
      },
      {
        source: 'impact_advocate_reward_redemptions',
        id: 'redemption-canary-1',
        field: 'impact_reward_id',
        value: 'impact-reward-canary-1',
      },
      {
        source: 'impact_advocate_reward_redemptions',
        id: 'redemption-canary-1',
        field: 'request_payload',
        value: JSON.stringify({
          lookup: { accountId: 'owner-user', userId: 'canary-beneficiary@example.test' },
        }),
      },
      {
        source: 'impact_advocate_reward_redemptions',
        id: 'redemption-canary-1',
        field: 'lookup_response_payload',
        value: JSON.stringify({ status: 'found', email: 'canary-beneficiary@example.test' }),
      },
      {
        source: 'impact_advocate_reward_redemptions',
        id: 'redemption-canary-1',
        field: 'redeem_response_payload',
        value: JSON.stringify({ status: 'redeemed' }),
      },
      {
        source: 'impact_advocate_reward_redemptions',
        id: 'redemption-canary-1',
        field: 'response_status_code',
        value: '503',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['redemption-canary-1'] });
  });

  it('scopes the reward redemption read to the user and pages by id', async () => {
    const { adapters, warehouseCalls } = harness([IMPACT_ADVOCATE_REWARD_REDEMPTION_ROW]);

    await requireAdapter(adapters, 'impact_advocate_reward_redemptions').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['redemption-canary-0'] },
    });

    expect(warehouseCalls[0].text).toContain('WHERE beneficiary_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('kilo_user_id');
    expect(warehouseCalls[0].text).toContain('AND ($2::text IS NULL OR id > $2::text)');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', 'redemption-canary-0', 100]);
  });

  it('refuses an organization read of reward redemption data rather than returning nothing', async () => {
    const { adapters } = harness([IMPACT_ADVOCATE_REWARD_REDEMPTION_ROW]);

    await expect(
      requireAdapter(adapters, 'impact_advocate_reward_redemptions').readPage?.(ORG_READ_PAGE_INPUT)
    ).rejects.toThrow('no organization scope');
  });

  it('registers reward redemptions as user-only with no organization query', () => {
    expect(USER_ONLY_SOURCES.has('impact_advocate_reward_redemptions')).toBe(true);
    const orgTables = Object.values(sourceQueryDefinitions)
      .filter(definition => definition.scope === 'organization_id = $1')
      .map(definition => definition.table);
    expect(orgTables).not.toContain('impact_advocate_reward_redemptions');
  });

  it('requires the reward redemption owner column when probing availability', () => {
    const userRequirements = new Map(
      warehouseRequirements(harness().adapters, 'user').map(item => [
        item.table,
        item.requiredColumns,
      ])
    );
    expect(userRequirements.get('impact_advocate_reward_redemptions')).toEqual(
      expect.arrayContaining(['beneficiary_user_id', 'id'])
    );
    const organizationRequirements = new Map(
      warehouseRequirements(harness().adapters, 'organization').map(item => [
        item.table,
        item.requiredColumns,
      ])
    );
    expect(organizationRequirements.get('impact_advocate_reward_redemptions')).not.toContain(
      'beneficiary_user_id'
    );
    // The owner column belongs to the probe metadata, not the selected fields: export
    // rows still key on `id` and never expose the beneficiary's user id.
    expect(WAREHOUSE_SOURCE_COLUMNS.impact_advocate_reward_redemptions).not.toContain(
      'beneficiary_user_id'
    );
    expect(WAREHOUSE_SOURCE_COLUMNS.impact_advocate_reward_redemptions).toEqual(
      expect.arrayContaining(['id', 'reward_id', 'state'])
    );
  });

  const IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_ROW = {
    id: 'attempt-canary-1',
    program_key: 'kilo_pass',
    participant_id: 'participant-canary-1',
    dedupe_key: 'canary-dedupe-key',
    opaque_cookie_value: 'canary-tracking-cookie',
    cookie_value_length: 21,
    delivery_state: 'succeeded',
    request_payload: {
      email: 'canary-attempt@example.test',
      cookies: 'canary-tracking-cookie',
    },
    response_payload: { status: 'registered', email: 'canary-attempt@example.test' },
    response_status_code: 200,
    attempt_count: 1,
    next_retry_at: null,
    claimed_at: '2026-03-04T09:15:00.000Z',
    created_at: '2026-03-04T09:15:00.000Z',
    updated_at: '2026-03-04T09:16:00.000Z',
  };

  it('emits user-relevant registration attempt fields and omits bookkeeping', async () => {
    const { adapters } = harness([IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_ROW]);

    const page = await requireAdapter(adapters, 'impact_advocate_registration_attempts').readPage?.(
      {
        ...READ_PAGE_INPUT,
        limit: 1,
      }
    );

    expect(page?.records).toEqual([
      {
        source: 'impact_advocate_registration_attempts',
        id: 'attempt-canary-1',
        field: 'program_key',
        value: 'kilo_pass',
      },
      {
        source: 'impact_advocate_registration_attempts',
        id: 'attempt-canary-1',
        field: 'participant_id',
        value: 'participant-canary-1',
      },
      {
        source: 'impact_advocate_registration_attempts',
        id: 'attempt-canary-1',
        field: 'opaque_cookie_value',
        value: 'canary-tracking-cookie',
      },
      {
        source: 'impact_advocate_registration_attempts',
        id: 'attempt-canary-1',
        field: 'delivery_state',
        value: 'succeeded',
      },
      {
        source: 'impact_advocate_registration_attempts',
        id: 'attempt-canary-1',
        field: 'request_payload',
        value: JSON.stringify(IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_ROW.request_payload),
      },
      {
        source: 'impact_advocate_registration_attempts',
        id: 'attempt-canary-1',
        field: 'response_payload',
        value: JSON.stringify(IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_ROW.response_payload),
      },
      {
        source: 'impact_advocate_registration_attempts',
        id: 'attempt-canary-1',
        field: 'response_status_code',
        value: '200',
      },
    ]);
    const fields = page?.records.map(record => record.field);
    for (const omitted of [
      'dedupe_key',
      'cookie_value_length',
      'attempt_count',
      'next_retry_at',
      'claimed_at',
      'created_at',
      'updated_at',
    ]) {
      expect(fields).not.toContain(omitted);
    }
    expect(page?.nextCursor).toEqual({ key: ['attempt-canary-1'] });
  });

  it('scopes registration attempts through the parent participant and pages by id text', async () => {
    const { adapters, warehouseCalls } = harness([IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_ROW]);

    await requireAdapter(adapters, 'impact_advocate_registration_attempts').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['attempt-canary-0'] },
    });

    expect(warehouseCalls[0].text).toContain(
      'WHERE participant_id IN (SELECT id FROM impact_advocate_participants WHERE kilo_user_id = $1)'
    );
    expect(warehouseCalls[0].text).toContain('AND ($2::text IS NULL OR id::text > $2::text)');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', 'attempt-canary-0', 100]);
  });

  it('refuses an organization read of registration attempt data rather than returning nothing', async () => {
    const { adapters } = harness([IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_ROW]);

    await expect(
      requireAdapter(adapters, 'impact_advocate_registration_attempts').readPage?.(
        ORG_READ_PAGE_INPUT
      )
    ).rejects.toThrow('no organization scope');
  });

  it('registers registration attempts as user-only with a participant probe dependency', () => {
    const { adapters } = harness();
    expect(USER_ONLY_SOURCES.has('impact_advocate_registration_attempts')).toBe(true);
    const orgTables = Object.values(sourceQueryDefinitions)
      .filter(definition => definition.scope === 'organization_id = $1')
      .map(definition => definition.table);
    expect(orgTables).not.toContain('impact_advocate_registration_attempts');

    const requirements = new Map(
      warehouseRequirements(adapters, 'user').map(item => [item.table, item])
    );
    expect(requirements.get('impact_advocate_registration_attempts')?.requiredColumns).toEqual(
      expect.arrayContaining(['id', 'program_key', 'participant_id', 'response_status_code'])
    );
    expect(requirements.get('impact_advocate_registration_attempts')?.dependencies).toEqual([
      { table: 'impact_advocate_participants', requiredColumns: ['id', 'kilo_user_id'] },
    ]);
    const organizationRequirements = new Map(
      warehouseRequirements(adapters, 'organization').map(item => [item.table, item])
    );
    expect(
      organizationRequirements.get('impact_advocate_registration_attempts')?.requiredColumns
    ).not.toContain('kilo_user_id');
  });

  const ORB_ROW = {
    id: 'orb-cus-1',
    additional_emails: ['billing@example.com'],
    billing_address: { line1: '1 Example Street', country: 'NL' },
    email: 'person@example.com',
    name: 'A Person',
    corp_tax_id: { value: 'NL1234' },
    shipping_address: null,
  };

  it('emits every declared orb field, keyed by the orb customer', async () => {
    const { adapters } = harness([ORB_ROW]);

    const page = await requireAdapter(adapters, 'orb_customer').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(page?.records).toHaveLength(6);
    for (const record of page?.records ?? []) expect(record.id).toBe('orb-cus-1');
    expect(byField.get('email')).toBe('person@example.com');
    expect(byField.get('name')).toBe('A Person');
    expect(byField.get('billing_address')).toBe(JSON.stringify(ORB_ROW.billing_address));
    expect(byField.get('additional_emails')).toBe(JSON.stringify(ORB_ROW.additional_emails));
    expect(byField.get('corp_tax_id')).toBe(JSON.stringify(ORB_ROW.corp_tax_id));
    expect(byField.get('shipping_address')).toBeNull();
    expect(page?.nextCursor).toEqual({ key: ['orb-cus-1'] });
  });

  // The association is derived: Orb has no owner column, and `kilo_user_id` is produced by
  // the load matching `external_customer_id` to a Kilo user. The scope must still be the
  // derived column, since that is what the match resolved to.
  it('scopes the orb read on the derived user column', async () => {
    const { adapters, warehouseCalls } = harness([ORB_ROW]);

    await requireAdapter(adapters, 'orb_customer').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('WHERE external_customer_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, 100]);
  });

  // Orb has no notion of a Kilo organization, so an empty page would answer a question the
  // source cannot be asked.
  it('refuses an organization read of orb customers rather than returning nothing', async () => {
    const { adapters } = harness([ORB_ROW]);

    await expect(
      requireAdapter(adapters, 'orb_customer').readPage?.(ORG_READ_PAGE_INPUT)
    ).rejects.toThrow('no organization scope');
  });

  it('returns a orb customer prod has deleted, without marking it', async () => {
    const { adapters } = harness([{ ...ORB_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'orb_customer').readPage?.(READ_PAGE_INPUT);

    expect(page?.records).toHaveLength(6);
    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  const USAGE_ENRICHED_ROW = {
    id: 'usage-1',
    project_id: 'project-a',
    vercel_ip_city_id: '2759794',
    vercel_ip_country_id: 528,
    vercel_ip_latitude: '52.3676',
    vercel_ip_longitude: 4.9041,
  };

  it('emits the five enriched usage fields, keyed by the usage row', async () => {
    const { adapters } = harness([USAGE_ENRICHED_ROW]);

    const page = await requireAdapter(adapters, 'int_microdollar_usage_enriched').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(page?.records).toHaveLength(5);
    for (const record of page?.records ?? []) expect(record.id).toBe('usage-1');
    expect(byField.get('project_id')).toBe('project-a');
    expect(page?.nextCursor).toEqual({ key: ['usage-1'] });
  });

  // Every numeric column here arrives as a string or a number depending on the driver's
  // type parsers: bigint is commonly returned as text to protect precision, double
  // precision as a number. Reading only one form would drop coordinates on the other.
  it.each([
    ['vercel_ip_city_id', 2759794],
    ['vercel_ip_country_id', 528],
    ['vercel_ip_latitude', 52.3676],
    ['vercel_ip_longitude', 4.9041],
  ])('reads %s as a number whichever form the driver returns', async (field, expected) => {
    const { adapters } = harness([USAGE_ENRICHED_ROW]);

    const page = await requireAdapter(adapters, 'int_microdollar_usage_enriched').readPage?.(
      READ_PAGE_INPUT
    );

    expect(page?.records.find(record => record.field === field)?.value).toBe(expected);
  });

  it('scopes each enriched usage read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([USAGE_ENRICHED_ROW]);
    const adapter = requireAdapter(adapters, 'int_microdollar_usage_enriched');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, 100]);
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1].text).not.toContain('kilo_user_id');
    expect(warehouseCalls[1].values).toEqual(['org-1', null, 100]);
  });

  // A dbt model with no CDC column, so this source can say nothing about deletion.
  it('never marks an enriched usage record as deleted', async () => {
    const { adapters } = harness([{ ...USAGE_ENRICHED_ROW, _snowflake_deleted: true }]);

    const page = await requireAdapter(adapters, 'int_microdollar_usage_enriched').readPage?.(
      READ_PAGE_INPUT
    );

    for (const record of page?.records ?? []) expect(record).not.toHaveProperty('softDeleted');
  });

  it('reads an unusable coordinate as absent rather than failing the export', async () => {
    const { adapters } = harness([
      { ...USAGE_ENRICHED_ROW, vercel_ip_latitude: null, vercel_ip_longitude: 'n/a' },
    ]);

    const page = await requireAdapter(adapters, 'int_microdollar_usage_enriched').readPage?.(
      READ_PAGE_INPUT
    );
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('vercel_ip_latitude')).toBeNull();
    expect(byField.get('vercel_ip_longitude')).toBeNull();
    expect(byField.get('project_id')).toBe('project-a');
  });
});

describe('microdollar usage hourly', () => {
  // The coalesced key columns are SELECTed as well as ordered on, which SELECT DISTINCT
  // requires, so a row carries both the raw values and the cursor values. Depending on the
  // active pg type parser, bigint columns arrive as bigint, number, or text.
  const HOURLY_ROW = {
    cursor_owner: 'org-9',
    project_id: 'project-a',
    vercel_ip_country_id: 528,
    vercel_ip_country: 'NL',
    key_0: 'org-9',
    key_1: 'project-a',
    key_2: 528,
    key_3: 'NL',
  };

  it('emits the three requested fields and neither owner', async () => {
    const { adapters } = harness([HOURLY_ROW]);

    const page = await requireAdapter(adapters, 'microdollar_usage_hourly').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    const fields = page?.records.map(record => record.field) ?? [];

    expect(fields).toEqual(['project_id', 'vercel_ip_country_id', 'vercel_ip_country']);
    expect(fields).not.toContain('kilo_user_id');
    expect(fields).not.toContain('organization_id');
  });

  // The load still holds the wider row, so the five requested columns repeat underneath.
  // Without DISTINCT the projected tuple is not unique and a page boundary landing inside
  // a run of them skips the rest, which is the defect this file has fixed four times.
  it('deduplicates in the query, since the load does not', async () => {
    const { adapters, warehouseCalls } = harness([HOURLY_ROW]);

    await requireAdapter(adapters, 'microdollar_usage_hourly').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text.startsWith('SELECT DISTINCT ')).toBe(true);
  });

  // The scope pins one owner, so the cursor is the other four columns.
  it('pages on every column the scope did not pin', async () => {
    const { adapters, warehouseCalls } = harness([HOURLY_ROW]);

    const page = await requireAdapter(adapters, 'microdollar_usage_hourly').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.nextCursor).toEqual({ key: ['org-9', 'project-a', '528', 'NL'] });
    expect(warehouseCalls[0].values).toEqual(['owner-user', null, null, null, null, 1]);
  });

  // Two things at once. The indexes are expression indexes over these exact COALESCE
  // forms, so the query must match them character for character or it cannot use either.
  // And Postgres rejects an ORDER BY expression absent from the select list of a DISTINCT
  // query, so the same expressions have to be selected — verified against the database,
  // since a text-only assertion cannot see a planner error.
  it('matches the expression indexes and selects what it orders by', async () => {
    const { adapters, warehouseCalls } = harness([HOURLY_ROW]);

    await requireAdapter(adapters, 'microdollar_usage_hourly').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['org-9', 'project-a', '528', 'NL'] },
    });

    expect(warehouseCalls[0].text).toContain('COALESCE(vercel_ip_country_id, -1)');
    expect(warehouseCalls[0].text).toContain("COALESCE(project_id, '-')");
    expect(warehouseCalls[0].text).toContain("COALESCE(vercel_ip_country, '-')");
    expect(warehouseCalls[0].text).toContain('$4::bigint');
    // Every ORDER BY expression appears in the select list, which SELECT DISTINCT requires.
    const selectList = warehouseCalls[0].text.slice(0, warehouseCalls[0].text.indexOf('\nFROM'));
    for (const expr of [
      "COALESCE(organization_id, '-')",
      "COALESCE(project_id, '-')",
      'COALESCE(vercel_ip_country_id, -1)',
      "COALESCE(vercel_ip_country, '-')",
    ]) {
      expect(selectList).toContain(expr);
    }
    expect(warehouseCalls[0].values).toEqual([
      'owner-user',
      'org-9',
      'project-a',
      '528',
      'NL',
      100,
    ]);
  });

  it('substitutes the sentinel in the cursor only', async () => {
    const { adapters } = harness([
      { ...HOURLY_ROW, project_id: null, cursor_owner: null, key_0: '-', key_1: '-' },
    ]);

    const page = await requireAdapter(adapters, 'microdollar_usage_hourly').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(page?.nextCursor).toEqual({ key: ['-', '-', '528', 'NL'] });
    expect(byField.get('project_id')).toBeNull();
  });

  // The numeric column takes the numeric sentinel, or the cursor would hand back a value
  // the WHERE clause cannot compare against a bigint.
  it('substitutes the numeric sentinel for an absent country id', async () => {
    const { adapters } = harness([{ ...HOURLY_ROW, vercel_ip_country_id: null, key_2: -1 }]);

    const page = await requireAdapter(adapters, 'microdollar_usage_hourly').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.nextCursor).toEqual({ key: ['org-9', 'project-a', '-1', 'NL'] });
  });

  it('normalizes bigint values returned by the shared pg type parser', async () => {
    const { adapters } = harness([
      {
        ...HOURLY_ROW,
        vercel_ip_country_id: 16n,
        key_2: 16n,
      },
    ]);

    const page = await requireAdapter(adapters, 'microdollar_usage_hourly').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(byField.get('vercel_ip_country_id')).toBe('16');
    expect(page?.nextCursor).toEqual({ key: ['org-9', 'project-a', '16', 'NL'] });
  });

  it('normalizes the bigint null sentinel returned by the shared pg type parser', async () => {
    const { adapters } = harness([
      {
        ...HOURLY_ROW,
        vercel_ip_country_id: null,
        key_2: -1n,
      },
    ]);

    const page = await requireAdapter(adapters, 'microdollar_usage_hourly').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.nextCursor).toEqual({ key: ['org-9', 'project-a', '-1', 'NL'] });
  });

  it('scopes each read to one owner column and never both', async () => {
    const { adapters, warehouseCalls } = harness([HOURLY_ROW]);
    const adapter = requireAdapter(adapters, 'microdollar_usage_hourly');

    await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
  });
});

describe('usage daily', () => {
  const USAGE_DAILY_ROW = { cursor_owner: 'org-9', country_code: 'NL' };

  it('emits the country and neither owner', async () => {
    const { adapters } = harness([USAGE_DAILY_ROW]);

    const page = await requireAdapter(adapters, 'usage_daily').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.records).toEqual([
      { source: 'usage_daily', id: 'NL', field: 'country_code', value: 'NL' },
    ]);
  });

  // Both warehouse indexes are expression indexes over these exact COALESCE forms, in this
  // order, so comparing the raw columns would scan instead of seeking.
  it('matches the expression indexes the warehouse built', async () => {
    const { adapters, warehouseCalls } = harness([USAGE_DAILY_ROW]);

    await requireAdapter(adapters, 'usage_daily').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text).toContain(
      "(COALESCE(organization_id, '-'), COALESCE(country_code, '-')) > ($2::text, $3::text)"
    );
    expect(warehouseCalls[0].text).toContain(
      "ORDER BY COALESCE(organization_id, '-'), COALESCE(country_code, '-')"
    );
  });

  // The load has already deduplicated this table, so the grain is unique without our help.
  // Its sibling microdollar_usage_hourly has not, and carries its own DISTINCT.
  it('does not deduplicate, the load having done it', async () => {
    const { adapters, warehouseCalls } = harness([USAGE_DAILY_ROW]);

    await requireAdapter(adapters, 'usage_daily').readPage?.(READ_PAGE_INPUT);

    expect(warehouseCalls[0].text.startsWith('SELECT DISTINCT')).toBe(false);
  });

  it('pages on both columns the scope did not pin', async () => {
    const { adapters, warehouseCalls } = harness([USAGE_DAILY_ROW]);

    const page = await requireAdapter(adapters, 'usage_daily').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });
    await requireAdapter(adapters, 'usage_daily').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['org-9', 'NL'] },
    });

    expect(page?.nextCursor).toEqual({ key: ['org-9', 'NL'] });
    expect(warehouseCalls[1].values).toEqual(['owner-user', 'org-9', 'NL', 100]);
  });

  it('substitutes the sentinel in the cursor only', async () => {
    const { adapters } = harness([{ cursor_owner: null, country_code: 'NL' }]);

    const page = await requireAdapter(adapters, 'usage_daily').readPage?.({
      ...READ_PAGE_INPUT,
      limit: 1,
    });

    expect(page?.nextCursor).toEqual({ key: ['-', 'NL'] });
    expect(page?.records).toEqual([
      { source: 'usage_daily', id: 'NL', field: 'country_code', value: 'NL' },
    ]);
  });

  // `kilo_user_id` holds anon:<ip> values on this table, so it is a predicate and a cursor
  // value and never a returned field.
  it('scopes each read to one owner column and returns neither', async () => {
    const { adapters, warehouseCalls } = harness([USAGE_DAILY_ROW]);
    const adapter = requireAdapter(adapters, 'usage_daily');

    const page = await adapter.readPage?.(READ_PAGE_INPUT);
    await adapter.readPage?.(ORG_READ_PAGE_INPUT);
    const fields = page?.records.map(record => record.field) ?? [];

    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[1].text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[0].text).toContain("COALESCE(organization_id, '-')");
    expect(warehouseCalls[1].text).toContain("COALESCE(kilo_user_id, '-')");
    expect(fields).not.toContain('kilo_user_id');
    expect(fields).not.toContain('organization_id');
  });
});

describe('composite position journal queries', () => {
  const sources = [
    'cli_sessions',
    'cloud_agent_code_reviews',
    'microdollar_usage_journal',
  ] as const;

  it.each(sources)(
    '%s pages on the qualified position pair for both subject variants',
    async source => {
      const { adapters, warehouseCalls } = harness([]);
      const adapter = requireAdapter(adapters, source);

      await adapter.readPage?.({ ...READ_PAGE_INPUT, cursor: { key: ['4', '9'] } });
      await adapter.readPage?.(ORG_READ_PAGE_INPUT);

      const [userQuery, orgQuery] = warehouseCalls;
      expect(userQuery.values).toEqual(['owner-user', '4', '9', 100]);
      expect(orgQuery.values).toEqual(['org-1', null, null, 100]);
      expect(userQuery.text).toContain('WHERE kilo_user_id = $1');
      expect(orgQuery.text).toContain('WHERE organization_id = $1');

      for (const call of [userQuery, orgQuery]) {
        expect(call.text).toContain(
          'AND ($2::bigint IS NULL\n' +
            '    OR (most_significant_position, least_significant_position) > ($2::bigint, $3::bigint))'
        );
        // A bare position name here would bind to the `::text` output column rather than
        // the bigint input, sorting lexicographically while the cursor compares numerically.
        expect(call.text).toContain(
          `ORDER BY ${source}.most_significant_position,\n` +
            `  ${source}.least_significant_position`
        );
        expect(call.text).toContain('LIMIT $4');
      }
    }
  );
});

describe('contributor champion sources', () => {
  // Production warehouse rows carry timestamp columns as `Date` objects because the
  // export pool uses `pg`'s default timestamptz parser. Strings here would hide a
  // mapper that silently drops every timestamp.
  const CONTRIBUTOR_ROW = {
    id: 'contributor-canary-1',
    github_login: 'canary-login',
    github_profile_url: 'https://example.test/canary-profile',
    github_user_id: 987654321,
    first_contribution_at: new Date('2026-01-02T03:04:05.000Z'),
    last_contribution_at: new Date('2026-02-03T04:05:06.000Z'),
    all_time_contributions: 7,
    manual_email: 'canary-contributor@example.test',
    created_at: new Date('2026-01-01T00:00:00.000Z'),
  };
  const EVENT_ROW = {
    id: 'event-canary-1',
    contributor_id: 'contributor-canary-1',
    repo_full_name: 'example/repo',
    github_pr_number: 42,
    github_pr_url: 'https://example.test/pr/42',
    github_pr_title: 'Synthetic canary PR title',
    github_author_login: 'canary-login',
    github_author_email: 'canary-pr-author@example.test',
    merged_at: new Date('2026-02-03T04:05:06.000Z'),
    created_at: new Date('2026-02-03T04:05:06.000Z'),
  };
  const MEMBERSHIP_ROW = {
    id: 'membership-canary-1',
    contributor_id: 'contributor-canary-1',
    selected_tier: 'champion',
    enrolled_tier: 'ambassador',
    enrolled_at: new Date('2026-02-04T05:06:07.000Z'),
    credit_amount_microdollars: 5000000,
    credits_last_granted_at: new Date('2026-02-05T06:07:08.000Z'),
    credits_window_granted_microdollars: 2500000,
    linked_kilo_user_id: 'owner-user',
  };

  it('emits every contributor canary field keyed by row id', async () => {
    const { adapters } = harness([CONTRIBUTOR_ROW]);

    const page = await requireAdapter(adapters, 'contributor_champion_contributors').readPage?.(
      READ_PAGE_INPUT
    );

    expect(page?.records).toEqual(
      [
        ['github_login', 'canary-login'],
        ['github_profile_url', 'https://example.test/canary-profile'],
        ['github_user_id', '987654321'],
        ['first_contribution_at', '2026-01-02T03:04:05.000Z'],
        ['last_contribution_at', '2026-02-03T04:05:06.000Z'],
        ['all_time_contributions', '7'],
        ['manual_email', 'canary-contributor@example.test'],
      ].map(([field, value]) => ({
        source: 'contributor_champion_contributors',
        id: 'contributor-canary-1',
        field,
        value,
      }))
    );
    expect(page?.nextCursor).toBeNull();
  });

  it('emits every contributor event canary field keyed by row id', async () => {
    const { adapters } = harness([EVENT_ROW]);

    const page = await requireAdapter(adapters, 'contributor_champion_events').readPage?.(
      READ_PAGE_INPUT
    );

    expect(page?.records).toEqual(
      [
        ['contributor_id', 'contributor-canary-1'],
        ['repo_full_name', 'example/repo'],
        ['github_pr_number', '42'],
        ['github_pr_url', 'https://example.test/pr/42'],
        ['github_pr_title', 'Synthetic canary PR title'],
        ['github_author_login', 'canary-login'],
        ['github_author_email', 'canary-pr-author@example.test'],
        ['merged_at', '2026-02-03T04:05:06.000Z'],
      ].map(([field, value]) => ({
        source: 'contributor_champion_events',
        id: 'event-canary-1',
        field,
        value,
      }))
    );
  });

  it('emits membership tiers and credit windows without returning the account link', async () => {
    const { adapters } = harness([MEMBERSHIP_ROW]);

    const page = await requireAdapter(adapters, 'contributor_champion_memberships').readPage?.(
      READ_PAGE_INPUT
    );

    expect(page?.records).toEqual(
      [
        ['contributor_id', 'contributor-canary-1'],
        ['selected_tier', 'champion'],
        ['enrolled_tier', 'ambassador'],
        ['enrolled_at', '2026-02-04T05:06:07.000Z'],
        ['credit_amount_microdollars', '5000000'],
        ['credits_last_granted_at', '2026-02-05T06:07:08.000Z'],
        ['credits_window_granted_microdollars', '2500000'],
      ].map(([field, value]) => ({
        source: 'contributor_champion_memberships',
        id: 'membership-canary-1',
        field,
        value,
      }))
    );
    expect(page?.records.map(record => record.field)).not.toContain('linked_kilo_user_id');
  });

  it('uses the same email-association predicate in every contributor-champion scope', () => {
    const emailLookup = '(SELECT lower(email) FROM users WHERE user_id = $1)';
    const manualEmailMatch = `lower(manual_email) = ${emailLookup}`;
    const eventEmailMatch = `lower(github_author_email) = ${emailLookup}`;
    for (const scope of [
      CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE,
      CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE,
    ]) {
      expect(scope).toContain(manualEmailMatch);
    }
    for (const scope of [
      CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE,
      CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE,
      CONTRIBUTOR_CHAMPION_EVENT_SCOPE,
    ]) {
      expect(scope).toContain(eventEmailMatch);
    }
  });

  it('scopes membership reads by linked user or email association and pages by id', async () => {
    const { adapters, warehouseCalls } = harness([MEMBERSHIP_ROW]);

    await requireAdapter(adapters, 'contributor_champion_memberships').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['membership-canary-0'] },
    });

    const query = warehouseCalls[0].text;
    expect(query).toContain('WHERE (linked_kilo_user_id = $1');
    expect(query).toContain('FROM contributor_champion_contributors');
    expect(query).toContain('lower(manual_email)');
    expect(query).toContain('FROM contributor_champion_events');
    expect(query).toContain('lower(github_author_email)');
    expect(query).toContain('FROM users WHERE user_id = $1');
    expect(query).toContain('AND ($2::text IS NULL OR id > $2::text)');
    expect(query).toContain('ORDER BY id');
    expect(query).not.toContain('organization_id');
    expect(query).not.toContain('kilocode_users');
    expect(warehouseCalls[0].values).toEqual(['owner-user', 'membership-canary-0', 100]);
  });

  it.each([
    ['contributor_champion_contributors', CONTRIBUTOR_ROW, 'manual_email'],
    ['contributor_champion_events', EVENT_ROW, 'github_author_email'],
  ] as const)(
    '%s scopes by membership link or email association and pages by id',
    async (source, row, emailColumn) => {
      const { adapters, warehouseCalls } = harness([row]);

      await requireAdapter(adapters, source).readPage?.({
        ...READ_PAGE_INPUT,
        cursor: { key: ['canary-0'] },
      });

      const query = warehouseCalls[0].text;
      expect(query).toContain('contributor_champion_memberships');
      expect(query).toContain('linked_kilo_user_id = $1');
      expect(query).toContain('contributor_champion_events');
      expect(query).toContain('FROM users WHERE user_id = $1');
      expect(query).toContain(`lower(${emailColumn})`);
      if (source === 'contributor_champion_contributors') {
        expect(query).toContain('lower(github_author_email)');
      }
      expect(query).toContain('AND ($2::text IS NULL OR id > $2::text)');
      expect(query).toContain('ORDER BY id');
      expect(query).not.toContain('kilocode_users');
      expect(query).not.toContain('organization_id');
      expect(warehouseCalls[0].values).toEqual(['owner-user', 'canary-0', 100]);
    }
  );

  it.each([
    'contributor_champion_contributors',
    'contributor_champion_events',
    'contributor_champion_memberships',
  ] as const)('refuses an organization read of %s rather than returning nothing', async source => {
    const { adapters } = harness([CONTRIBUTOR_ROW]);

    await expect(requireAdapter(adapters, source).readPage?.(ORG_READ_PAGE_INPUT)).rejects.toThrow(
      'no organization scope'
    );
  });

  it('normalizes Date timestamps to UTC ISO strings and keeps nullable timestamps null', async () => {
    const { adapters } = harness([
      {
        ...CONTRIBUTOR_ROW,
        first_contribution_at: new Date('2026-01-02T05:04:05+02:00'),
        last_contribution_at: null,
      },
    ]);

    const page = await requireAdapter(adapters, 'contributor_champion_contributors').readPage?.(
      READ_PAGE_INPUT
    );

    const byField = new Map(page?.records.map(record => [record.field, record.value]));
    expect(byField.get('first_contribution_at')).toBe('2026-01-02T03:04:05.000Z');
    expect(byField.get('last_contribution_at')).toBeNull();
  });

  it('requires contributor cross-table dependencies for availability probing', () => {
    const { adapters } = harness();
    const requirements = new Map(
      warehouseRequirements(adapters, 'user').map(item => [item.table, item])
    );

    expect(requirements.get('contributor_champion_contributors')?.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'contributor_champion_memberships',
          requiredColumns: expect.arrayContaining(['contributor_id', 'linked_kilo_user_id']),
        }),
        expect.objectContaining({
          table: 'contributor_champion_events',
          requiredColumns: expect.arrayContaining(['contributor_id', 'github_author_email']),
        }),
        expect.objectContaining({
          table: 'users',
          requiredColumns: expect.arrayContaining(['user_id', 'email']),
        }),
      ])
    );
    expect(requirements.get('contributor_champion_events')?.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'contributor_champion_memberships',
          requiredColumns: expect.arrayContaining(['contributor_id', 'linked_kilo_user_id']),
        }),
        expect.objectContaining({
          table: 'users',
          requiredColumns: expect.arrayContaining(['user_id', 'email']),
        }),
      ])
    );
    expect(requirements.get('contributor_champion_memberships')?.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'contributor_champion_contributors',
          requiredColumns: expect.arrayContaining(['id', 'manual_email']),
        }),
        expect.objectContaining({
          table: 'contributor_champion_events',
          requiredColumns: expect.arrayContaining(['contributor_id', 'github_author_email']),
        }),
        expect.objectContaining({
          table: 'users',
          requiredColumns: expect.arrayContaining(['user_id', 'email']),
        }),
      ])
    );
  });

  it('withholds contributor sources until dependency tables and columns are present', async () => {
    const contributorAdapters = harness().adapters.filter(adapter =>
      adapter.name.startsWith('contributor_champion_')
    );
    const requirements = warehouseRequirements(contributorAdapters, 'user');
    const schema: Record<string, string[]> = {
      users: ['user_id', 'email'],
      contributor_champion_contributors: [
        'id',
        'github_login',
        'github_profile_url',
        'github_user_id',
        'first_contribution_at',
        'last_contribution_at',
        'all_time_contributions',
        'manual_email',
      ],
      contributor_champion_events: [
        'id',
        'contributor_id',
        'repo_full_name',
        'github_pr_number',
        'github_pr_url',
        'github_pr_title',
        'github_author_login',
        'github_author_email',
        'merged_at',
      ],
      contributor_champion_memberships: [
        'id',
        'linked_kilo_user_id',
        'contributor_id',
        'selected_tier',
        'enrolled_tier',
        'enrolled_at',
        'credit_amount_microdollars',
        'credits_last_granted_at',
        'credits_window_granted_microdollars',
      ],
    };
    const probe = (available: Record<string, string[]>) => {
      const calls: unknown[][] = [];
      const warehouseQuery: ReplicaQuery = async (_text, values) => {
        calls.push(values);
        return Object.entries(available).flatMap(([table, columns]) =>
          columns.map(column => ({ table_name: table, column_name: column }))
        );
      };
      return { calls, warehouseQuery };
    };

    const present = await findPresentWarehouseTables(probe(schema).warehouseQuery, requirements);
    expect([...present]).toEqual([
      'contributor_champion_contributors',
      'contributor_champion_events',
      'contributor_champion_memberships',
    ]);

    const missingMemberships = probe({ ...schema, contributor_champion_memberships: [] });
    const presentWithoutMemberships = await findPresentWarehouseTables(
      missingMemberships.warehouseQuery,
      requirements
    );
    expect([...presentWithoutMemberships]).toEqual([]);
    expect(missingMemberships.calls[0]?.[0]).toEqual(
      expect.arrayContaining([
        'contributor_champion_contributors',
        'contributor_champion_events',
        'contributor_champion_memberships',
        'users',
      ])
    );

    const missingUserEmail = probe({ ...schema, users: ['user_id'] });
    const presentWithoutUserEmail = await findPresentWarehouseTables(
      missingUserEmail.warehouseQuery,
      requirements
    );
    expect([...presentWithoutUserEmail]).toEqual([]);
  });

  it('requires every queried contributor column for availability probing', () => {
    const { adapters } = harness();
    const requirements = new Map(
      warehouseRequirements(adapters, 'user').map(item => [item.table, item.requiredColumns])
    );

    expect(requirements.get('contributor_champion_memberships')).toEqual(
      expect.arrayContaining([
        'id',
        'linked_kilo_user_id',
        'contributor_id',
        'selected_tier',
        'enrolled_tier',
        'enrolled_at',
        'credit_amount_microdollars',
        'credits_last_granted_at',
        'credits_window_granted_microdollars',
      ])
    );
    expect(requirements.get('contributor_champion_contributors')).toEqual(
      expect.arrayContaining([
        'id',
        'github_login',
        'github_profile_url',
        'github_user_id',
        'first_contribution_at',
        'last_contribution_at',
        'all_time_contributions',
        'manual_email',
      ])
    );
    expect(requirements.get('contributor_champion_events')).toEqual(
      expect.arrayContaining([
        'id',
        'contributor_id',
        'repo_full_name',
        'github_pr_number',
        'github_pr_url',
        'github_pr_title',
        'github_author_login',
        'github_author_email',
        'merged_at',
      ])
    );
  });
});

describe('api request log export', () => {
  const LOG_ID = '11111111-1111-4111-8111-111111111111';
  const LOG_ROW = {
    id: LOG_ID,
    created_at: '2026-08-02T23:30:00.000-02:00',
    generation_id: 'generation-canary-1',
    session_id: 'session-canary-1',
    requested_model: 'canary-model',
  };
  const LOG_INPUT = {
    ...READ_PAGE_INPUT,
    limit: 10,
  } as const;

  function logHarness(options: {
    rows?: Record<string, unknown>[];
    blobs?: Record<string, string>;
  }) {
    const calls: Call[] = [];
    const keys: string[] = [];
    const warehouseQuery: ReplicaQuery = async (text, values) => {
      calls.push({ text, values });
      return options.rows ?? [];
    };
    const readApiRequestLogBlob = async (key: string) => {
      keys.push(key);
      return options.blobs?.[key] ?? null;
    };
    const adapter = requireAdapter(
      createSourceAdapters({ warehouseQuery, readApiRequestLogBlob }),
      'api_request_log_2'
    );
    return { adapter, calls, keys };
  }

  it('scopes each read to one owner column and paginates on id', async () => {
    const { adapter, calls } = logHarness({ rows: [LOG_ROW] });

    const userPage = await adapter.readPage?.({
      ...LOG_INPUT,
      cursor: { key: ['cursor-id'] },
    });
    const orgPage = await adapter.readPage?.({
      ...LOG_INPUT,
      subject: { type: 'organization', organizationId: 'org-1' },
    });

    expect(adapter.pageSize).toBe(10);
    expect(calls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(calls[0].text).toContain('id > $2::text');
    expect(calls[0].text).not.toContain('organization_id');
    expect(calls[0].values).toEqual(['owner-user', 'cursor-id', 10]);
    expect(calls[1].text).toContain('WHERE organization_id = $1');
    expect(calls[1].text).not.toContain('kilo_user_id');
    expect(calls[1].values).toEqual(['org-1', null, 10]);
    expect(userPage?.nextCursor).toBeNull();
    expect(orgPage?.nextCursor).toBeNull();
  });

  it('returns a deterministic id cursor for a full page', async () => {
    const { adapter } = logHarness({
      rows: [LOG_ROW, { ...LOG_ROW, id: '22222222-2222-4222-8222-222222222222' }],
    });

    const page = await adapter.readPage?.({ ...LOG_INPUT, limit: 2 });

    expect(page?.nextCursor).toEqual({ key: ['22222222-2222-4222-8222-222222222222'] });
  });

  it('derives the UTC R2 key and exports metadata with payload fields', async () => {
    const key = apiRequestLogBlobKey(LOG_ROW);
    expect(key).toBe(`2026/08/03/${LOG_ID}.json`);
    const canary = {
      requestMarker: 'CANARY_REQUEST_PII',
      responseMarker: 'CANARY_RESPONSE_PII',
      errorMarker: 'CANARY_ERROR_PII',
      enkryptMarker: 'CANARY_ENKRYPT_PII',
    };
    const { adapter, keys } = logHarness({
      rows: [LOG_ROW],
      blobs: {
        [key]: JSON.stringify({
          version: 2,
          request: { prompt: canary.requestMarker },
          response: canary.responseMarker,
          response_truncated: true,
          error: { message: canary.errorMarker },
          enkrypt: [{ text: canary.enkryptMarker }],
        }),
      },
    });

    const page = await adapter.readPage?.(LOG_INPUT);
    const byField = new Map(page?.records.map(record => [record.field, record.value]));

    expect(keys).toEqual([key]);
    expect(page?.records.every(record => record.source === 'api_request_log_2')).toBe(true);
    expect(byField.get('created_at')).toBe('2026-08-03T01:30:00.000Z');
    expect(byField.get('generation_id')).toBe('generation-canary-1');
    expect(byField.get('session_id')).toBe('session-canary-1');
    expect(byField.get('requested_model')).toBe('canary-model');
    expect(byField.get('request')).toContain(canary.requestMarker);
    expect(byField.get('response')).toBe(canary.responseMarker);
    expect(byField.get('response_truncated')).toBe(true);
    expect(byField.get('error')).toContain(canary.errorMarker);
    expect(byField.get('enkrypt')).toContain(canary.enkryptMarker);
  });

  it('emits null payload fields when the object is missing or unparseable', async () => {
    const keys = [
      apiRequestLogBlobKey({ id: 'missing-id', created_at: '2026-08-02T00:00:00.000Z' }),
      apiRequestLogBlobKey({ id: 'malformed-id', created_at: '2026-08-02T00:00:00.000Z' }),
    ];
    const { adapter } = logHarness({
      rows: [
        { ...LOG_ROW, id: 'missing-id', created_at: '2026-08-02T00:00:00.000Z' },
        { ...LOG_ROW, id: 'malformed-id', created_at: '2026-08-02T00:00:00.000Z' },
      ],
      blobs: { [keys[1]]: '{not-json' },
    });

    const page = await adapter.readPage?.(LOG_INPUT);
    const payloadFields = [
      'request',
      'response',
      'response_truncated',
      'error',
      'enkrypt',
    ] as const;

    for (const id of ['missing-id', 'malformed-id']) {
      for (const field of payloadFields) {
        expect(page?.records).toContainEqual({
          source: 'api_request_log_2',
          id,
          field,
          value: null,
        });
      }
    }
  });

  it('requires all api request log columns for availability probing', () => {
    const requirements = new Map(
      warehouseRequirements(harness().adapters, 'user').map(item => [
        item.table,
        item.requiredColumns,
      ])
    );
    expect(requirements.get('api_request_log_2')).toEqual(
      expect.arrayContaining([
        'id',
        'created_at',
        'generation_id',
        'session_id',
        'requested_model',
        'kilo_user_id',
      ])
    );
  });

  it('bounds concurrent blob reads and preserves row order when reads finish out of order', async () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      ...LOG_ROW,
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    }));
    const keys = rows.map(row => apiRequestLogBlobKey(row));
    const responseByKey = new Map(keys.map((key, index) => [key, `blob-${index}`]));
    const gates = new Map<string, Gate<string | null>>();
    const keysByCall: string[] = [];
    let active = 0;
    let peak = 0;
    let calls = 0;
    const readApiRequestLogBlob = (key: string) => {
      calls += 1;
      active += 1;
      peak = Math.max(peak, active);
      const gate = createGate<string | null>();
      gates.set(key, gate);
      keysByCall.push(key);
      return gate.promise.finally(() => {
        active -= 1;
      });
    };
    const adapter = requireAdapter(
      createSourceAdapters({ warehouseQuery: async () => rows, readApiRequestLogBlob }),
      'api_request_log_2'
    );

    const pagePromise = adapter.readPage?.(LOG_INPUT);
    await flushAsync();
    expect(calls).toBe(5);
    expect(active).toBe(5);
    expect(peak).toBe(5);

    const resolveKeys = (wave: string[]) => {
      for (const key of [...wave].reverse()) {
        const gate = gates.get(key);
        if (!gate) continue;
        gates.delete(key);
        gate.resolve(
          JSON.stringify({
            version: 2,
            request: { marker: key },
            response: responseByKey.get(key),
            error: null,
          })
        );
      }
    };
    resolveKeys(keysByCall.splice(0));
    await flushAsync();
    expect(calls).toBe(10);
    resolveKeys(keysByCall.splice(0));

    const page = await pagePromise;
    expect(peak).toBe(5);
    const responses = page?.records.filter(record => record.field === 'response') ?? [];
    expect(responses.map(record => record.id)).toEqual(rows.map(row => row.id));
    expect(responses.map(record => record.value)).toEqual(keys.map(key => responseByKey.get(key)));
  });

  it('stops dispatching blobs after an error and waits for in-flight reads before rejecting', async () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      ...LOG_ROW,
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    }));
    const keys = rows.map(row => apiRequestLogBlobKey(row));
    const gates = new Map<string, Gate<string | null>>();
    let calls = 0;
    const readApiRequestLogBlob = (key: string) => {
      calls += 1;
      const gate = createGate<string | null>();
      gates.set(key, gate);
      return gate.promise;
    };
    const adapter = requireAdapter(
      createSourceAdapters({ warehouseQuery: async () => rows, readApiRequestLogBlob }),
      'api_request_log_2'
    );
    let outcome: { status: 'fulfilled' } | { status: 'rejected'; error: unknown } | undefined;
    const observed = adapter.readPage?.(LOG_INPUT).then(
      () => {
        outcome = { status: 'fulfilled' };
      },
      error => {
        outcome = { status: 'rejected', error };
      }
    );

    await flushAsync();
    expect(calls).toBe(5);
    gates.get(keys[0] ?? '')?.reject(new Error('first blob failure'));
    await flushAsync();
    expect(outcome).toBeUndefined();
    expect(calls).toBe(5);
    gates.get(keys[1] ?? '')?.reject(new Error('second blob failure'));
    for (const key of keys.slice(2, 5)) gates.get(key)?.resolve(null);
    await observed;

    expect(calls).toBe(5);
    expect(outcome?.status).toBe('rejected');
    if (outcome?.status === 'rejected') {
      expect((outcome.error as Error).message).toBe('first blob failure');
    }
    await flushAsync();
  });
});

describe('v2 sessions and closed turns export', () => {
  const SESSION_ROW = {
    session_id: 'ses_alpha',
    kilo_user_id: 'owner-user',
    version: 2,
    title: 'CANARY_SESSION_METADATA_PII',
    public_id: null,
    parent_session_id: null,
    profile_id: null,
    cloud_agent_session_id: null,
    cloud_agent_session_scope_id: null,
    cloud_agent_worktree_id: null,
    ingest_scope_revision: null,
    created_on_platform: 'cli',
    git_url: 'https://example.invalid/repo.git',
    git_branch: 'main',
    platform: null,
    pr_url: null,
    pr_number: null,
    pr_head_ref: null,
    pr_head_sha: null,
    pr_link_verified_at: null,
    status: 'idle',
    status_updated_at: null,
    status_transition_id: null,
    last_activity_at: null,
    total_cost_microdollars: null,
    live_summary: null,
    briefing_excerpt: null,
    briefing_excerpt_scope_changed_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  const CLOSED_TURN_ROW = {
    kilo_user_id: 'owner-user',
    session_id: 'ses_alpha',
    turn_message_id: 'msg_turn_1',
    closed_at: '2026-01-01T01:00:00.000Z',
    reason: 'completed',
    requested_model: { providerID: 'example', modelID: 'model-a' },
    auto: true,
    continuation_message_ids: ['msg_follow_1'],
  };

  function sessionHarness(options: {
    rows?: Record<string, unknown>[];
    transcript?: (input: {
      sessionId: string;
      kiloUserId: string;
      organizationId?: string;
    }) => Promise<string | null>;
  }) {
    const calls: Call[] = [];
    const transcriptCalls: {
      sessionId: string;
      kiloUserId: string;
      organizationId?: string;
    }[] = [];
    const warehouseQuery: ReplicaQuery = async (text, values) => {
      calls.push({ text, values });
      return options.rows ?? [];
    };
    const readSessionTranscript = options.transcript
      ? async (input: { sessionId: string; kiloUserId: string; organizationId?: string }) => {
          transcriptCalls.push(input);
          return options.transcript!(input);
        }
      : undefined;
    const adapters = createSourceAdapters({
      warehouseQuery,
      ...(readSessionTranscript ? { readSessionTranscript } : {}),
    });
    return { adapters, calls, transcriptCalls };
  }

  it('pages cli_sessions_v2 on its primary key for both subjects and embeds transcripts', async () => {
    const { adapters, calls, transcriptCalls } = sessionHarness({
      rows: [SESSION_ROW],
      transcript: async () => '{"events":[{"text":"CANARY_TRANSCRIPT_PII"}]}',
    });
    const adapter = requireAdapter(adapters, 'cli_sessions_v2');

    const userPage = await adapter.readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['ses_prev', 'owner-user'] },
      limit: 1,
    });
    const orgPage = await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(calls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(calls[0].text).toContain(
      'AND ($2::text IS NULL OR (session_id, kilo_user_id) > ($2::text, $3::text))'
    );
    expect(calls[0].values).toEqual(['owner-user', 'ses_prev', 'owner-user', 1]);
    expect(calls[1].text).toContain('WHERE organization_id = $1');
    expect(calls[1].text).not.toContain('WHERE kilo_user_id');
    expect(calls[1].values).toEqual(['org-1', null, null, 100]);

    expect(transcriptCalls).toEqual([
      { sessionId: 'ses_alpha', kiloUserId: 'owner-user' },
      { sessionId: 'ses_alpha', kiloUserId: 'owner-user', organizationId: 'org-1' },
    ]);
    const fields = userPage?.records.map(record => record.field) ?? [];
    expect(fields).toContain('title');
    expect(fields).toContain('transcript');
    expect(fields).not.toContain('kilo_user_id');
    expect(fields).not.toContain('organization_id');
    expect(userPage?.records.every(record => record.id === 'ses_alpha.owner-user')).toBe(true);
    expect(userPage?.records.find(record => record.field === 'transcript')?.value).toBe(
      '{"events":[{"text":"CANARY_TRANSCRIPT_PII"}]}'
    );
    expect(userPage?.nextCursor).toEqual({ key: ['ses_alpha', 'owner-user'] });
    expect(orgPage?.nextCursor).toBeNull();
  });

  it('keeps cli_sessions_v2 records distinct when owners share a session id', async () => {
    const { adapters } = sessionHarness({
      rows: [
        { ...SESSION_ROW, kilo_user_id: 'owner-a', title: 'first' },
        { ...SESSION_ROW, kilo_user_id: 'owner-b', title: 'second' },
      ],
      transcript: async () => null,
    });

    const page = await requireAdapter(adapters, 'cli_sessions_v2').readPage?.(ORG_READ_PAGE_INPUT);

    expect(new Set(page?.records.map(record => record.id))).toEqual(
      new Set(['ses_alpha.owner-a', 'ses_alpha.owner-b'])
    );
    expect(page?.records.find(record => record.field === 'title')?.id).toBe('ses_alpha.owner-a');
  });

  it('emits null for a missing or retired transcript and rejects on a read error', async () => {
    const missing = sessionHarness({ rows: [SESSION_ROW], transcript: async () => null });
    const missingPage = await requireAdapter(missing.adapters, 'cli_sessions_v2').readPage?.(
      READ_PAGE_INPUT
    );
    expect(missingPage?.records.find(record => record.field === 'transcript')?.value).toBeNull();

    const noReader = sessionHarness({ rows: [SESSION_ROW] });
    const noReaderPage = await requireAdapter(noReader.adapters, 'cli_sessions_v2').readPage?.(
      READ_PAGE_INPUT
    );
    expect(noReaderPage?.records.find(record => record.field === 'transcript')?.value).toBeNull();

    const failing = sessionHarness({
      rows: [SESSION_ROW],
      transcript: async () => {
        throw new Error('CANARY_TRANSCRIPT_READ_ERROR_PII');
      },
    });
    await expect(
      requireAdapter(failing.adapters, 'cli_sessions_v2').readPage?.(READ_PAGE_INPUT)
    ).rejects.toThrow('CANARY_TRANSCRIPT_READ_ERROR_PII');
  });

  it('bounds concurrent transcript reads and preserves row order when reads finish out of order', async () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      ...SESSION_ROW,
      session_id: `ses_${index}`,
      kilo_user_id: 'owner-user',
    }));
    const gates = new Map<string, Gate<string | null>>();
    const idsByCall: string[] = [];
    let active = 0;
    let peak = 0;
    let calls = 0;
    const { adapters } = sessionHarness({
      rows,
      transcript: input => {
        calls += 1;
        active += 1;
        peak = Math.max(peak, active);
        const gate = createGate<string | null>();
        gates.set(input.sessionId, gate);
        idsByCall.push(input.sessionId);
        return gate.promise.finally(() => {
          active -= 1;
        });
      },
    });
    const adapter = requireAdapter(adapters, 'cli_sessions_v2');

    const pagePromise = adapter.readPage?.(READ_PAGE_INPUT);
    await flushAsync();
    expect(calls).toBe(5);
    expect(active).toBe(5);
    expect(peak).toBe(5);

    const resolveIds = (wave: string[]) => {
      for (const id of [...wave].reverse()) {
        const gate = gates.get(id);
        if (!gate) continue;
        gates.delete(id);
        gate.resolve(`transcript:${id}`);
      }
    };
    resolveIds(idsByCall.splice(0));
    await flushAsync();
    expect(calls).toBe(10);
    resolveIds(idsByCall.splice(0));

    const page = await pagePromise;
    expect(peak).toBe(5);
    const transcripts = page?.records.filter(record => record.field === 'transcript') ?? [];
    expect(transcripts.map(record => record.id)).toEqual(
      rows.map(row => `${row.session_id}.${row.kilo_user_id}`)
    );
    expect(transcripts.map(record => record.value)).toEqual(
      rows.map(row => `transcript:${row.session_id}`)
    );
  });

  it('stops dispatching transcripts after an error and waits for in-flight reads before rejecting', async () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      ...SESSION_ROW,
      session_id: `ses_${index}`,
      kilo_user_id: 'owner-user',
    }));
    const gates = new Map<string, Gate<string | null>>();
    let calls = 0;
    const { adapters } = sessionHarness({
      rows,
      transcript: input => {
        calls += 1;
        const gate = createGate<string | null>();
        gates.set(input.sessionId, gate);
        return gate.promise;
      },
    });
    const adapter = requireAdapter(adapters, 'cli_sessions_v2');
    let outcome: { status: 'fulfilled' } | { status: 'rejected'; error: unknown } | undefined;
    const observed = adapter.readPage?.(READ_PAGE_INPUT).then(
      () => {
        outcome = { status: 'fulfilled' };
      },
      error => {
        outcome = { status: 'rejected', error };
      }
    );

    await flushAsync();
    expect(calls).toBe(5);
    gates.get('ses_0')?.reject(new Error('first transcript failure'));
    await flushAsync();
    expect(outcome).toBeUndefined();
    expect(calls).toBe(5);
    gates.get('ses_1')?.reject(new Error('second transcript failure'));
    for (const id of ['ses_2', 'ses_3', 'ses_4']) gates.get(id)?.resolve(null);
    await observed;

    expect(calls).toBe(5);
    expect(outcome?.status).toBe('rejected');
    if (outcome?.status === 'rejected') {
      expect((outcome.error as Error).message).toBe('first transcript failure');
    }
    await flushAsync();
  });

  it('pages session_closed_turns on its full primary key and omits owner columns', async () => {
    const { adapters, calls } = sessionHarness({ rows: [CLOSED_TURN_ROW] });
    const adapter = requireAdapter(adapters, 'session_closed_turns');

    const userPage = await adapter.readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['owner-user', 'ses_prev', 'msg_prev'] },
      limit: 1,
    });
    const orgPage = await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(calls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(calls[0].text).toContain(
      'AND ($2::text IS NULL OR (kilo_user_id, session_id, turn_message_id) > ($2::text, $3::text, $4::text))'
    );
    expect(calls[0].values).toEqual(['owner-user', 'owner-user', 'ses_prev', 'msg_prev', 1]);
    expect(calls[1].text).toContain('WHERE organization_id = $1');
    expect(calls[1].text).not.toContain('WHERE kilo_user_id');
    expect(calls[1].values).toEqual(['org-1', null, null, null, 100]);

    const fields = userPage?.records.map(record => record.field) ?? [];
    expect(fields).toContain('reason');
    expect(fields).toContain('requested_model');
    expect(fields).toContain('continuation_message_ids');
    expect(fields).not.toContain('kilo_user_id');
    expect(fields).not.toContain('organization_id');
    expect(userPage?.records.every(record => record.id === 'owner-user.ses_alpha.msg_turn_1')).toBe(
      true
    );
    expect(
      userPage?.records.find(record => record.field === 'continuation_message_ids')?.value
    ).toBe('["msg_follow_1"]');
    expect(userPage?.nextCursor).toEqual({ key: ['owner-user', 'ses_alpha', 'msg_turn_1'] });
    expect(orgPage?.nextCursor).toBeNull();
  });

  it('keeps session_closed_turns records distinct across owners', async () => {
    const { adapters } = sessionHarness({
      rows: [
        { ...CLOSED_TURN_ROW, kilo_user_id: 'owner-a', reason: 'first' },
        { ...CLOSED_TURN_ROW, kilo_user_id: 'owner-b', reason: 'second' },
      ],
    });

    const page = await requireAdapter(adapters, 'session_closed_turns').readPage?.(
      ORG_READ_PAGE_INPUT
    );

    expect(new Set(page?.records.map(record => record.id))).toEqual(
      new Set(['owner-a.ses_alpha.msg_turn_1', 'owner-b.ses_alpha.msg_turn_1'])
    );
    expect(page?.records.find(record => record.field === 'reason')?.id).toBe(
      'owner-a.ses_alpha.msg_turn_1'
    );
  });

  it('probes organization_id only for organization subjects and kilo_user_id for both', () => {
    const { adapters } = harness();
    const requirement = (subject: 'user' | 'organization', table: string) =>
      warehouseRequirements(adapters, subject).find(item => item.table === table);

    for (const table of ['cli_sessions_v2', 'session_closed_turns']) {
      expect(requirement('user', table)?.requiredColumns).toContain('kilo_user_id');
      expect(requirement('user', table)?.requiredColumns).not.toContain('organization_id');
      expect(requirement('organization', table)?.requiredColumns).toEqual(
        expect.arrayContaining(['kilo_user_id', 'organization_id'])
      );
    }
    for (const definition of [
      sourceQueryDefinitions.cliSessionsV2UserQuery,
      sourceQueryDefinitions.cliSessionsV2OrgQuery,
      sourceQueryDefinitions.sessionClosedTurnsUserQuery,
      sourceQueryDefinitions.sessionClosedTurnsOrgQuery,
    ]) {
      const required = requirement(
        definition.scope === 'organization_id = $1' ? 'organization' : 'user',
        definition.table
      )?.requiredColumns;
      expect(required).toEqual(expect.arrayContaining([...definition.columns]));
    }
  });
});

describe('todo export sources', () => {
  const TODO_LIST_ROW = {
    id: 'list-canary-1',
    kilo_user_id: 'owner-user',
    organization_id: 'org-canary-1',
    name: 'Synthetic list canary',
    emoji: 'Synthetic',
    git_url: 'https://example.test/todo-canary',
    mode: 'code',
    model: 'synthetic/model',
    variant: 'high',
    position: 'a0',
    archived_at: '2026-08-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-02-01T00:00:00.000Z',
  };

  const TODO_ITEM_ROW = {
    id: 'item-canary-1',
    list_id: 'list-canary-1',
    kilo_user_id: 'owner-user',
    title: 'Synthetic item canary',
    notes: 'Synthetic notes canary',
    done_at: '2026-08-02T00:00:00.000Z',
    position: 'a0',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-02-01T00:00:00.000Z',
  };

  const TODO_ITEM_SESSION_ROW = {
    todo_item_id: 'item-canary-1',
    session_id: 'session-canary-1',
    kilo_user_id: 'owner-user',
    origin: 'started',
    linked_at: '2026-08-03T00:00:00.000Z',
  };

  it('exports every todo list field for the user subject and omits owner and bookkeeping columns', async () => {
    const { adapters, warehouseCalls } = harness([TODO_LIST_ROW]);

    const page = await requireAdapter(adapters, 'todo_lists').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['list-canary-0'] },
      limit: 1,
    });

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM todo_lists'),
        values: ['owner-user', 'list-canary-0', 1],
      },
    ]);
    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).toContain('id::text > $2::text');
    expect(warehouseCalls[0].text).toContain('ORDER BY id::text');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].text).not.toContain('created_at');
    expect(warehouseCalls[0].text).not.toContain('updated_at');
    expect(page?.records).toEqual([
      { source: 'todo_lists', id: 'list-canary-1', field: 'name', value: 'Synthetic list canary' },
      { source: 'todo_lists', id: 'list-canary-1', field: 'emoji', value: 'Synthetic' },
      {
        source: 'todo_lists',
        id: 'list-canary-1',
        field: 'git_url',
        value: 'https://example.test/todo-canary',
      },
      { source: 'todo_lists', id: 'list-canary-1', field: 'mode', value: 'code' },
      { source: 'todo_lists', id: 'list-canary-1', field: 'model', value: 'synthetic/model' },
      { source: 'todo_lists', id: 'list-canary-1', field: 'variant', value: 'high' },
      { source: 'todo_lists', id: 'list-canary-1', field: 'position', value: 'a0' },
      {
        source: 'todo_lists',
        id: 'list-canary-1',
        field: 'archived_at',
        value: '2026-08-01T00:00:00.000Z',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['list-canary-1'] });
  });

  it('exports todo items with notes and completion timestamps at a bounded page size', async () => {
    const notes = 'Synthetic notes canary — 日本語';
    const { adapters, warehouseCalls } = harness([{ ...TODO_ITEM_ROW, notes }]);

    const page = await requireAdapter(adapters, 'todo_items').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['item-canary-0'] },
      limit: 1,
    });

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM todo_items'),
        values: ['owner-user', 'item-canary-0', 1],
      },
    ]);
    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).toContain('id::text > $2::text');
    expect(warehouseCalls[0].text).toContain('ORDER BY id::text');
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(warehouseCalls[0].text).not.toContain('created_at');
    expect(warehouseCalls[0].text).not.toContain('updated_at');
    expect(page?.records).toEqual([
      { source: 'todo_items', id: 'item-canary-1', field: 'list_id', value: 'list-canary-1' },
      { source: 'todo_items', id: 'item-canary-1', field: 'title', value: 'Synthetic item canary' },
      { source: 'todo_items', id: 'item-canary-1', field: 'notes', value: notes },
      {
        source: 'todo_items',
        id: 'item-canary-1',
        field: 'done_at',
        value: '2026-08-02T00:00:00.000Z',
      },
      { source: 'todo_items', id: 'item-canary-1', field: 'position', value: 'a0' },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['item-canary-1'] });

    const pageSize = requireAdapter(adapters, 'todo_items').pageSize ?? Infinity;
    expect(pageSize).toBe(25);
    // Bound the page by the serialized worst case, not the raw character counts: both
    // capped text columns can be control characters (six bytes each as JSON escapes), and
    // each row emits five record envelopes.
    const id = '00000000-0000-0000-0000-000000000000';
    const worstRowRecords = [
      { source: 'todo_items', id, field: 'list_id', value: id },
      { source: 'todo_items', id, field: 'title', value: '\u0000'.repeat(500) },
      { source: 'todo_items', id, field: 'notes', value: '\u0000'.repeat(10_000) },
      {
        source: 'todo_items',
        id,
        field: 'done_at',
        value: '2026-08-02T00:00:00.000Z',
      },
      { source: 'todo_items', id, field: 'position', value: '' },
    ];
    const worstRowBytes = Buffer.byteLength(JSON.stringify(worstRowRecords));
    expect(pageSize * worstRowBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it('pages todo item sessions on their primary key and keys records by session id', async () => {
    const { adapters, warehouseCalls } = harness([TODO_ITEM_SESSION_ROW]);

    const page = await requireAdapter(adapters, 'todo_item_sessions').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['session-canary-0', 'owner-user'] },
      limit: 1,
    });

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM todo_item_sessions'),
        values: ['owner-user', 'session-canary-0', 'owner-user', 1],
      },
    ]);
    expect(warehouseCalls[0].text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0].text).toContain(
      'AND ($2::text IS NULL OR (session_id, kilo_user_id) > ($2::text, $3::text))'
    );
    expect(warehouseCalls[0].text).toContain(
      'ORDER BY todo_item_sessions.session_id, todo_item_sessions.kilo_user_id'
    );
    expect(warehouseCalls[0].text).not.toContain('organization_id');
    expect(page?.records).toEqual([
      {
        source: 'todo_item_sessions',
        id: 'session-canary-1',
        field: 'todo_item_id',
        value: 'item-canary-1',
      },
      {
        source: 'todo_item_sessions',
        id: 'session-canary-1',
        field: 'session_id',
        value: 'session-canary-1',
      },
      { source: 'todo_item_sessions', id: 'session-canary-1', field: 'origin', value: 'started' },
      {
        source: 'todo_item_sessions',
        id: 'session-canary-1',
        field: 'linked_at',
        value: '2026-08-03T00:00:00.000Z',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['session-canary-1', 'owner-user'] });
  });

  it.each(['todo_lists', 'todo_items', 'todo_item_sessions'])(
    'refuses an organization read of %s',
    async name => {
      const { adapters, warehouseCalls } = harness();

      await expect(requireAdapter(adapters, name).readPage?.(ORG_READ_PAGE_INPUT)).rejects.toThrow(
        'no organization scope'
      );
      expect(warehouseCalls).toEqual([]);
    }
  );

  it('registers all todo sources as user-only with no organization query', () => {
    const orgTables = Object.values(sourceQueryDefinitions)
      .filter(definition => definition.scope === 'organization_id = $1')
      .map(definition => definition.table);
    for (const name of ['todo_lists', 'todo_items', 'todo_item_sessions']) {
      expect(USER_ONLY_SOURCES.has(name)).toBe(true);
      expect(orgTables).not.toContain(name);
    }
  });

  it('probes every todo column for user subjects without requiring organization_id', () => {
    const { adapters } = harness();
    const requirements = new Map(
      warehouseRequirements(adapters, 'user').map(item => [item.table, item.requiredColumns])
    );

    expect(requirements.get('todo_lists')).toEqual(
      expect.arrayContaining([
        'kilo_user_id',
        'id',
        'name',
        'emoji',
        'git_url',
        'mode',
        'model',
        'variant',
        'position',
        'archived_at',
      ])
    );
    expect(requirements.get('todo_lists')).not.toContain('organization_id');
    expect(requirements.get('todo_items')).toEqual(
      expect.arrayContaining([
        'kilo_user_id',
        'id',
        'list_id',
        'title',
        'notes',
        'done_at',
        'position',
      ])
    );
    expect(requirements.get('todo_items')).not.toContain('organization_id');
    expect(requirements.get('todo_item_sessions')).toEqual(
      expect.arrayContaining(['kilo_user_id', 'todo_item_id', 'session_id', 'origin', 'linked_at'])
    );
    expect(requirements.get('todo_item_sessions')).not.toContain('organization_id');
  });

  it('sanitizes todo read errors without leaking canary values', async () => {
    const canary = 'CANARY_TODO_READ_ERROR_PII';
    const warehouseQuery: ReplicaQuery = async () => {
      throw new Error(`query failed: ${canary}`);
    };
    const adapters = createSourceAdapters({ warehouseQuery });

    let caught: unknown;
    try {
      await requireAdapter(adapters, 'todo_lists').readPage?.(READ_PAGE_INPUT);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as Error).message)).toContain(canary);
    const serialized = JSON.stringify(safeError(caught));
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain('query');
  });
});

describe('bot request and briefing export sources', () => {
  const BOT_REQUEST_ROW = {
    id: '00000000-0000-4000-8000-000000000001',
    created_by: 'owner-user',
    organization_id: '00000000-0000-4000-8000-000000000002',
    platform_integration_id: '00000000-0000-4000-8000-000000000003',
    platform: 'synthetic-platform',
    platform_thread_id: 'thread-canary-1',
    platform_message_id: 'message-canary-1',
    user_message: 'Synthetic bot prompt canary',
    status: 'completed',
    error_message: 'Synthetic bot error canary',
    model_used: 'synthetic/model',
    steps: [{ step: 'synthetic step canary' }],
    cloud_agent_session_id: 'cloud-session-canary-1',
    response_time_ms: 1234,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };

  const BOT_REQUEST_CLOUD_AGENT_SESSION_ROW = {
    id: '00000000-0000-4000-8000-000000000004',
    bot_request_id: '00000000-0000-4000-8000-000000000001',
    spawn_group_id: '00000000-0000-4000-8000-000000000005',
    cloud_agent_session_id: 'cloud-session-canary-1',
    kilo_session_id: 'kilo-session-canary-1',
    execution_id: 'execution-canary-1',
    status: 'completed',
    mode: 'code',
    github_repo: 'acme/synthetic-repo',
    gitlab_project: 'acme/synthetic-project',
    callback_step: 2,
    error_message: 'Synthetic session error canary',
    final_message: 'Synthetic final message canary',
    final_message_fetched_at: '2026-01-03T00:00:00.000Z',
    final_message_error: 'Synthetic final message error canary',
    terminal_at: '2026-01-04T00:00:00.000Z',
    continuation_started_at: '2026-01-05T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };

  const AGENT_BRIEFING_PREFERENCES_ROW = {
    kilo_user_id: 'owner-user',
    timezone: 'Europe/Berlin',
    night_start: '21:30',
    morning_start: '07:30',
    morning_end: '11:30',
    language: 'en',
    notifications_enabled: true,
    next_run_at: '2026-01-07T06:30:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };

  const AGENT_BRIEFING_CONTEXT_PREFERENCE_ROW = {
    kilo_user_id: 'owner-user',
    context_key: 'synthetic-context',
    organization_id: '00000000-0000-4000-8000-000000000002',
    enabled: true,
    model: 'synthetic/briefing-model',
    max_duration_seconds: 600,
    max_spend_microdollars: 2_000_000,
  };

  const AGENT_BRIEFING_SNAPSHOT_ROW = {
    id: '00000000-0000-4000-8000-000000000006',
    kilo_user_id: 'owner-user',
    context_key: 'synthetic-context',
    organization_id: '00000000-0000-4000-8000-000000000002',
    timezone: 'Europe/Berlin',
    language: 'en',
    local_date: '2026-01-06',
    captured_at: '2026-01-06T04:00:00.000Z',
    night_start_at: '2026-01-05T21:00:00.000Z',
    cutoff_at: '2026-01-06T04:00:00.000Z',
    morning_end_at: '2026-01-06T11:00:00.000Z',
    published_at: '2026-01-06T04:05:00.000Z',
    read_at: '2026-01-06T06:00:00.000Z',
    dismissed_at: '2026-01-06T07:00:00.000Z',
    facts: { summary: 'Synthetic facts canary' },
    summary: { status: 'ready', text: 'Synthetic summary canary' },
    notification_sent_at: '2026-01-06T04:06:00.000Z',
    expires_at: '2026-02-05T04:00:00.000Z',
    created_at: '2026-01-06T04:00:00.000Z',
    updated_at: '2026-01-06T04:00:00.000Z',
    job_due_at: null,
    next_charge_check_at: null,
  };

  it('exports bot requests scoped by created_by with cursor pagination and no owner field', async () => {
    const { adapters, warehouseCalls } = harness([BOT_REQUEST_ROW]);

    const page = await requireAdapter(adapters, 'bot_requests').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['bot-request-canary-0'] },
      limit: 1,
    });

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM bot_requests'),
        values: ['owner-user', 'bot-request-canary-0', 1],
      },
    ]);
    const query = warehouseCalls[0].text;
    expect(query).toContain('WHERE created_by = $1');
    expect(query).toContain('id::text > $2::text');
    expect(query).toContain('ORDER BY id::text');
    expect(query).not.toContain('organization_id');
    expect(query).not.toContain('created_at');
    expect(query).not.toContain('updated_at');
    expect(query.slice('SELECT '.length, query.indexOf('\nFROM'))).not.toContain('created_by');
    expect(
      Object.fromEntries(page?.records.map(record => [record.field, record.value]) ?? [])
    ).toEqual({
      platform: 'synthetic-platform',
      platform_thread_id: 'thread-canary-1',
      platform_message_id: 'message-canary-1',
      user_message: 'Synthetic bot prompt canary',
      status: 'completed',
      error_message: 'Synthetic bot error canary',
      model_used: 'synthetic/model',
      steps: '[{"step":"synthetic step canary"}]',
      cloud_agent_session_id: 'cloud-session-canary-1',
      response_time_ms: '1234',
    });
    expect(page?.nextCursor).toEqual({ key: ['00000000-0000-4000-8000-000000000001'] });
    expect(requireAdapter(adapters, 'bot_requests').pageSize).toBe(10);
  });

  it('exports bot request cloud agent sessions through the parent request scope', async () => {
    const { adapters, warehouseCalls } = harness([BOT_REQUEST_CLOUD_AGENT_SESSION_ROW]);

    const page = await requireAdapter(adapters, 'bot_request_cloud_agent_sessions').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['session-canary-0'] },
      limit: 1,
    });

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM bot_request_cloud_agent_sessions'),
        values: ['owner-user', 'session-canary-0', 1],
      },
    ]);
    const query = warehouseCalls[0].text;
    expect(query).toContain(
      'WHERE bot_request_id IN (SELECT id FROM bot_requests WHERE created_by = $1)'
    );
    expect(query).toContain('id::text > $2::text');
    expect(query).toContain('ORDER BY id::text');
    expect(query).not.toContain('organization_id');
    expect(query).not.toContain('created_at');
    expect(query).not.toContain('updated_at');
    expect(
      Object.fromEntries(page?.records.map(record => [record.field, record.value]) ?? [])
    ).toEqual({
      bot_request_id: '00000000-0000-4000-8000-000000000001',
      spawn_group_id: '00000000-0000-4000-8000-000000000005',
      cloud_agent_session_id: 'cloud-session-canary-1',
      kilo_session_id: 'kilo-session-canary-1',
      execution_id: 'execution-canary-1',
      status: 'completed',
      mode: 'code',
      github_repo: 'acme/synthetic-repo',
      gitlab_project: 'acme/synthetic-project',
      callback_step: '2',
      error_message: 'Synthetic session error canary',
      final_message: 'Synthetic final message canary',
      final_message_fetched_at: '2026-01-03T00:00:00.000Z',
      final_message_error: 'Synthetic final message error canary',
      terminal_at: '2026-01-04T00:00:00.000Z',
      continuation_started_at: '2026-01-05T00:00:00.000Z',
    });
    expect(page?.nextCursor).toEqual({ key: ['00000000-0000-4000-8000-000000000004'] });
    expect(requireAdapter(adapters, 'bot_request_cloud_agent_sessions').pageSize).toBe(10);
  });

  it('exports agent briefing snapshots without internal scheduling columns', async () => {
    const { adapters, warehouseCalls } = harness([AGENT_BRIEFING_SNAPSHOT_ROW]);

    const page = await requireAdapter(adapters, 'agent_briefing_snapshots').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['briefing-canary-0'] },
      limit: 1,
    });

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM agent_briefing_snapshots'),
        values: ['owner-user', 'briefing-canary-0', 1],
      },
    ]);
    const query = warehouseCalls[0].text;
    expect(query).toContain('WHERE kilo_user_id = $1');
    expect(query).toContain('id::text > $2::text');
    expect(query).toContain('ORDER BY id::text');
    expect(query).not.toContain('organization_id');
    expect(query).not.toContain('created_at');
    expect(query).not.toContain('updated_at');
    expect(query).not.toContain('job_due_at');
    expect(query).not.toContain('next_charge_check_at');
    expect(
      Object.fromEntries(page?.records.map(record => [record.field, record.value]) ?? [])
    ).toEqual({
      context_key: 'synthetic-context',
      timezone: 'Europe/Berlin',
      language: 'en',
      local_date: '2026-01-06',
      captured_at: '2026-01-06T04:00:00.000Z',
      night_start_at: '2026-01-05T21:00:00.000Z',
      cutoff_at: '2026-01-06T04:00:00.000Z',
      morning_end_at: '2026-01-06T11:00:00.000Z',
      published_at: '2026-01-06T04:05:00.000Z',
      read_at: '2026-01-06T06:00:00.000Z',
      dismissed_at: '2026-01-06T07:00:00.000Z',
      facts: '{"summary":"Synthetic facts canary"}',
      summary: '{"status":"ready","text":"Synthetic summary canary"}',
      notification_sent_at: '2026-01-06T04:06:00.000Z',
      expires_at: '2026-02-05T04:00:00.000Z',
    });
    expect(page?.nextCursor).toEqual({ key: ['00000000-0000-4000-8000-000000000006'] });
    expect(requireAdapter(adapters, 'agent_briefing_snapshots').pageSize).toBe(5);
  });

  it('exports briefing preferences with schedule and notification settings only', async () => {
    const { adapters, warehouseCalls } = harness([AGENT_BRIEFING_PREFERENCES_ROW]);

    const page = await requireAdapter(adapters, 'agent_briefing_preferences').readPage?.(
      READ_PAGE_INPUT
    );

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM agent_briefing_preferences'),
        values: ['owner-user', 1],
      },
    ]);
    const query = warehouseCalls[0].text;
    expect(query).toContain('WHERE kilo_user_id = $1');
    expect(query).toContain('ORDER BY');
    expect(query).toContain('LIMIT');
    expect(query).not.toContain('organization_id');
    expect(query).not.toContain('next_run_at');
    expect(query).not.toContain('created_at');
    expect(query).not.toContain('updated_at');
    expect(page?.records).toEqual([
      {
        source: 'agent_briefing_preferences',
        field: 'timezone',
        value: 'Europe/Berlin',
      },
      {
        source: 'agent_briefing_preferences',
        field: 'night_start',
        value: '21:30',
      },
      {
        source: 'agent_briefing_preferences',
        field: 'morning_start',
        value: '07:30',
      },
      {
        source: 'agent_briefing_preferences',
        field: 'morning_end',
        value: '11:30',
      },
      {
        source: 'agent_briefing_preferences',
        field: 'language',
        value: 'en',
      },
      {
        source: 'agent_briefing_preferences',
        field: 'notifications_enabled',
        value: true,
      },
    ]);
    expect(page?.nextCursor).toBeNull();
  });

  it('exports per-context briefing preferences at a bounded page size', async () => {
    const { adapters, warehouseCalls } = harness([AGENT_BRIEFING_CONTEXT_PREFERENCE_ROW]);

    const page = await requireAdapter(adapters, 'agent_briefing_context_preferences').readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['context-canary-0'] },
      limit: 1,
    });

    expect(warehouseCalls).toEqual([
      {
        text: expect.stringContaining('FROM agent_briefing_context_preferences'),
        values: ['owner-user', 'context-canary-0', 1],
      },
    ]);
    const query = warehouseCalls[0].text;
    expect(query).toContain('WHERE kilo_user_id = $1');
    expect(query).toContain('context_key > $2::text');
    expect(query).toContain('ORDER BY context_key');
    expect(query).not.toContain('organization_id');
    expect(page?.records).toEqual([
      {
        source: 'agent_briefing_context_preferences',
        id: 'synthetic-context',
        field: 'context_key',
        value: 'synthetic-context',
      },
      {
        source: 'agent_briefing_context_preferences',
        id: 'synthetic-context',
        field: 'enabled',
        value: true,
      },
      {
        source: 'agent_briefing_context_preferences',
        id: 'synthetic-context',
        field: 'model',
        value: 'synthetic/briefing-model',
      },
      {
        source: 'agent_briefing_context_preferences',
        id: 'synthetic-context',
        field: 'max_duration_seconds',
        value: '600',
      },
      {
        source: 'agent_briefing_context_preferences',
        id: 'synthetic-context',
        field: 'max_spend_microdollars',
        value: '2000000',
      },
    ]);
    expect(page?.nextCursor).toEqual({ key: ['synthetic-context'] });
    const adapter = requireAdapter(adapters, 'agent_briefing_context_preferences');
    expect(adapter.pageSize).toBeGreaterThan(1);
  });

  it('keeps per-context briefing preference pages within the 2 MB serialized page budget', async () => {
    const hugeNul = '\u0000'.repeat(500_000);
    const { adapters } = harness([
      {
        ...AGENT_BRIEFING_CONTEXT_PREFERENCE_ROW,
        context_key: hugeNul,
        model: hugeNul,
      },
    ]);
    const adapter = requireAdapter(adapters, 'agent_briefing_context_preferences');
    const page = await adapter.readPage?.({
      ...READ_PAGE_INPUT,
      limit: adapter.pageSize ?? 100,
    });
    const records = page?.records ?? [];

    expect(records).toHaveLength(5);
    const byField = new Map(records.map(record => [record.field, record.value]));
    for (const field of ['context_key', 'model']) {
      const value = byField.get(field);
      expect(typeof value).toBe('string');
      expect(String(value).length).toBeLessThan(hugeNul.length);
      expect(String(value)).toContain('truncated');
    }
    const pageSize = adapter.pageSize ?? Infinity;
    expect(pageSize).toBeLessThanOrEqual(400);
    expect(pageSize * Buffer.byteLength(JSON.stringify(records))).toBeLessThanOrEqual(
      2 * 1024 * 1024
    );
  });

  it('exports bot request steps as valid JSON after truncation', async () => {
    const longSteps = Array.from({ length: 2_000 }, (_, index) => ({
      step: index,
      detail: 'synthetic-step-detail'.repeat(4),
    }));
    const { adapters } = harness([{ ...BOT_REQUEST_ROW, steps: longSteps }]);
    const adapter = requireAdapter(adapters, 'bot_requests');
    const page = await adapter.readPage?.({
      ...READ_PAGE_INPUT,
      limit: adapter.pageSize ?? 100,
    });
    const stepsRecord = page?.records.find(record => record.field === 'steps');
    const steps = String(stepsRecord?.value);

    expect(steps.length).toBeLessThanOrEqual(16_000);
    expect(steps).toContain('truncated');
    expect(JSON.parse(steps)).toMatchObject({ truncated: true });

    const short = await requireAdapter(
      harness([{ ...BOT_REQUEST_ROW, steps: [{ step: 'short' }] }]).adapters,
      'bot_requests'
    ).readPage?.({ ...READ_PAGE_INPUT, limit: 1 });
    const shortSteps = short?.records.find(record => record.field === 'steps')?.value;
    expect(shortSteps).toBe('[{"step":"short"}]');
  });

  it.each([
    'bot_requests',
    'bot_request_cloud_agent_sessions',
    'agent_briefing_snapshots',
    'agent_briefing_preferences',
    'agent_briefing_context_preferences',
  ])('refuses an organization read of %s', async name => {
    const { adapters, warehouseCalls } = harness();

    await expect(requireAdapter(adapters, name).readPage?.(ORG_READ_PAGE_INPUT)).rejects.toThrow(
      'no organization scope'
    );
    expect(warehouseCalls).toEqual([]);
  });

  it('registers all five sources as user-only with no organization query', () => {
    const orgTables = Object.values(sourceQueryDefinitions)
      .filter(definition => definition.scope === 'organization_id = $1')
      .map(definition => definition.table);
    for (const name of [
      'bot_requests',
      'bot_request_cloud_agent_sessions',
      'agent_briefing_snapshots',
      'agent_briefing_preferences',
      'agent_briefing_context_preferences',
    ]) {
      expect(USER_ONLY_SOURCES.has(name)).toBe(true);
      expect(orgTables).not.toContain(name);
    }
  });

  it('probes the new sources and the bot_requests dependency without organization_id', () => {
    const { adapters } = harness();
    const requirements = warehouseRequirements(adapters, 'user');
    const byTable = new Map(requirements.map(item => [item.table, item]));

    expect(byTable.get('bot_requests')?.requiredColumns).toEqual(
      expect.arrayContaining([
        'id',
        'created_by',
        'platform',
        'platform_thread_id',
        'platform_message_id',
        'user_message',
        'status',
        'error_message',
        'model_used',
        'steps',
        'cloud_agent_session_id',
        'response_time_ms',
      ])
    );
    expect(byTable.get('bot_requests')?.requiredColumns).not.toContain('organization_id');

    expect(byTable.get('bot_request_cloud_agent_sessions')?.requiredColumns).toEqual(
      expect.arrayContaining([
        'id',
        'bot_request_id',
        'spawn_group_id',
        'cloud_agent_session_id',
        'kilo_session_id',
        'execution_id',
        'status',
        'mode',
        'github_repo',
        'gitlab_project',
        'callback_step',
        'error_message',
        'final_message',
        'final_message_fetched_at',
        'final_message_error',
        'terminal_at',
        'continuation_started_at',
      ])
    );
    expect(byTable.get('bot_request_cloud_agent_sessions')?.requiredColumns).not.toContain(
      'organization_id'
    );
    expect(byTable.get('bot_request_cloud_agent_sessions')?.dependencies).toEqual([
      { table: 'bot_requests', requiredColumns: ['id', 'created_by'] },
    ]);

    expect(byTable.get('agent_briefing_snapshots')?.requiredColumns).toEqual(
      expect.arrayContaining([
        'id',
        'kilo_user_id',
        'context_key',
        'timezone',
        'language',
        'local_date',
        'captured_at',
        'night_start_at',
        'cutoff_at',
        'morning_end_at',
        'published_at',
        'read_at',
        'dismissed_at',
        'facts',
        'summary',
        'notification_sent_at',
        'expires_at',
      ])
    );
    expect(byTable.get('agent_briefing_snapshots')?.requiredColumns).not.toContain(
      'organization_id'
    );

    expect(byTable.get('agent_briefing_preferences')?.requiredColumns).toEqual(
      expect.arrayContaining([
        'kilo_user_id',
        'timezone',
        'night_start',
        'morning_start',
        'morning_end',
        'language',
        'notifications_enabled',
      ])
    );
    expect(byTable.get('agent_briefing_preferences')?.requiredColumns).not.toContain(
      'organization_id'
    );
    expect(byTable.get('agent_briefing_context_preferences')?.requiredColumns).toEqual(
      expect.arrayContaining([
        'kilo_user_id',
        'context_key',
        'enabled',
        'model',
        'max_duration_seconds',
        'max_spend_microdollars',
      ])
    );
    expect(byTable.get('agent_briefing_context_preferences')?.requiredColumns).not.toContain(
      'organization_id'
    );
  });

  it.each([
    ['bot_requests', BOT_REQUEST_ROW, 10],
    ['bot_request_cloud_agent_sessions', BOT_REQUEST_CLOUD_AGENT_SESSION_ROW, 16],
  ] as const)(
    'keeps %s pages within the 2 MB serialized page budget for unbounded fields',
    async (name, baseRow, fieldCount) => {
      const hugeNul = '\u0000'.repeat(500_000);
      // `id` is a UUID primary key and the ownership columns are neither exported
      // nor free-form user text; leave them intact so only exported text is stressed.
      const nonTextColumns = new Set([
        'id',
        'created_by',
        'organization_id',
        'platform_integration_id',
      ]);
      const hugeStringFields = Object.fromEntries(
        Object.entries(baseRow)
          .filter(
            ([field, value]) =>
              typeof value === 'string' &&
              !field.includes('_at_') &&
              !field.endsWith('_at') &&
              !nonTextColumns.has(field)
          )
          .map(([field]) => [field, hugeNul])
      );
      const row = {
        ...baseRow,
        ...hugeStringFields,
        ...(name === 'bot_requests' ? { steps: hugeNul } : {}),
        // Timestamps must remain valid ISO strings for their readers.
        ...Object.fromEntries(
          Object.entries(baseRow).filter(
            ([field]) => field.includes('_at_') || field.endsWith('_at')
          )
        ),
      };
      const { adapters } = harness([row]);
      const adapter = requireAdapter(adapters, name);
      const page = await adapter.readPage?.({ ...READ_PAGE_INPUT, limit: adapter.pageSize ?? 100 });
      const records = page?.records ?? [];

      expect(records).toHaveLength(fieldCount);
      const worstRowBytes = Buffer.byteLength(JSON.stringify(records));
      const pageSize = adapter.pageSize ?? Infinity;
      expect(pageSize).toBeGreaterThanOrEqual(5);
      expect(pageSize).toBeLessThanOrEqual(10);
      expect(pageSize * worstRowBytes).toBeLessThanOrEqual(2 * 1024 * 1024);

      const byField = new Map(records.map(record => [record.field, record.value]));
      for (const field of name === 'bot_requests'
        ? ['user_message', 'steps', 'error_message']
        : ['final_message', 'error_message', 'final_message_error']) {
        const value = byField.get(field);
        expect(typeof value).toBe('string');
        expect(String(value).length).toBeLessThan(hugeNul.length);
        expect(String(value)).toContain('truncated');
      }
      if (name === 'bot_requests') {
        expect(() => JSON.parse(String(byField.get('steps')))).not.toThrow();
      }
    }
  );

  it('keeps briefing snapshot pages within the 2 MB serialized page budget', () => {
    const id = '00000000-0000-4000-8000-000000000000';
    const largeJson = JSON.stringify({ text: 'x'.repeat(48 * 1024) });
    const worstRowRecords = [
      { source: 'agent_briefing_snapshots', id, field: 'context_key', value: 'context' },
      { source: 'agent_briefing_snapshots', id, field: 'facts', value: largeJson },
      { source: 'agent_briefing_snapshots', id, field: 'summary', value: largeJson },
    ];
    const worstRowBytes = Buffer.byteLength(JSON.stringify({ records: worstRowRecords }));
    const pageSize = requireAdapter(harness().adapters, 'agent_briefing_snapshots').pageSize;
    expect(pageSize).toBe(5);
    expect((pageSize ?? Infinity) * worstRowBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it.each([
    'bot_requests',
    'bot_request_cloud_agent_sessions',
    'agent_briefing_snapshots',
    'agent_briefing_preferences',
    'agent_briefing_context_preferences',
  ])('sanitizes %s read errors without leaking canary values', async name => {
    const canary = 'CANARY_BOT_BRIEFING_READ_ERROR_PII';
    const warehouseQuery: ReplicaQuery = async () => {
      throw new Error(`query failed: ${canary}`);
    };
    const adapters = createSourceAdapters({ warehouseQuery });

    let caught: unknown;
    try {
      await requireAdapter(adapters, name).readPage?.(READ_PAGE_INPUT);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as Error).message)).toContain(canary);
    const serialized = JSON.stringify(safeError(caught));
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain('query');
  });
});

describe('cloud agent workspace metadata export sources', () => {
  const FOLDER_ID = '00000000-0000-4000-8000-000000000001';
  const FOLDER_ROW = {
    id: FOLDER_ID,
    kilo_user_id: 'owner-user',
    organization_id: 'org-canary-1',
    name: 'Canary folder',
    color: 'default',
    position: 2,
    kind: 'manual',
    smart_preset: null,
    sort_mode: 'manual',
    manual_worktree_order: ['wt-canary-1', 'wt-canary-2'],
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-02-01T00:00:00.000Z',
  };
  const WORKTREE_ROW = {
    worktree_id: 'worktree-canary-1',
    kilo_user_id: 'owner-user',
    organization_id: 'org-canary-1',
    version: 2,
    folder_id: FOLDER_ID,
    parent_worktree_id: null,
    base_branch: 'main',
    base_sha: 'abc123',
    git_url: 'https://example.test/canary-repo',
    git_branch: 'feature/canary',
    sidebar_position: 'a0',
    name: 'Canary worktree',
    closed_session_ids: ['session-canary-1'],
    tab_order: ['session-canary-1', 'session-canary-2'],
    last_activity_at: '2026-08-01T00:00:00.000Z',
    session_manifest: [{ session_id: 'session-canary-1', title: 'Synthetic manifest' }],
    deletion_started_at: null,
    deletion_completed_at: null,
    runtime_locations: [],
    deletion_manifest: null,
    deletion_sole_root_session_id: null,
    deleted_session_ids: [],
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-02-01T00:00:00.000Z',
  };

  it('registers both tables in the manifest with paired user and organization scopes', () => {
    const { adapters } = harness();
    for (const name of ['cloud_agent_workspace_folders', 'cloud_agent_worktrees']) {
      expect(Object.keys(SOURCE_MANIFEST)).toContain(name);
      expect(adapters.map(adapter => adapter.name)).toContain(name);
      expect(USER_ONLY_SOURCES.has(name)).toBe(false);
    }
    for (const [table, userQuery, orgQuery] of [
      [
        'cloud_agent_workspace_folders',
        'cloudAgentWorkspaceFolderUserQuery',
        'cloudAgentWorkspaceFolderOrgQuery',
      ],
      ['cloud_agent_worktrees', 'cloudAgentWorktreeUserQuery', 'cloudAgentWorktreeOrgQuery'],
    ] as const) {
      expect(SOURCE_MANIFEST[table].warehouseTable).toBe(table);
      expect(sourceQueryScopes[userQuery]).toBe('kilo_user_id = $1');
      expect(sourceQueryScopes[orgQuery]).toBe('organization_id = $1');
      expect(sourceQueries[userQuery]).toContain('WHERE kilo_user_id = $1');
      expect(sourceQueries[orgQuery]).toContain('WHERE organization_id = $1');
      expect(sourceQueries[orgQuery]).not.toContain('COALESCE(organization_id');
      expect(sourceQueries[orgQuery]).not.toContain('organization_id IS NULL');
    }
  });

  it('probes only the subject owner column and every selected column', () => {
    const { adapters } = harness();
    const requirements = (subject: 'user' | 'organization') =>
      new Map(warehouseRequirements(adapters, subject).map(item => [item.table, item]));

    const user = requirements('user');
    const organization = requirements('organization');
    expect(user.has('cloud_agent_workspace_folders')).toBe(true);
    expect(user.has('cloud_agent_worktrees')).toBe(true);
    expect(organization.has('cloud_agent_workspace_folders')).toBe(true);
    expect(organization.has('cloud_agent_worktrees')).toBe(true);

    for (const [table, fields] of [
      [
        'cloud_agent_workspace_folders',
        [
          'id',
          'name',
          'color',
          'position',
          'kind',
          'smart_preset',
          'sort_mode',
          'manual_worktree_order',
        ],
      ],
      [
        'cloud_agent_worktrees',
        [
          'worktree_id',
          'version',
          'folder_id',
          'parent_worktree_id',
          'base_branch',
          'base_sha',
          'git_url',
          'git_branch',
          'sidebar_position',
          'name',
          'closed_session_ids',
          'tab_order',
          'last_activity_at',
          'session_manifest',
        ],
      ],
    ] as const) {
      expect(user.get(table)?.requiredColumns).toEqual(
        expect.arrayContaining(['kilo_user_id', ...fields])
      );
      expect(user.get(table)?.requiredColumns).not.toContain('organization_id');
      expect(organization.get(table)?.requiredColumns).toEqual(
        expect.arrayContaining(['organization_id', ...fields])
      );
      expect(organization.get(table)?.requiredColumns).not.toContain('kilo_user_id');
      for (const omitted of [
        'created_at',
        'updated_at',
        'deletion_started_at',
        'deletion_completed_at',
        'runtime_locations',
        'deletion_manifest',
        'deletion_sole_root_session_id',
        'deleted_session_ids',
      ]) {
        expect(user.get(table)?.requiredColumns).not.toContain(omitted);
        expect(organization.get(table)?.requiredColumns).not.toContain(omitted);
      }
    }
  });

  it('exports workspace folders for both subjects with keyset paging and no bookkeeping columns', async () => {
    const { adapters, warehouseCalls } = harness([FOLDER_ROW]);
    const adapter = requireAdapter(adapters, 'cloud_agent_workspace_folders');

    const userPage = await adapter.readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['00000000-0000-4000-8000-000000000000'] },
      limit: 7,
    });
    const orgPage = await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    expect(warehouseCalls[0]?.text).toContain('FROM cloud_agent_workspace_folders');
    expect(warehouseCalls[0]?.text).toContain('WHERE kilo_user_id = $1');
    expect(warehouseCalls[0]?.text).toContain('id::text > $2::text');
    expect(warehouseCalls[0]?.text).toContain('ORDER BY id::text');
    expect(warehouseCalls[0]?.text).not.toContain('organization_id');
    expect(warehouseCalls[0]?.text).not.toContain('created_at');
    expect(warehouseCalls[0]?.text).not.toContain('updated_at');
    expect(warehouseCalls[0]?.values).toEqual([
      'owner-user',
      '00000000-0000-4000-8000-000000000000',
      7,
    ]);
    expect(warehouseCalls[1]?.text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1]?.text).not.toContain('WHERE kilo_user_id');
    expect(warehouseCalls[1]?.values).toEqual(['org-1', null, 100]);

    expect(userPage?.records).toEqual([
      {
        source: 'cloud_agent_workspace_folders',
        id: FOLDER_ID,
        field: 'name',
        value: 'Canary folder',
      },
      {
        source: 'cloud_agent_workspace_folders',
        id: FOLDER_ID,
        field: 'color',
        value: 'default',
      },
      {
        source: 'cloud_agent_workspace_folders',
        id: FOLDER_ID,
        field: 'position',
        value: '2',
      },
      {
        source: 'cloud_agent_workspace_folders',
        id: FOLDER_ID,
        field: 'kind',
        value: 'manual',
      },
      {
        source: 'cloud_agent_workspace_folders',
        id: FOLDER_ID,
        field: 'smart_preset',
        value: null,
      },
      {
        source: 'cloud_agent_workspace_folders',
        id: FOLDER_ID,
        field: 'sort_mode',
        value: 'manual',
      },
      {
        source: 'cloud_agent_workspace_folders',
        id: FOLDER_ID,
        field: 'manual_worktree_order',
        value: '["wt-canary-1","wt-canary-2"]',
      },
    ]);
    expect(userPage?.nextCursor).toBeNull();
    expect(orgPage?.records).toHaveLength(7);
    const fields = orgPage?.records.map(record => record.field) ?? [];
    for (const omitted of ['kilo_user_id', 'organization_id', 'created_at', 'updated_at']) {
      expect(fields).not.toContain(omitted);
    }
  });

  it('exports worktrees for both subjects and omits owner and deletion/runtime bookkeeping', async () => {
    const { adapters, warehouseCalls } = harness([WORKTREE_ROW]);
    const adapter = requireAdapter(adapters, 'cloud_agent_worktrees');

    const userPage = await adapter.readPage?.({
      ...READ_PAGE_INPUT,
      cursor: { key: ['worktree-canary-0'] },
      limit: 1,
    });
    const orgPage = await adapter.readPage?.(ORG_READ_PAGE_INPUT);

    const userQuery = warehouseCalls[0]?.text ?? '';
    expect(userQuery).toContain('FROM cloud_agent_worktrees');
    expect(userQuery).toContain('WHERE kilo_user_id = $1');
    expect(userQuery).toContain('worktree_id > $2::text');
    expect(userQuery).toContain('ORDER BY worktree_id');
    expect(userQuery).not.toContain('organization_id');
    for (const omitted of [
      'created_at',
      'updated_at',
      'deletion_started_at',
      'deletion_completed_at',
      'runtime_locations',
      'deletion_manifest',
      'deletion_sole_root_session_id',
      'deleted_session_ids',
    ]) {
      expect(userQuery).not.toContain(omitted);
    }
    expect(warehouseCalls[0]?.values).toEqual(['owner-user', 'worktree-canary-0', 1]);
    expect(warehouseCalls[1]?.text).toContain('WHERE organization_id = $1');
    expect(warehouseCalls[1]?.text).not.toContain('WHERE kilo_user_id');
    expect(warehouseCalls[1]?.values).toEqual(['org-1', null, 100]);

    const fields = userPage?.records.map(record => record.field) ?? [];
    expect(fields).toEqual([
      'version',
      'folder_id',
      'parent_worktree_id',
      'base_branch',
      'base_sha',
      'git_url',
      'git_branch',
      'sidebar_position',
      'name',
      'closed_session_ids',
      'tab_order',
      'last_activity_at',
      'session_manifest',
    ]);
    expect(userPage?.records.every(record => record.id === 'worktree-canary-1')).toBe(true);
    const byField = new Map(userPage?.records.map(record => [record.field, record.value]));
    expect(byField.get('version')).toBe('2');
    expect(byField.get('folder_id')).toBe(FOLDER_ID);
    expect(byField.get('closed_session_ids')).toBe('["session-canary-1"]');
    expect(byField.get('tab_order')).toBe('["session-canary-1","session-canary-2"]');
    expect(byField.get('last_activity_at')).toBe('2026-08-01T00:00:00.000Z');
    expect(JSON.parse(String(byField.get('session_manifest')))).toEqual([
      { session_id: 'session-canary-1', title: 'Synthetic manifest' },
    ]);
    expect(userPage?.nextCursor).toEqual({ key: ['worktree-canary-1'] });
    expect(orgPage?.records).toHaveLength(13);
  });

  it('caps unbounded workspace metadata and keeps serialized pages within the 2 MB budget', async () => {
    const hugeNul = '\u0000'.repeat(500_000);
    const folderRow = {
      ...FOLDER_ROW,
      name: hugeNul,
      manual_worktree_order: [hugeNul],
    };
    const worktreeRow = {
      ...WORKTREE_ROW,
      worktree_id: '\u0000'.repeat(512),
      name: hugeNul,
      base_branch: hugeNul,
      git_url: hugeNul,
      closed_session_ids: [hugeNul],
      tab_order: [hugeNul],
      session_manifest: [{ title: hugeNul }],
    };

    const folderHarness = harness([folderRow]);
    const folderAdapter = requireAdapter(folderHarness.adapters, 'cloud_agent_workspace_folders');
    const folderPage = await folderAdapter.readPage?.({
      ...READ_PAGE_INPUT,
      limit: folderAdapter.pageSize ?? 100,
    });
    const folderRecords = folderPage?.records ?? [];
    const folderSize = folderAdapter.pageSize ?? Infinity;
    expect(folderSize).toBeGreaterThanOrEqual(1);
    expect(folderSize * Buffer.byteLength(JSON.stringify(folderRecords))).toBeLessThanOrEqual(
      2 * 1024 * 1024
    );
    const folderByField = new Map(folderRecords.map(record => [record.field, record.value]));
    for (const field of ['name', 'manual_worktree_order']) {
      expect(String(folderByField.get(field))).toContain('truncated');
      expect(String(folderByField.get(field)).length).toBeLessThan(hugeNul.length);
    }
    expect(JSON.parse(String(folderByField.get('manual_worktree_order')))).toMatchObject({
      truncated: true,
    });

    const worktreeHarness = harness([worktreeRow]);
    const worktreeAdapter = requireAdapter(worktreeHarness.adapters, 'cloud_agent_worktrees');
    const worktreePage = await worktreeAdapter.readPage?.({
      ...READ_PAGE_INPUT,
      limit: worktreeAdapter.pageSize ?? 100,
    });
    const worktreeRecords = worktreePage?.records ?? [];
    const worktreeSize = worktreeAdapter.pageSize ?? Infinity;
    expect(worktreeSize).toBeGreaterThanOrEqual(1);
    expect(worktreeSize * Buffer.byteLength(JSON.stringify(worktreeRecords))).toBeLessThanOrEqual(
      2 * 1024 * 1024
    );
    const worktreeByField = new Map(worktreeRecords.map(record => [record.field, record.value]));
    for (const field of [
      'name',
      'base_branch',
      'git_url',
      'closed_session_ids',
      'tab_order',
      'session_manifest',
    ]) {
      const value = String(worktreeByField.get(field));
      expect(value).toContain('truncated');
      expect(value.length).toBeLessThan(hugeNul.length);
    }
    for (const field of ['closed_session_ids', 'tab_order', 'session_manifest']) {
      expect(JSON.parse(String(worktreeByField.get(field)))).toMatchObject({ truncated: true });
    }
  });

  it.each(['cloud_agent_workspace_folders', 'cloud_agent_worktrees'])(
    'sanitizes %s read errors without leaking canary values',
    async name => {
      const canary = 'CANARY_WORKSPACE_METADATA_READ_ERROR_PII';
      const warehouseQuery: ReplicaQuery = async () => {
        throw new Error(`query failed: ${canary}`);
      };
      const adapters = createSourceAdapters({ warehouseQuery });
      let caught: unknown;
      try {
        await requireAdapter(adapters, name).readPage?.(READ_PAGE_INPUT);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(String((caught as Error).message)).toContain(canary);
      const serialized = JSON.stringify(safeError(caught));
      expect(serialized).not.toContain(canary);
      expect(serialized).not.toContain('query');
    }
  );
});
