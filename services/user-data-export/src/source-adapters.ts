import {
  apiRequestLogBlobKey,
  apiRequestLogBlobSchema as sharedApiRequestLogBlobSchema,
} from '@kilocode/db/schema-types';
import type { UserDataExportSessionTranscriptRequest } from '@kilocode/worker-utils';
import * as z from 'zod';
import { keyCursorValues, type ExportCursor, type KeyCursor } from './contracts';
import { TerminalExportError } from './errors';

export type ExportRecord = {
  source: string;
  field: string;
  value: string | number | boolean | null;
  id?: string;
};

type ExportFieldValue = string | number | boolean | null;
type FieldReaderMap = Record<string, (value: unknown) => ExportFieldValue>;
type FieldValues<Fields extends FieldReaderMap> = {
  [Key in keyof Fields]: ReturnType<Fields[Key]>;
};

/** Parse every field a source exports from its single reader map. */
function readFields<Fields extends FieldReaderMap>(
  fields: Fields,
  row: Record<string, unknown>
): FieldValues<Fields> {
  return Object.fromEntries(
    Object.entries(fields).map(([field, read]) => [field, read(row[field])])
  ) as FieldValues<Fields>;
}

/** Emit one record per field in the source's reader map, in declaration order. */
function fieldRecords<Fields extends FieldReaderMap, Row extends FieldValues<Fields>>(input: {
  source: string;
  fields: Fields;
  row: Row;
  id?: string;
}): ExportRecord[] {
  const values = input.row as Record<string, ExportFieldValue>;
  return Object.keys(input.fields).map(field => ({
    source: input.source,
    ...(input.id === undefined ? {} : { id: input.id }),
    field,
    value: values[field],
  }));
}

/**
 * The shared uncompressed page budget documented beside the page sizes below.
 */
const PAGE_BYTE_BUDGET = 2 * 1024 * 1024;
const FIELD_TRUNCATION_MARKER = '…[truncated]';

/**
 * Cap an exported string field to a fixed number of UTF-16 code units. Bot text and
 * JSON columns are unbounded in the schema, so a single row can otherwise exceed the
 * Worker's page memory budget. Truncated values end in an explicit marker rather than
 * disappearing silently.
 */
function boundedString(
  maxChars: number,
  read: (value: unknown) => string | null
): (value: unknown) => string | null {
  return value => {
    const text = read(value);
    if (text === null || text.length <= maxChars) return text;
    return `${text.slice(0, maxChars - FIELD_TRUNCATION_MARKER.length)}${FIELD_TRUNCATION_MARKER}`;
  };
}

const boundedText = (maxChars: number) => boundedString(maxChars, warehouseText);

/**
 * Cap a serialized JSON field to a fixed number of UTF-16 code units without ever
 * emitting malformed JSON. A value within the cap is preserved verbatim; a longer value
 * is replaced by a small valid JSON wrapper carrying a preview and an explicit
 * `truncated` flag, shrunk until the wrapper itself fits the cap.
 */
function boundedJson(maxChars: number): (value: unknown) => string | null {
  return value => {
    const text = jsonValue(value);
    if (text === null || text.length <= maxChars) return text;
    let previewLength = Math.max(0, maxChars - FIELD_TRUNCATION_MARKER.length);
    for (;;) {
      const preview = `${text.slice(0, previewLength)}${FIELD_TRUNCATION_MARKER}`;
      const wrapped = JSON.stringify({ truncated: true, preview });
      if (wrapped.length <= maxChars) return wrapped;
      if (previewLength === 0) return JSON.stringify({ truncated: true });
      previewLength = Math.max(0, previewLength - (wrapped.length - maxChars));
    }
  };
}

/**
 * Worst-case serialized bytes for one row of a source whose fields are bounded by the
 * supplied limits. NUL is the widest single-character JSON escape, so a value of that
 * length also covers every quote, slash and control-character expansion.
 */
function worstCaseRowBytes(
  source: string,
  fieldLimits: Readonly<Record<string, number>>,
  idMaxChars = 0
): number {
  const id = idMaxChars > 0 ? '\u0000'.repeat(idMaxChars) : '00000000-0000-4000-8000-000000000000';
  const records = Object.entries(fieldLimits).map(([field, maxChars]) => ({
    source,
    id,
    field,
    value: '\u0000'.repeat(maxChars),
  }));
  return new TextEncoder().encode(JSON.stringify(records)).byteLength;
}

function budgetedPageSize(
  source: string,
  fieldLimits: Readonly<Record<string, number>>,
  idMaxChars = 0
): number {
  return Math.max(
    1,
    Math.floor(PAGE_BYTE_BUDGET / worstCaseRowBytes(source, fieldLimits, idMaxChars))
  );
}

/**
 * Contributor-champion rows are associated with a person through the membership's
 * explicit account link, a case-insensitive manual-email match on the contributor profile,
 * or a case-insensitive match between a pull request author email and the warehouse
 * `users` row. The event-email match is how GitHub-synced contributors — whose
 * `manual_email` stays null — are associated with an account on the leaderboard and
 * profile badge. The warehouse `users` table is the snapshot the rest of the export reads;
 * the live primary is never consulted. These predicates are part of the closed scope set
 * below so the query guard can pin each one to its table.
 */
const CONTRIBUTOR_CHAMPION_USER_EMAIL = '(SELECT lower(email) FROM users WHERE user_id = $1)';
const CONTRIBUTOR_CHAMPION_MEMBERSHIP_LINK =
  'SELECT contributor_id FROM contributor_champion_memberships WHERE linked_kilo_user_id = $1';
const CONTRIBUTOR_CHAMPION_MANUAL_EMAIL_MATCH = `lower(manual_email) = ${CONTRIBUTOR_CHAMPION_USER_EMAIL}`;
const CONTRIBUTOR_CHAMPION_EVENT_EMAIL_MATCH = `lower(github_author_email) = ${CONTRIBUTOR_CHAMPION_USER_EMAIL}`;
const CONTRIBUTOR_CHAMPION_EVENT_LINK = `SELECT contributor_id FROM contributor_champion_events WHERE ${CONTRIBUTOR_CHAMPION_EVENT_EMAIL_MATCH}`;

export const CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE = `(linked_kilo_user_id = $1 OR contributor_id IN (SELECT id FROM contributor_champion_contributors WHERE ${CONTRIBUTOR_CHAMPION_MANUAL_EMAIL_MATCH}) OR contributor_id IN (${CONTRIBUTOR_CHAMPION_EVENT_LINK}))`;
export const CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE = `(id IN (${CONTRIBUTOR_CHAMPION_MEMBERSHIP_LINK}) OR ${CONTRIBUTOR_CHAMPION_MANUAL_EMAIL_MATCH} OR id IN (${CONTRIBUTOR_CHAMPION_EVENT_LINK}))`;
export const CONTRIBUTOR_CHAMPION_EVENT_SCOPE = `(contributor_id IN (${CONTRIBUTOR_CHAMPION_MEMBERSHIP_LINK}) OR ${CONTRIBUTOR_CHAMPION_EVENT_EMAIL_MATCH})`;

/** Ownership of a bot request is the person who created it, not a workspace. */
export const BOT_REQUEST_USER_SCOPE = 'created_by = $1';

/**
 * Cloud agent sessions are owned through their parent bot request. The subquery is the
 * reason this source declares a probe dependency on `bot_requests`.
 */
export const BOT_REQUEST_CLOUD_AGENT_SESSION_SCOPE = `bot_request_id IN (SELECT id FROM bot_requests WHERE ${BOT_REQUEST_USER_SCOPE})`;

export type SourcePage = { records: ExportRecord[]; nextCursor: ExportCursor | null };

export type ReplicaQuery = (text: string, values: unknown[]) => Promise<Record<string, unknown>[]>;

/**
 * Whose data an export contains, which is not the same as who asked for it.
 *
 * A user subject selects everything that individual owns, across their personal
 * workspace and any organization workspace they worked in. An organization subject
 * selects the rows carrying that organization's id, which is its workspace: work its
 * members did there, and never what those same members did in their own personal
 * workspace (`organization_id IS NULL`).
 *
 * The two overlap on work done inside an organization, deliberately. That work is both
 * the organization's and the person's.
 *
 * Membership is not part of the subject. The organization tag is on the row itself, so
 * selection never needs a member list: rows from someone who has since left are still
 * the organization's, and a current member's personal workspace still is not. Membership
 * decides only whether the requester may ask, which is settled before a job is created.
 */
export type ExportSubject =
  | { type: 'user'; kiloUserId: string }
  | { type: 'organization'; organizationId: string };

/** The single bind value that scopes every query for a subject. */
export function subjectScopeValue(subject: ExportSubject): string {
  return subject.type === 'user' ? subject.kiloUserId : subject.organizationId;
}

export type SourceAdapter = {
  name: string;
  disabledReason?: string;
  /**
   * The warehouse table this source reads, checked for existence before the export
   * starts. The warehouse is loaded table by table and the export is released ahead of
   * that, so a source can legitimately name a table that does not exist yet.
   *
   * Distinct from `name`, which is what the export file calls the section. They agree
   * for most sources but not for the identity one, which reads `users`.
   */
  warehouseTable?: string;
  /** Overrides the caller's default page size. Set where rows are large. */
  pageSize?: number;
  readPage?: (input: {
    subject: ExportSubject;
    cursor: ExportCursor | null;
    limit: number;
  }) => Promise<SourcePage>;
};

/**
 * The identity section, and every column of it.
 *
 * All from the warehouse, so identity is as of the same moment as every other source
 * rather than showing a name the person changed after the snapshot beside data that
 * predates the change. The primary is no longer read at all: the columns it alone held —
 * account, billing, links, routing identifiers, `signup_ip` — were dropped from the
 * returned set on request, and nothing left needs it.
 *
 * `user_id` is the warehouse's name for the same value the child tables carry as
 * `kilo_user_id`.
 *
 * `posthog_email`, `posthog_name` and `posthog_hosted_domain` are the analytics copies of
 * the person's identity, distinct from the account's own and able to disagree with it,
 * which is why they are returned rather than deduplicated away. The location columns come
 * in two generations: the `posthog_*` set as recorded historically, the `current_posthog_*`
 * set as of the snapshot. Both are kept, because the difference between where someone was
 * and where they are is itself information held about them.
 */
export const IDENTITY_FIELDS = [
  'user_id',
  'email',
  'name',
  'posthog_email',
  'posthog_name',
  'posthog_hosted_domain',
  'posthog_country',
  'posthog_country_name',
  'posthog_city',
  'posthog_region_code',
  'posthog_region_name',
  'posthog_timezone',
  'current_posthog_country',
  'current_posthog_country_name',
  'current_posthog_city',
  'current_posthog_region_code',
  'current_posthog_region_name',
  'current_posthog_timezone',
  'vercel_country',
] as const;

/**
 * The interpolated column list comes from the module constant above, never from caller
 * input, on the same basis as `singleKeyPageQuery` below. The user id is a bind parameter.
 */
const warehouseProfileQuery = {
  query: `SELECT ${IDENTITY_FIELDS.join(', ')}
FROM users
WHERE user_id = $1
LIMIT 1`,
  scope: 'user_id = $1',
  table: 'users',
  columns: IDENTITY_FIELDS,
} as const satisfies SourceQueryDefinition;

/**
 * Every warehouse query below is scoped by a single owner column — `kilo_user_id` or
 * `organization_id` — and ordered on the columns its index already covers, so a page is
 * served from the index with no sort step.
 *
 * Where a cursor column is selected through a cast, the ORDER BY names it
 * TABLE-QUALIFIED. That is load-bearing, not style. A bare name in ORDER BY resolves to a
 * matching SELECT-list output column before it resolves to an input column, so
 * `ORDER BY most_significant_position` binds to `most_significant_position::text AS
 * most_significant_position` — the text cast — and not to the bigint column. Two things
 * broke as a result, and both are silent:
 *
 *   - The page was ordered lexicographically while the cursor tuple in the WHERE clause
 *     compared numerically (WHERE cannot see output aliases). A page's last row was
 *     therefore not its numeric maximum, and the next page's `>` skipped whatever the
 *     text order had deferred — the same row loss the composite cursors below exist to
 *     prevent. Verified live: on `system_prompt_prefix`, 263 org-scoped rows sort
 *     differently under the two orderings.
 *   - No btree can serve a text ordering of a bigint column, so every page bitmap-scanned
 *     and sorted the whole owner's rowset. Measured on a large organization, the startup
 *     cost per page was five orders of magnitude above the qualified form, because
 *     nothing could be returned until all of that owner's rows had been scanned.
 *
 * A qualified name, or any expression such as the `COALESCE` below, is read as an input
 * reference, which is what both the index and the cursor comparison are built on.
 *
 * Neither predicate matches SQL NULL. That bounds each query to one subject, but the two
 * subjects are deliberately NOT disjoint, and a comment claiming otherwise was wrong.
 *
 * A person works in their personal workspace (`organization_id IS NULL`) and in the
 * workspace of any organization they belong to. `kilo_user_id = $1` returns everything
 * they own across both, which is the intent: their export is their work, wherever they
 * did it. `organization_id = $1` returns the organization's workspace only, so a
 * member's personal workspace never appears in it.
 *
 * A row someone created in an organization's workspace therefore belongs to both
 * exports. That overlap is correct rather than a leak.
 *
 * The warehouse expresses this two ways, and only one of them is exclusive. Measured
 * 2026-08-13, asking whether any row carries an organization but no user:
 *
 *     app_builder_projects                   user XOR org
 *     app_builder_messages                   user XOR org
 *     code_indexing_manifest                 user XOR org
 *     deployment_events                      user XOR org
 *     platform_integrations                  user XOR org
 *     cloud_agent_code_reviews               user XOR org
 *     cli_sessions                           both columns set
 *     system_prompt_prefix                   both columns set
 *     microdollar_usage_metadata             both columns set
 *     code_indexing_search                   both columns set
 *     source_embeddings                      both columns set
 *     external_usage_daily                   org is a dimension, not an owner
 *     int_microdollar_usage_enriched         user always set, org optional
 *     microdollar_usage_journal              not measured
 *     security_findings                      user XOR org, by construction
 *
 * `security_findings` earns its XOR from the table rather than from a count: prod carries
 * one partial unique index per owner column, each conditioned on that column being NOT
 * NULL, so `organization_id` is set exactly when `kilo_user_id` is not.
 *
 * `int_microdollar_usage_enriched` is a third shape again: `kilo_user_id` is populated on
 * every row and `organization_id` on a minority of them, so no row can reach an
 * organization export without also reaching that person's own. See `usageEnrichedQueries`.
 *
 * `platform_integrations` is the only entry counted from both ends. Measured 2026-08-14
 * across the whole table: every row carries exactly one of the two owners, with none
 * carrying both and none carrying neither. The XOR is exact rather than typical.
 *
 * `microdollar_usage_journal` carries the same owner pair as the other microdollar
 * tables, but the count above was never rerun for it, so it is left blank rather than
 * assumed to be 0. Nothing in the export depends on the answer: both predicates are the
 * standard ones and neither matches NULL, so an unowned row reaches nobody either way.
 * The entry is here so the gap is visible rather than looking like an omission.
 *
 * Where the table says XOR, an organization can own a row outright with no user attached,
 * so `kilo_user_id = $1` genuinely skips those. Where it says both, every row names a user,
 * so an organization-workspace row matches both predicates. Both outcomes are intended;
 * the difference is in what the source model records, not in the export's rules.
 *
 * `external_usage_daily` does not fit the question the table asks. Its `organization_id`
 * names the workspace a country was seen under, not an alternative owner of the row, so
 * "an organization but no user" is not a defect there but an ordinary anonymous row. Both
 * scopes still read it, and the column the scope does not pin becomes a cursor column and
 * an exported field.
 *
 * `enrichment_data`, `audiences`, `orb_customer`, `impact_advocate_participants` and
 * `user_feedback` are absent from that table because they have neither reading: none
 * carries an organization column, so all are user-only and an organization export never
 * asks for them. See `USER_ONLY_SOURCES`.
 *
 * `code_indexing_search` and `source_embeddings` are the entries whose 0 is a schema
 * guarantee rather than a count: both owner columns are `notNull()` on each table, so no
 * row can carry one without the other. `code_indexing_manifest` sits at the opposite
 * extreme, which is why sources this adjacent are read so differently.
 *
 * `code_indexing_manifest` is the strongest form of the first case, and it qualifies the
 * "everything they own across both" above: indexing under an organization writes
 * `kilo_user_id` as NULL outright, so a person's own export carries their personal
 * indexing only and the organization's export carries the rest. It is also the one table
 * whose `organization_id` is not always an organization — see `codeIndexingQueries`, which
 * is where that column's two readings are set out.
 *
 * The warehouse is itself a point-in-time snapshot, cut at the load cutoff before the
 * export ever reads it, so there is no `snapshot_at` bound to apply here — and since the
 * timestamp columns were dropped from the returned set on request, no source now exports
 * one either.
 */
export const SCOPE_COLUMNS = { user: 'kilo_user_id', organization: 'organization_id' } as const;

/** The single-subject predicate for an owner column in `SCOPE_COLUMNS`. */
function ownerScopePredicate(scope: keyof typeof SCOPE_COLUMNS): ScopePredicate {
  return `${SCOPE_COLUMNS[scope]} = $1`;
}

/**
 * A keyset page over a table whose own `id` is unique, defined once so a change to the
 * predicate cannot reach some sources and miss others.
 *
 * The cursor column is fixed at `id` rather than parameterised: every source that once
 * needed a different key now has its own builder, because each turned out to need a
 * composite cursor rather than a differently named single one.
 *
 * `table`, `columns` and `scope` are module constants below, never caller input; `scope`
 * in particular is indexed out of `SCOPE_COLUMNS` rather than passed as a string, so no
 * call site can name a column of its own. The subject id and the cursor are always bind
 * parameters, so nothing user-supplied is interpolated.
 */
function singleKeyPageQuery(input: {
  table: string;
  columns: readonly string[];
  scope: keyof typeof SCOPE_COLUMNS;
}): SourceQueryDefinition {
  const columns = input.columns.join(', ');
  return {
    query: `SELECT ${columns}
FROM ${input.table}
WHERE ${SCOPE_COLUMNS[input.scope]} = $1
  AND ($2::text IS NULL OR id > $2::text)
ORDER BY id
LIMIT $3`,
    scope: ownerScopePredicate(input.scope),
    table: input.table,
    columns: input.columns,
  };
}

/**
 * Both subject variants of one source, so an adapter picks by subject type rather than
 * branching on a predicate it assembles itself.
 */
function subjectPageQueries(input: {
  table: string;
  columns: readonly string[];
}): Record<ExportSubject['type'], SourceQueryDefinition> {
  return {
    user: singleKeyPageQuery({ ...input, scope: 'user' }),
    organization: singleKeyPageQuery({ ...input, scope: 'organization' }),
  };
}

/**
 * The journal sources share one composite keyset page over
 * `(most_significant_position, least_significant_position)`. Defining it once keeps the
 * cursor predicate, table-qualified ordering, and `$1`–`$4` bind positions from drifting
 * between sources.
 *
 * The ORDER BY must stay table-qualified: both position columns are selected through a
 * `::text` cast under their own names, so a bare name there sorts the page as text while
 * the cursor compares as bigint. See the note on `SCOPE_COLUMNS`.
 *
 * `table` and `columns` are module constants, never caller input; `scope` is indexed out of
 * `SCOPE_COLUMNS` rather than passed as a string. The subject id, both cursor values, and
 * the limit are always bind parameters.
 */
function compositePositionPageQuery(input: {
  table: string;
  columns: readonly string[];
  scope: keyof typeof SCOPE_COLUMNS;
}): SourceQueryDefinition {
  const columns = input.columns.join(', ');
  return {
    query: `SELECT ${columns},
  most_significant_position::text AS most_significant_position,
  least_significant_position::text AS least_significant_position
FROM ${input.table}
WHERE ${SCOPE_COLUMNS[input.scope]} = $1
  AND ($2::bigint IS NULL
    OR (most_significant_position, least_significant_position) > ($2::bigint, $3::bigint))
ORDER BY ${input.table}.most_significant_position,
  ${input.table}.least_significant_position
LIMIT $4`,
    scope: ownerScopePredicate(input.scope),
    table: input.table,
    columns: [...input.columns, 'most_significant_position', 'least_significant_position'],
  };
}

/** Both subject variants of one composite-position journal source. */
function compositePositionQueries(input: {
  table: string;
  columns: readonly string[];
}): Record<ExportSubject['type'], SourceQueryDefinition> {
  return {
    user: compositePositionPageQuery({ ...input, scope: 'user' }),
    organization: compositePositionPageQuery({ ...input, scope: 'organization' }),
  };
}

/**
 * A composite keyset page over the primary key's text columns, in key order. Used by
 * tables whose key is a composite of text identifiers rather than a single `id` or a
 * numeric journal position. The scope column is the single subject predicate; any key
 * column not covered by that predicate is also selected so its cursor can round-trip
 * without being emitted as a field.
 */
function compositeTextPageQuery(input: {
  table: string;
  columns: readonly string[];
  keyColumns: readonly string[];
  scope: keyof typeof SCOPE_COLUMNS;
}): SourceQueryDefinition {
  const columns = [...new Set(input.columns)].join(', ');
  const key = input.keyColumns.join(', ');
  const keyPlaceholders = input.keyColumns.map((_, index) => `$${index + 2}::text`).join(', ');
  const limitPlaceholder = `$${input.keyColumns.length + 2}`;
  return {
    query: `SELECT ${columns}
FROM ${input.table}
WHERE ${SCOPE_COLUMNS[input.scope]} = $1
  AND ($2::text IS NULL OR (${key}) > (${keyPlaceholders}))
ORDER BY ${input.keyColumns.map(column => `${input.table}.${column}`).join(', ')}
LIMIT ${limitPlaceholder}`,
    scope: ownerScopePredicate(input.scope),
    table: input.table,
    columns: [...new Set(input.columns)],
  };
}

function compositeTextQueries(input: {
  table: string;
  columns: readonly string[];
  keyColumns: readonly string[];
}): Record<ExportSubject['type'], SourceQueryDefinition> {
  return {
    user: compositeTextPageQuery({ ...input, scope: 'user' }),
    organization: compositeTextPageQuery({ ...input, scope: 'organization' }),
  };
}

/**
 * A single-key text page over a table whose key is a text identifier rather than a
 * UUID `id`. Used by tables whose primary key is a text id, optionally cast through
 * `id::text` for ordering. `keyExpression` and `columns` are module constants, never
 * caller input; the subject id, cursor and limit are bind parameters.
 */
function textKeyPageQuery(input: {
  table: string;
  keyExpression: string;
  columns: readonly string[];
  scope: keyof typeof SCOPE_COLUMNS;
}): SourceQueryDefinition {
  const columns = input.columns.join(', ');
  return {
    query: `SELECT ${columns}
FROM ${input.table}
WHERE ${SCOPE_COLUMNS[input.scope]} = $1
  AND ($2::text IS NULL OR ${input.keyExpression} > $2::text)
ORDER BY ${input.keyExpression}
LIMIT $3`,
    scope: ownerScopePredicate(input.scope),
    table: input.table,
    columns: input.columns,
  };
}

function textKeyQueries(input: {
  table: string;
  keyExpression: string;
  columns: readonly string[];
}): Record<ExportSubject['type'], SourceQueryDefinition> {
  return {
    user: textKeyPageQuery({ ...input, scope: 'user' }),
    organization: textKeyPageQuery({ ...input, scope: 'organization' }),
  };
}

/** No sync metadata in the projection, by request. See `messageQueries` below. */
const APP_BUILDER_PROJECT_FIELDS = {
  title: value => nullableString(value, 'title'),
} satisfies FieldReaderMap;

const APP_BUILDER_PROJECT_COLUMNS = ['id', ...Object.keys(APP_BUILDER_PROJECT_FIELDS)];

const projectQueries = subjectPageQueries({
  table: 'app_builder_projects',
  columns: APP_BUILDER_PROJECT_COLUMNS,
});

/**
 * Retained API request log metadata. The bodies live in R2 under a key derived from
 * `created_at` and `id`; see `apiRequestLogBlobKey` and the adapter below.
 */
const API_REQUEST_LOG_FIELDS = {
  created_at: value => isoTimestamp(value, 'created_at'),
  generation_id: value => nullableString(value, 'generation_id'),
  session_id: value => nullableString(value, 'session_id'),
  requested_model: value => requiredString(value, 'requested_model'),
} satisfies FieldReaderMap;

const API_REQUEST_LOG_COLUMNS = ['id', ...Object.keys(API_REQUEST_LOG_FIELDS)];

const apiRequestLogQueries = subjectPageQueries({
  table: 'api_request_log_2',
  columns: API_REQUEST_LOG_COLUMNS,
});

/** No sync metadata in the projection, by request. */
const MESSAGE_FIELDS = { data: jsonValue } satisfies FieldReaderMap;

const MESSAGE_COLUMNS = ['id', ...Object.keys(MESSAGE_FIELDS)];

const messageQueries = subjectPageQueries({
  table: 'app_builder_messages',
  columns: MESSAGE_COLUMNS,
});

/**
 * The source is a journal, so a session appears once per recorded change rather
 * than once overall, and session_id repeats. The journal position pair is therefore
 * the cursor: a cursor on session_id would skip the rest of a session whenever a
 * page boundary landed mid-session.
 *
 * Every journal row is exported rather than collapsed to one row per session.
 * Measured on a real account, a meaningful share of sessions carry values that
 * change across their rows, so collapsing would silently drop titles and branches
 * the user actually had. Each record is keyed by its journal position so repeated values read as a
 * timeline instead of looking like duplication, and session_id is exported so rows
 * belonging to one session can be grouped.
 *
 * The shared builder keeps the ORDER BY table-qualified; see `compositePositionPageQuery`.
 */
/**
 * Every exported field of a session journal row, paired with its column reader. The
 * position pair is the cursor and is read separately below.
 */
const CLI_SESSIONS_FIELDS = {
  session_id: value => nullableString(value, 'session_id'),
  title: value => nullableString(value, 'title'),
  git_url: value => nullableString(value, 'git_url'),
  git_branch: value => nullableString(value, 'git_branch'),
} satisfies FieldReaderMap;

const cliSessionQueries = compositePositionQueries({
  table: 'cli_sessions',
  columns: Object.keys(CLI_SESSIONS_FIELDS),
});

/** A PostgreSQL text array as JSON text, or a plain string when already flattened. */
function warehouseTextArray(value: unknown): string | null {
  if (Array.isArray(value)) {
    return JSON.stringify(value.map(item => (typeof item === 'string' ? item : String(item))));
  }
  return warehouseText(value);
}

function optionalTimestamp(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : nullableTimestamp(value, field);
}

/**
 * Every exported field of a v2 session, paired with its column reader. The two owner
 * columns (`kilo_user_id`, `organization_id`) are omitted from the returned fields. The
 * primary key `(session_id, kilo_user_id)` is the keyset cursor; `kilo_user_id` is read
 * only to carry that cursor and is never emitted.
 */
const CLI_SESSIONS_V2_FIELDS: Record<string, (value: unknown) => string | number | boolean | null> =
  {
    session_id: warehouseText,
    version: warehouseIntegerText,
    title: warehouseText,
    public_id: warehouseText,
    parent_session_id: warehouseText,
    profile_id: warehouseText,
    cloud_agent_session_id: warehouseText,
    cloud_agent_session_scope_id: warehouseText,
    cloud_agent_worktree_id: warehouseText,
    ingest_scope_revision: warehouseText,
    created_on_platform: warehouseText,
    git_url: warehouseText,
    git_branch: warehouseText,
    platform: warehouseText,
    pr_url: warehouseText,
    pr_number: warehouseIntegerText,
    pr_head_ref: warehouseText,
    pr_head_sha: warehouseText,
    pr_link_verified_at: value => optionalTimestamp(value, 'pr_link_verified_at'),
    status: warehouseText,
    status_updated_at: value => optionalTimestamp(value, 'status_updated_at'),
    status_transition_id: warehouseText,
    last_activity_at: value => optionalTimestamp(value, 'last_activity_at'),
    total_cost_microdollars: warehouseIntegerText,
    live_summary: jsonValue,
    briefing_excerpt: jsonValue,
    briefing_excerpt_scope_changed_at: value =>
      optionalTimestamp(value, 'briefing_excerpt_scope_changed_at'),
    created_at: value => optionalTimestamp(value, 'created_at'),
    updated_at: value => optionalTimestamp(value, 'updated_at'),
  };

const CLI_SESSIONS_V2_KEY_COLUMNS = ['session_id', 'kilo_user_id'] as const;

const CLI_SESSIONS_V2_COLUMNS = [
  ...Object.keys(CLI_SESSIONS_V2_FIELDS),
  ...CLI_SESSIONS_V2_KEY_COLUMNS,
];

const cliSessionsV2Queries = compositeTextQueries({
  table: 'cli_sessions_v2',
  columns: CLI_SESSIONS_V2_COLUMNS,
  keyColumns: CLI_SESSIONS_V2_KEY_COLUMNS,
});

/**
 * Every exported field of a closed turn. The owner columns are omitted; the composite
 * primary key `(kilo_user_id, session_id, turn_message_id)` is the keyset cursor.
 */
const SESSION_CLOSED_TURNS_FIELDS: Record<
  string,
  (value: unknown) => string | number | boolean | null
> = {
  session_id: warehouseText,
  turn_message_id: warehouseText,
  closed_at: value => optionalTimestamp(value, 'closed_at'),
  reason: warehouseText,
  requested_model: jsonValue,
  auto: warehouseBoolean,
  continuation_message_ids: warehouseTextArray,
};

const SESSION_CLOSED_TURNS_KEY_COLUMNS = ['kilo_user_id', 'session_id', 'turn_message_id'] as const;

const SESSION_CLOSED_TURNS_COLUMNS = [
  ...Object.keys(SESSION_CLOSED_TURNS_FIELDS),
  ...SESSION_CLOSED_TURNS_KEY_COLUMNS,
];

const sessionClosedTurnsQueries = compositeTextQueries({
  table: 'session_closed_turns',
  columns: SESSION_CLOSED_TURNS_COLUMNS,
  keyColumns: SESSION_CLOSED_TURNS_KEY_COLUMNS,
});

/**
 * The export's third journal, and the one whose repeating key is worst: `payload_id`
 * repeats several times per review, once per journal event. A cursor on it would skip the
 * rest of a review at any page boundary inside one. The position pair is the cursor,
 * measured unique across the table and monotonic, and
 * both warehouse indexes lead with an owner column and continue into it.
 *
 * `payload_id` is exported as a field rather than used as a key, so the rows belonging to
 * one review can still be grouped. Same division as `cli_sessions` makes between
 * `session_id` and its positions.
 *
 * User XOR org: `schema.ts` requires exactly one of the two, corroborated by the
 * account-deletion transaction erasing these rows by `owned_by_user_id`
 * (`user/index.ts:1338`). Rows carrying no user belong to an organization alone.
 *
 * The ORDER BY stays table-qualified through `compositePositionPageQuery`.
 *
 * The `ddl` row needs no special handling, and that is measured rather than assumed. The
 * journal envelope — `event_type`, `seen_at`, `sf_metadata` — was dropped when the table
 * was narrowed to ten columns on 2026-08-14, and `event_type` was the only thing that
 * named the single schema-change row, so nothing here can skip it by name. It does not
 * need to. Measured 2026-08-15 across the table: the sole payload-less row is also the sole
 * row carrying neither owner, and no payload-less row carries an owner. Both scope
 * predicates therefore already exclude it on the same terms as any other unowned row,
 * since neither matches NULL. It reaches nobody, and no filter stands in for the column
 * that was dropped.
 */
const CLOUD_AGENT_CODE_REVIEW_FIELDS = {
  payload_id: warehouseText,
  repo_full_name: warehouseText,
  pr_url: warehouseText,
  pr_title: warehouseText,
  base_ref: warehouseText,
  previous_summary_body: warehouseText,
} satisfies FieldReaderMap;

const cloudAgentCodeReviewQueries = compositePositionQueries({
  table: 'cloud_agent_code_reviews',
  columns: Object.keys(CLOUD_AGENT_CODE_REVIEW_FIELDS),
});

/**
 * Feedback a person submitted on a Cloud Agent session, including the recent
 * conversation messages attached to the submission.
 *
 * The row is exported in two subject variants. A personal export is scoped to
 * `kilo_user_id` and includes feedback submitted in personal and organization
 * workspaces; an organization export is scoped to `organization_id`. The owner
 * columns are not returned, consistent with every other owned-row source.
 */
const CLOUD_AGENT_FEEDBACK_FIELDS: Record<
  string,
  (value: unknown) => string | number | boolean | null
> = {
  cloud_agent_session_id: warehouseText,
  session_type: warehouseText,
  model: warehouseText,
  repository: warehouseText,
  is_streaming: warehouseBoolean,
  message_count: warehouseIntegerText,
  feedback_text: warehouseText,
  recent_messages: jsonValue,
};

const CLOUD_AGENT_FEEDBACK_COLUMNS = ['id', ...Object.keys(CLOUD_AGENT_FEEDBACK_FIELDS)];

const cloudAgentFeedbackQueries = subjectPageQueries({
  table: 'cloud_agent_feedback',
  columns: CLOUD_AGENT_FEEDBACK_COLUMNS,
});

/**
 * Cloud Agent workspace folders, which organize the user's and organizations' Cloud Agent
 * worktrees. Owner columns and bookkeeping timestamps are omitted. The
 * `manual_worktree_order` text array is capped so one folder cannot exceed the page
 * budget, and folders are keyed by the UUID `id` rendered as text for deterministic
 * ordering.
 */
const CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS = {
  name: 512,
  color: 64,
  position: 32,
  kind: 64,
  smart_preset: 64,
  sort_mode: 64,
  manual_worktree_order: 16_000,
} as const;

const CLOUD_AGENT_WORKSPACE_FOLDER_FIELDS = {
  name: boundedText(CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS.name),
  color: boundedText(CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS.color),
  position: boundedString(CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS.position, warehouseIntegerText),
  kind: boundedText(CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS.kind),
  smart_preset: boundedText(CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS.smart_preset),
  sort_mode: boundedText(CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS.sort_mode),
  manual_worktree_order: boundedJson(
    CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS.manual_worktree_order
  ),
} satisfies FieldReaderMap;

const CLOUD_AGENT_WORKSPACE_FOLDER_COLUMNS = [
  'id',
  ...Object.keys(CLOUD_AGENT_WORKSPACE_FOLDER_FIELDS),
];

const cloudAgentWorkspaceFolderQueries = textKeyQueries({
  table: 'cloud_agent_workspace_folders',
  keyExpression: 'id::text',
  columns: CLOUD_AGENT_WORKSPACE_FOLDER_COLUMNS,
});

/**
 * Cloud Agent worktrees, the durable workspaces a user or organization works in. Owner
 * columns and internal deletion/runtime bookkeeping are omitted. Unbounded text arrays,
 * timestamps and the session manifest are capped with explicit truncation markers so a
 * page stays within the export's byte budget. The text primary key `worktree_id` is the
 * keyset cursor and record id.
 */
const CLOUD_AGENT_WORKTREE_FIELD_LIMITS = {
  version: 32,
  folder_id: 64,
  parent_worktree_id: 512,
  base_branch: 512,
  base_sha: 512,
  git_url: 2_048,
  git_branch: 512,
  sidebar_position: 512,
  name: 512,
  closed_session_ids: 16_000,
  tab_order: 16_000,
  last_activity_at: 32,
  session_manifest: 32_000,
} as const;

const CLOUD_AGENT_WORKTREE_FIELDS = {
  version: boundedString(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.version, warehouseIntegerText),
  folder_id: boundedText(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.folder_id),
  parent_worktree_id: boundedText(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.parent_worktree_id),
  base_branch: boundedText(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.base_branch),
  base_sha: boundedText(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.base_sha),
  git_url: boundedText(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.git_url),
  git_branch: boundedText(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.git_branch),
  sidebar_position: boundedText(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.sidebar_position),
  name: boundedText(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.name),
  closed_session_ids: boundedJson(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.closed_session_ids),
  tab_order: boundedJson(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.tab_order),
  last_activity_at: boundedString(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.last_activity_at, value =>
    optionalTimestamp(value, 'last_activity_at')
  ),
  session_manifest: boundedJson(CLOUD_AGENT_WORKTREE_FIELD_LIMITS.session_manifest),
} satisfies FieldReaderMap;

const CLOUD_AGENT_WORKTREE_COLUMNS = ['worktree_id', ...Object.keys(CLOUD_AGENT_WORKTREE_FIELDS)];

const cloudAgentWorktreeQueries = textKeyQueries({
  table: 'cloud_agent_worktrees',
  keyExpression: 'worktree_id',
  columns: CLOUD_AGENT_WORKTREE_COLUMNS,
});

/**
 * Free-form feedback submitted directly by a person, including its arbitrary
 * context JSON. User-only: the table has no organization column. See
 * `USER_ONLY_SOURCES`.
 */
const USER_FEEDBACK_FIELDS: Record<string, (value: unknown) => string | number | boolean | null> = {
  feedback_text: warehouseText,
  feedback_for: warehouseText,
  feedback_batch: warehouseText,
  source: warehouseText,
  context_json: jsonValue,
};

const USER_FEEDBACK_COLUMNS = ['id', ...Object.keys(USER_FEEDBACK_FIELDS)];

const userFeedbackQuery = singleKeyPageQuery({
  table: 'user_feedback',
  columns: USER_FEEDBACK_COLUMNS,
  scope: 'user',
});

/**
 * Reported chat messages submitted from the app, including their bounded message
 * and signature JSON. User-only: the table has no organization column. See
 * `USER_ONLY_SOURCES`.
 */
const APP_REPORTED_MESSAGE_FIELDS: Record<
  string,
  (value: unknown) => string | number | boolean | null
> = {
  report_type: warehouseText,
  signature: jsonValue,
  message: jsonValue,
  cli_session_id: warehouseText,
  mode: warehouseText,
  model: warehouseText,
};

const APP_REPORTED_MESSAGE_COLUMNS = ['report_id', ...Object.keys(APP_REPORTED_MESSAGE_FIELDS)];

const appReportedMessageQuery = {
  query: `SELECT ${APP_REPORTED_MESSAGE_COLUMNS.join(', ')}
FROM app_reported_messages
WHERE kilo_user_id = $1
  AND ($2::text IS NULL OR report_id::text > $2::text)
ORDER BY report_id::text
LIMIT $3`,
  scope: ownerScopePredicate('user'),
  table: 'app_reported_messages',
  columns: APP_REPORTED_MESSAGE_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * User-authored to-do lists. User-only: a list may name an organization workspace as
 * its origin, but it belongs to the individual whose account owns it, and organization
 * exports never expose a member's private to-dos. See `USER_ONLY_SOURCES`.
 */
const TODO_LISTS_FIELDS = {
  name: warehouseText,
  emoji: warehouseText,
  git_url: warehouseText,
  mode: warehouseText,
  model: warehouseText,
  variant: warehouseText,
  position: warehouseText,
  archived_at: value => optionalTimestamp(value, 'archived_at'),
} satisfies FieldReaderMap;

const TODO_LISTS_COLUMNS = ['id', ...Object.keys(TODO_LISTS_FIELDS)];

const todoListQuery = {
  query: `SELECT ${TODO_LISTS_COLUMNS.join(', ')}
FROM todo_lists
WHERE kilo_user_id = $1
  AND ($2::text IS NULL OR id::text > $2::text)
ORDER BY id::text
LIMIT $3`,
  scope: ownerScopePredicate('user'),
  table: 'todo_lists',
  columns: TODO_LISTS_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * User-authored to-do items, including their bounded free-form notes. User-only: the
 * table has no organization column. See `USER_ONLY_SOURCES`.
 */
const TODO_ITEMS_FIELDS = {
  list_id: warehouseText,
  title: warehouseText,
  notes: warehouseText,
  done_at: value => optionalTimestamp(value, 'done_at'),
  position: warehouseText,
} satisfies FieldReaderMap;

const TODO_ITEMS_COLUMNS = ['id', ...Object.keys(TODO_ITEMS_FIELDS)];

const todoItemQuery = {
  query: `SELECT ${TODO_ITEMS_COLUMNS.join(', ')}
FROM todo_items
WHERE kilo_user_id = $1
  AND ($2::text IS NULL OR id::text > $2::text)
ORDER BY id::text
LIMIT $3`,
  scope: ownerScopePredicate('user'),
  table: 'todo_items',
  columns: TODO_ITEMS_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * Links between a user's to-do items and their Cloud Agent sessions. User-only: the
 * table has no organization column. See `USER_ONLY_SOURCES`.
 */
const TODO_ITEM_SESSIONS_FIELDS = {
  todo_item_id: warehouseText,
  session_id: warehouseText,
  origin: warehouseText,
  linked_at: value => optionalTimestamp(value, 'linked_at'),
} satisfies FieldReaderMap;

const TODO_ITEM_SESSIONS_KEY_COLUMNS = ['session_id', 'kilo_user_id'] as const;

const TODO_ITEM_SESSIONS_COLUMNS = [
  ...Object.keys(TODO_ITEM_SESSIONS_FIELDS),
  ...TODO_ITEM_SESSIONS_KEY_COLUMNS,
];

const todoItemSessionQuery = compositeTextPageQuery({
  table: 'todo_item_sessions',
  columns: TODO_ITEM_SESSIONS_COLUMNS,
  keyColumns: TODO_ITEM_SESSIONS_KEY_COLUMNS,
  scope: 'user',
});

/**
 * Bot requests created by a person, including the prompt they sent and the steps
 * recorded for it. User-only: ownership is `created_by`, and an organization export
 * never exposes a member's bot conversation. `created_by` is declared for the probe but
 * neither selected nor emitted. The text and JSON columns are unbounded in the schema,
 * so every exported value is capped with an explicit truncation marker. See
 * `USER_ONLY_SOURCES`.
 */
const BOT_REQUEST_FIELD_LIMITS = {
  platform: 512,
  platform_thread_id: 512,
  platform_message_id: 512,
  user_message: 12_000,
  status: 512,
  error_message: 2_000,
  model_used: 512,
  steps: 16_000,
  cloud_agent_session_id: 512,
  response_time_ms: 32,
} as const;

const BOT_REQUEST_FIELDS = {
  platform: boundedText(BOT_REQUEST_FIELD_LIMITS.platform),
  platform_thread_id: boundedText(BOT_REQUEST_FIELD_LIMITS.platform_thread_id),
  platform_message_id: boundedText(BOT_REQUEST_FIELD_LIMITS.platform_message_id),
  user_message: boundedText(BOT_REQUEST_FIELD_LIMITS.user_message),
  status: boundedText(BOT_REQUEST_FIELD_LIMITS.status),
  error_message: boundedText(BOT_REQUEST_FIELD_LIMITS.error_message),
  model_used: boundedText(BOT_REQUEST_FIELD_LIMITS.model_used),
  steps: boundedJson(BOT_REQUEST_FIELD_LIMITS.steps),
  cloud_agent_session_id: boundedText(BOT_REQUEST_FIELD_LIMITS.cloud_agent_session_id),
  response_time_ms: boundedString(BOT_REQUEST_FIELD_LIMITS.response_time_ms, warehouseIntegerText),
} satisfies FieldReaderMap;

const BOT_REQUEST_COLUMNS = ['id', ...Object.keys(BOT_REQUEST_FIELDS)];
const BOT_REQUEST_QUERY_COLUMNS = [...BOT_REQUEST_COLUMNS, 'created_by'];

const botRequestUserQuery = {
  query: `SELECT ${BOT_REQUEST_COLUMNS.join(', ')}
FROM bot_requests
WHERE created_by = $1
  AND ($2::text IS NULL OR id::text > $2::text)
ORDER BY id::text
LIMIT $3`,
  scope: BOT_REQUEST_USER_SCOPE,
  table: 'bot_requests',
  columns: BOT_REQUEST_QUERY_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * Cloud agent sessions spawned by a person's bot requests, including their final
 * message and result metadata. User-only: ownership is resolved through the parent
 * `bot_requests` row. Text fields carry the same export-side cap as bot requests. See
 * `USER_ONLY_SOURCES`.
 */
const BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS = {
  bot_request_id: 512,
  spawn_group_id: 512,
  cloud_agent_session_id: 512,
  kilo_session_id: 512,
  execution_id: 512,
  status: 512,
  mode: 512,
  github_repo: 512,
  gitlab_project: 512,
  callback_step: 32,
  error_message: 2_000,
  final_message: 24_576,
  final_message_fetched_at: 32,
  final_message_error: 2_000,
  terminal_at: 32,
  continuation_started_at: 32,
} as const;

const BOT_REQUEST_CLOUD_AGENT_SESSION_FIELDS = {
  bot_request_id: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.bot_request_id),
  spawn_group_id: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.spawn_group_id),
  cloud_agent_session_id: boundedText(
    BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.cloud_agent_session_id
  ),
  kilo_session_id: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.kilo_session_id),
  execution_id: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.execution_id),
  status: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.status),
  mode: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.mode),
  github_repo: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.github_repo),
  gitlab_project: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.gitlab_project),
  callback_step: boundedString(
    BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.callback_step,
    warehouseIntegerText
  ),
  error_message: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.error_message),
  final_message: boundedText(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.final_message),
  final_message_fetched_at: boundedString(
    BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.final_message_fetched_at,
    value => optionalTimestamp(value, 'final_message_fetched_at')
  ),
  final_message_error: boundedText(
    BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.final_message_error
  ),
  terminal_at: boundedString(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.terminal_at, value =>
    optionalTimestamp(value, 'terminal_at')
  ),
  continuation_started_at: boundedString(
    BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS.continuation_started_at,
    value => optionalTimestamp(value, 'continuation_started_at')
  ),
} satisfies FieldReaderMap;

const BOT_REQUEST_CLOUD_AGENT_SESSION_COLUMNS = [
  'id',
  ...Object.keys(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELDS),
];

const botRequestCloudAgentSessionUserQuery = {
  query: `SELECT ${BOT_REQUEST_CLOUD_AGENT_SESSION_COLUMNS.join(', ')}
FROM bot_request_cloud_agent_sessions
WHERE ${BOT_REQUEST_CLOUD_AGENT_SESSION_SCOPE}
  AND ($2::text IS NULL OR id::text > $2::text)
ORDER BY id::text
LIMIT $3`,
  scope: BOT_REQUEST_CLOUD_AGENT_SESSION_SCOPE,
  table: 'bot_request_cloud_agent_sessions',
  columns: BOT_REQUEST_CLOUD_AGENT_SESSION_COLUMNS,
  dependencies: [{ table: 'bot_requests', columns: ['id', 'created_by'] }],
} as const satisfies SourceQueryDefinition;

/**
 * Morning briefing snapshots generated for a person, including their facts and
 * summary JSON. User-only: ownership is `kilo_user_id`, and internal scheduling and
 * bookkeeping columns are deliberately omitted. See `USER_ONLY_SOURCES`.
 */
const AGENT_BRIEFING_SNAPSHOT_FIELDS = {
  context_key: warehouseText,
  timezone: warehouseText,
  language: warehouseText,
  local_date: warehouseText,
  captured_at: value => optionalTimestamp(value, 'captured_at'),
  night_start_at: value => optionalTimestamp(value, 'night_start_at'),
  cutoff_at: value => optionalTimestamp(value, 'cutoff_at'),
  morning_end_at: value => optionalTimestamp(value, 'morning_end_at'),
  published_at: value => optionalTimestamp(value, 'published_at'),
  read_at: value => optionalTimestamp(value, 'read_at'),
  dismissed_at: value => optionalTimestamp(value, 'dismissed_at'),
  facts: jsonValue,
  summary: jsonValue,
  notification_sent_at: value => optionalTimestamp(value, 'notification_sent_at'),
  expires_at: value => optionalTimestamp(value, 'expires_at'),
} satisfies FieldReaderMap;

const AGENT_BRIEFING_SNAPSHOT_COLUMNS = ['id', ...Object.keys(AGENT_BRIEFING_SNAPSHOT_FIELDS)];

const agentBriefingSnapshotUserQuery = {
  query: `SELECT ${AGENT_BRIEFING_SNAPSHOT_COLUMNS.join(', ')}
FROM agent_briefing_snapshots
WHERE kilo_user_id = $1
  AND ($2::text IS NULL OR id::text > $2::text)
ORDER BY id::text
LIMIT $3`,
  scope: ownerScopePredicate('user'),
  table: 'agent_briefing_snapshots',
  columns: AGENT_BRIEFING_SNAPSHOT_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * A person's briefing schedule and notification preferences. User-only: the table's
 * primary key is `kilo_user_id`, and internal scheduling bookkeeping (`next_run_at`)
 * plus row timestamps are deliberately omitted. See `USER_ONLY_SOURCES`.
 */
const AGENT_BRIEFING_PREFERENCES_FIELDS = {
  timezone: warehouseText,
  night_start: warehouseText,
  morning_start: warehouseText,
  morning_end: warehouseText,
  language: warehouseText,
  notifications_enabled: warehouseBoolean,
} satisfies FieldReaderMap;

const AGENT_BRIEFING_PREFERENCES_COLUMNS = Object.keys(AGENT_BRIEFING_PREFERENCES_FIELDS);

const agentBriefingPreferencesUserQuery = {
  query: `SELECT ${AGENT_BRIEFING_PREFERENCES_COLUMNS.join(', ')}
FROM agent_briefing_preferences
WHERE kilo_user_id = $1
ORDER BY kilo_user_id
LIMIT $2`,
  scope: ownerScopePredicate('user'),
  table: 'agent_briefing_preferences',
  columns: AGENT_BRIEFING_PREFERENCES_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * Per-context briefing settings: whether each context is enabled and the model,
 * duration and spend limits configured for it. User-only; `organization_id` is omitted
 * as in briefing snapshots, and `context_key` identifies the context. See
 * `USER_ONLY_SOURCES`.
 */
const AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELD_LIMITS = {
  context_key: 512,
  // A boolean's widest serialized form (`false`) is five bytes.
  enabled: 5,
  model: 512,
  max_duration_seconds: 32,
  max_spend_microdollars: 32,
} as const;

const AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELDS = {
  context_key: boundedText(AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELD_LIMITS.context_key),
  enabled: warehouseBoolean,
  model: boundedText(AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELD_LIMITS.model),
  max_duration_seconds: boundedString(
    AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELD_LIMITS.max_duration_seconds,
    warehouseIntegerText
  ),
  max_spend_microdollars: boundedString(
    AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELD_LIMITS.max_spend_microdollars,
    warehouseIntegerText
  ),
} satisfies FieldReaderMap;

const AGENT_BRIEFING_CONTEXT_PREFERENCE_COLUMNS = Object.keys(
  AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELDS
);

const agentBriefingContextPreferencesUserQuery = {
  query: `SELECT ${AGENT_BRIEFING_CONTEXT_PREFERENCE_COLUMNS.join(', ')}
FROM agent_briefing_context_preferences
WHERE kilo_user_id = $1
  AND ($2::text IS NULL OR context_key > $2::text)
ORDER BY context_key
LIMIT $3`,
  scope: ownerScopePredicate('user'),
  table: 'agent_briefing_context_preferences',
  columns: AGENT_BRIEFING_CONTEXT_PREFERENCE_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * Every stored contributor-champion field relevant to the person, paired with its reader.
 * The owner/scope columns are omitted from the returned fields: `linked_kilo_user_id` is
 * only read to scope memberships, and `created_at`/`updated_at` are bookkeeping like the
 * timestamps every other source omits.
 */
const CONTRIBUTOR_CHAMPION_CONTRIBUTOR_FIELDS: Record<
  string,
  (value: unknown) => string | number | boolean | null
> = {
  github_login: warehouseText,
  github_profile_url: warehouseText,
  github_user_id: warehouseIntegerText,
  first_contribution_at: value => nullableTimestamp(value, 'first_contribution_at'),
  last_contribution_at: value => nullableTimestamp(value, 'last_contribution_at'),
  all_time_contributions: warehouseIntegerText,
  manual_email: warehouseText,
};

const CONTRIBUTOR_CHAMPION_EVENT_FIELDS: Record<
  string,
  (value: unknown) => string | number | boolean | null
> = {
  contributor_id: warehouseText,
  repo_full_name: warehouseText,
  github_pr_number: warehouseIntegerText,
  github_pr_url: warehouseText,
  github_pr_title: warehouseText,
  github_author_login: warehouseText,
  github_author_email: warehouseText,
  merged_at: value => isoTimestamp(value, 'merged_at'),
};

const CONTRIBUTOR_CHAMPION_MEMBERSHIP_FIELDS: Record<
  string,
  (value: unknown) => string | number | boolean | null
> = {
  contributor_id: warehouseText,
  selected_tier: warehouseText,
  enrolled_tier: warehouseText,
  enrolled_at: value => nullableTimestamp(value, 'enrolled_at'),
  credit_amount_microdollars: warehouseIntegerText,
  credits_last_granted_at: value => nullableTimestamp(value, 'credits_last_granted_at'),
  credits_window_granted_microdollars: warehouseIntegerText,
};

/**
 * User-only contributor-champion sources, keyset-paginated by the row's unique `id`.
 * Each query resolves the requesting person against the warehouse `users` row and the
 * memberships table rather than the live primary. See `USER_ONLY_SOURCES`.
 */
const contributorChampionContributorQuery = {
  query: `SELECT id, ${Object.keys(CONTRIBUTOR_CHAMPION_CONTRIBUTOR_FIELDS).join(', ')}
FROM contributor_champion_contributors
WHERE ${CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE}
  AND ($2::text IS NULL OR id > $2::text)
ORDER BY id
LIMIT $3`,
  scope: CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE,
  table: 'contributor_champion_contributors',
  columns: ['id', ...Object.keys(CONTRIBUTOR_CHAMPION_CONTRIBUTOR_FIELDS)],
  dependencies: [
    {
      table: 'contributor_champion_memberships',
      columns: ['contributor_id', 'linked_kilo_user_id'],
    },
    {
      table: 'contributor_champion_events',
      columns: ['contributor_id', 'github_author_email'],
    },
    { table: 'users', columns: ['user_id', 'email'] },
  ],
} as const satisfies SourceQueryDefinition;

const contributorChampionEventQuery = {
  query: `SELECT id, ${Object.keys(CONTRIBUTOR_CHAMPION_EVENT_FIELDS).join(', ')}
FROM contributor_champion_events
WHERE ${CONTRIBUTOR_CHAMPION_EVENT_SCOPE}
  AND ($2::text IS NULL OR id > $2::text)
ORDER BY id
LIMIT $3`,
  scope: CONTRIBUTOR_CHAMPION_EVENT_SCOPE,
  table: 'contributor_champion_events',
  columns: ['id', ...Object.keys(CONTRIBUTOR_CHAMPION_EVENT_FIELDS)],
  dependencies: [
    {
      table: 'contributor_champion_memberships',
      columns: ['contributor_id', 'linked_kilo_user_id'],
    },
    { table: 'users', columns: ['user_id', 'email'] },
  ],
} as const satisfies SourceQueryDefinition;

const contributorChampionMembershipQuery = {
  query: `SELECT id, ${Object.keys(CONTRIBUTOR_CHAMPION_MEMBERSHIP_FIELDS).join(', ')}
FROM contributor_champion_memberships
WHERE ${CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE}
  AND ($2::text IS NULL OR id > $2::text)
ORDER BY id
LIMIT $3`,
  scope: CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE,
  table: 'contributor_champion_memberships',
  columns: ['id', 'linked_kilo_user_id', ...Object.keys(CONTRIBUTOR_CHAMPION_MEMBERSHIP_FIELDS)],
  dependencies: [
    {
      table: 'contributor_champion_contributors',
      columns: ['id', 'manual_email'],
    },
    {
      table: 'contributor_champion_events',
      columns: ['contributor_id', 'github_author_email'],
    },
    { table: 'users', columns: ['user_id', 'email'] },
  ],
} as const satisfies SourceQueryDefinition;

/**
 * System prompts and user prompts ship as two independent sets.
 *
 * The previous implementation ran one join across microdollar_usage,
 * microdollar_usage_metadata and system_prompt_prefix, emitting each user prompt
 * immediately followed by the system prompt in effect for it. Adjacency in the
 * stream was the only thing expressing that pairing; neither record carried a
 * shared key.
 *
 * The warehouse cannot reproduce it: microdollar_usage_metadata carries no
 * system_prompt_prefix_id, and system_prompt_prefix is deduplicated to its distinct
 * (prefix id, user, org) grain rather than one row per usage event. Restoring the
 * pairing would mean re-exporting a 1.1 billion row table to add the join key.
 *
 * Decided deliberately: the export lists every system prompt the user used and
 * every prompt they wrote, with no correspondence between the two.
 */
/**
 * The grain of this table is the triple `(prefix id, user, org)`, not the prefix, so
 * `system_prompt_prefix_id` alone repeats and cannot be the cursor.
 *
 * Measured 2026-08-12: user `05d920e4` carries prefix id 2 twice, once with an
 * organization and once without, and one organization carries prefix id 1 nine times.
 * A single-column cursor pages with `id > $cursor`, so every duplicate that landed on a
 * page boundary was silently dropped — the same defect found in `cli_sessions.session_id`.
 *
 * The remaining dimension of the triple therefore joins the cursor, and which one that
 * is depends on the scope: a user's export varies by organization, an organization's
 * export varies by user.
 *
 * The COALESCE is required, not cosmetic: a user's personal rows carry a NULL
 * organization, and a NULL inside a tuple comparison yields NULL rather than false, so
 * an uncoalesced cursor would drop exactly the rows this exists to keep.
 *
 * `-` rather than `''` as the substitute. Both sort before any id, and the dbt export
 * normalises '' to NULL so neither collides with a real value; `-` keeps the cursor
 * value non-empty and visibly a sentinel.
 *
 * `system_prompt_prefix_id` is table-qualified in the ORDER BY for the reason recorded on
 * `SCOPE_COLUMNS`: it is selected through a `::text` cast under its own name, and this is
 * the table where the two orderings provably disagree on live data. The `COALESCE` needs
 * no qualifier — an expression is already read as an input reference — and it matches the
 * expression index the warehouse carries for this ordering.
 */
const NULL_CURSOR_SENTINEL = '-';

/**
 * The same idea for a `bigint` column, where the text sentinel has no place in the
 * comparison. `-1` because the warehouse's expression indexes were built on it, and a
 * cursor expression that differs from the index expression cannot use the index.
 */
const NULL_CURSOR_NUMBER = -1;

/** The owner column the scope has not pinned. */
function oppositeScopeColumn(scope: keyof typeof SCOPE_COLUMNS): string {
  return scope === 'user' ? SCOPE_COLUMNS.organization : SCOPE_COLUMNS.user;
}

/** The COALESCE form the warehouse's expression indexes were built on. */
function coalescedCursorExpression(
  column: string,
  sentinel: string | number = `'${NULL_CURSOR_SENTINEL}'`
): string {
  return `COALESCE(${column}, ${sentinel})`;
}

/** Must agree with the COALESCE in the query, or a page resumes from a key it never produced. */
function cursorKeyOrSentinel(value: string | null): string {
  return value ?? NULL_CURSOR_SENTINEL;
}

const SYSTEM_PROMPT_FIELDS = {
  system_prompt_prefix: value => nullableString(value, 'system_prompt_prefix'),
} satisfies FieldReaderMap;

function systemPromptPageQuery(scope: keyof typeof SCOPE_COLUMNS): SourceQueryDefinition {
  const cursorOwner = oppositeScopeColumn(scope);
  const cursorSecondary = coalescedCursorExpression(cursorOwner);
  return {
    query: `SELECT system_prompt_prefix_id::text AS system_prompt_prefix_id,
  ${cursorSecondary} AS cursor_secondary,
  ${Object.keys(SYSTEM_PROMPT_FIELDS).join(', ')}
FROM system_prompt_prefix
WHERE ${SCOPE_COLUMNS[scope]} = $1
  AND ($2::bigint IS NULL
    OR (system_prompt_prefix_id, ${cursorSecondary}) > ($2::bigint, $3::text))
ORDER BY system_prompt_prefix.system_prompt_prefix_id, ${cursorSecondary}
LIMIT $4`,
    scope: ownerScopePredicate(scope),
    table: 'system_prompt_prefix',
    columns: ['system_prompt_prefix_id', ...Object.keys(SYSTEM_PROMPT_FIELDS), cursorOwner],
  };
}

const systemPromptQueries: Record<ExportSubject['type'], SourceQueryDefinition> = {
  user: systemPromptPageQuery('user'),
  organization: systemPromptPageQuery('organization'),
};

const USER_PROMPT_FIELDS = {
  user_prompt_prefix: value => nullableString(value, 'user_prompt_prefix'),
} satisfies FieldReaderMap;

const USER_PROMPT_COLUMNS = ['id', ...Object.keys(USER_PROMPT_FIELDS)];

const userPromptQueries = subjectPageQueries({
  table: 'microdollar_usage_metadata',
  columns: USER_PROMPT_COLUMNS,
});

/**
 * The two owner columns are complementary rather than alternative, and neither is a plain
 * organization tag:
 *
 *   - `kilo_user_id` is set only when the file was indexed in a PERSONAL context, and is
 *     NULL on rows indexed under an organization. It names one person's own work.
 *   - `organization_id` is NOT always an organization. Indexing outside an org falls
 *     through to `getUserUUID(user)` = `uuidv5(user.id, ...)`, so a personal row carries a
 *     uuid DERIVED FROM THE USER. Verified 2026-08-12: such ids appear in no
 *     `organizations` row, standing in strict one-to-one correspondence with users. A
 *     real organization appears only on rows where `kilo_user_id` is NULL.
 *
 * Each subject is therefore scoped by exactly one of the two columns, and never by both.
 * `kilo_user_id = $1` selects that person's personal indexing. `organization_id = $1` is
 * bound to a real organization id, which no personal row's derived uuid can equal, so
 * personal work cannot reach an organization's export through the column that merely looks
 * like an org tag. Widening either read to reach for both columns is what would break
 * that, which is why this source takes the same single-predicate shape as every other and
 * needs no builder of its own.
 *
 * Rows with both columns NULL are the source's tombstones, every payload column NULL.
 * Neither predicate matches NULL, so scoping alone excludes them and they never reach the
 * file as id-only records.
 */
const CODE_INDEXING_MANIFEST_FIELDS = {
  project_id: warehouseText,
  git_branch: warehouseText,
  file_path: warehouseText,
} satisfies FieldReaderMap;

const CODE_INDEXING_MANIFEST_COLUMNS = ['id', ...Object.keys(CODE_INDEXING_MANIFEST_FIELDS)];

const codeIndexingQueries = subjectPageQueries({
  table: 'code_indexing_manifest',
  columns: CODE_INDEXING_MANIFEST_COLUMNS,
});

/**
 * The sibling of `code_indexing_manifest`, written by the same router, but with the
 * opposite ownership shape. Both owner columns are `notNull()` in `schema.ts`, and the
 * insert at `code-indexing-router.ts` sets `kilo_user_id` to `ctx.user.id` unconditionally,
 * so EVERY row carries both. This is the "both columns set" case, not the XOR one.
 *
 * That makes the two scopes overlap rather than partition, which is the intended reading
 * recorded on `SCOPE_COLUMNS`: `kilo_user_id = $1` returns every search that person ran,
 * in their own workspace and in any organization's, and `organization_id = $1` returns the
 * searches run in that organization by any member. A search run inside an organization
 * belongs to both exports.
 *
 * `organization_id` is still not always an organization. It comes from the same
 * `getCodeIndexOrganizationId` helper as the manifest, which falls through to
 * `getUserUUID(user)` when no org was supplied, so a personal search carries a uuid derived
 * from the user. An organization read binds a real organization id, which no such derived
 * uuid can equal, so personal searches cannot reach an organization's export.
 */
const CODE_INDEXING_SEARCH_FIELDS = {
  project_id: warehouseText,
  query: warehouseText,
  metadata: jsonValue,
} satisfies FieldReaderMap;

const CODE_INDEXING_SEARCH_COLUMNS = ['id', ...Object.keys(CODE_INDEXING_SEARCH_FIELDS)];

const codeIndexingSearchQueries = subjectPageQueries({
  table: 'code_indexing_search',
  columns: CODE_INDEXING_SEARCH_COLUMNS,
});

/**
 * Ownership on this source is resolved upstream, through `deployment_builds` to
 * `deployments`, so the two scope columns are that deployment's owner rather than
 * anything the event itself records. `kilo_user_id` is `deployments.owned_by_user_id`.
 *
 * The table carries a THIRD user column naming whoever created the deployment. It is
 * neither read nor returned. It never scoped anything either: the warehouse settled that
 * on two pieces of evidence, both checked 2026-08-11 — `schema.ts` gives
 * `owned_by_user_id` a foreign key to `kilocode_users` while the creator column is bare
 * text with none, and `deployments-service.ts` gates every access path on the owner
 * columns and none on the creator.
 *
 * The distinction bites on organization-owned deployments, which is where the two
 * disagree: rows carrying an organization and no user were created by a member. Scoping a
 * user export on the creator would have handed that member an organization's deployment
 * history as their own personal data, so `kilo_user_id = $1` is the only user predicate.
 *
 * Rows with neither owner exist too. Both predicates skip them, as with any other unowned
 * row, so they reach nobody.
 *
 * The cursor is the composite `(build_id, event_id)`, prod's primary key, because
 * `event_id` is a per-build sequence number rather than a row identifier and repeats
 * across builds. A cursor on `event_id` alone would skip whole builds.
 *
 * The ORDER BY is table-qualified for the reason recorded on `SCOPE_COLUMNS`, and this is
 * the third table where it matters: `event_id` is a bigint selected through a `::text`
 * cast under its own name, so a bare name there would sort the page as text while the
 * cursor below compares as bigint, and no index could serve it.
 *
 * One known cost, accepted upstream when the load was designed. The warehouse holds a
 * negligible number of byte-identical duplicate `(build_id, event_id)` pairs. A keyset
 * cursor can drop one copy of a pair if a page boundary falls exactly between the twins.
 * They carry no information the surviving copy does not.
 */
/**
 * Every exported field of a deployment event, paired with its reader. The cursor pair
 * follows `build_id` in the projection: `build_id` is both cursor and field, while
 * `event_id` is read strictly for the cursor and never emitted.
 */
const DEPLOYMENT_EVENT_FIELDS = {
  build_id: value => requiredString(value, 'build_id'),
  deployment_id: warehouseText,
  payload: jsonValue,
} satisfies FieldReaderMap;

const DEPLOYMENT_EVENT_PROJECTION = [
  'build_id',
  'event_id::text AS event_id',
  ...Object.keys(DEPLOYMENT_EVENT_FIELDS).filter(field => field !== 'build_id'),
].join(', ');

const DEPLOYMENT_EVENT_COLUMNS = [
  'build_id',
  'event_id',
  ...Object.keys(DEPLOYMENT_EVENT_FIELDS).filter(field => field !== 'build_id'),
];

function deploymentEventPageQuery(scope: keyof typeof SCOPE_COLUMNS): SourceQueryDefinition {
  return {
    query: `SELECT ${DEPLOYMENT_EVENT_PROJECTION}
FROM deployment_events
WHERE ${SCOPE_COLUMNS[scope]} = $1
  AND ($2::text IS NULL OR (build_id, event_id) > ($2::text, $3::bigint))
ORDER BY deployment_events.build_id, deployment_events.event_id
LIMIT $4`,
    scope: ownerScopePredicate(scope),
    table: 'deployment_events',
    columns: DEPLOYMENT_EVENT_COLUMNS,
  };
}

const deploymentEventQueries: Record<ExportSubject['type'], SourceQueryDefinition> = {
  user: deploymentEventPageQuery('user'),
  organization: deploymentEventPageQuery('organization'),
};

/**
 * The only source with one subject variant rather than two, and the only place in this
 * file where that is not an omission.
 *
 * The warehouse table has no organization column at all. This is what GitHub and Clay
 * assembled ABOUT one person, gathered from outside rather than supplied by them, and
 * `kilo_user_id` is the subject of that enrichment rather than its author. The warehouse
 * settled that on 2026-08-11 from `schema.ts`, where the column is a notNull foreign key
 * to `kilocode_users` and the only user column on the table, and from the sole writer,
 * `admin-router.ts` `enrichmentData.upsert`, which validates it against `kilocode_users`
 * and pointedly does not store the acting admin's id — unlike `user_admin_notes` in the
 * same router, which carries both.
 *
 * So there is no organization query to write, not merely one left unwritten, and
 * `USER_ONLY_SOURCES` keeps organization exports from asking. The warehouse renames the
 * column on the way in: the source calls it `user_id`, and the load aliases it to
 * `kilo_user_id` for the convention every other source here follows.
 *
 * Both payload columns are third-party profile data about a person who did not supply it,
 * which is the strongest case in the whole export for returning something: it is the one
 * category a subject has no other way to see.
 */
/**
 * Every exported enrichment field, paired with its reader. Both columns are jsonb, so the
 * driver hands back parsed objects; serialized whole, because third-party enrichment about
 * someone is exactly the thing an export exists to show them, and picking fields out of
 * it would be this service deciding which parts they get to see.
 */
const ENRICHMENT_FIELDS = {
  github_enrichment_data: jsonValue,
  clay_enrichment_data: jsonValue,
} satisfies FieldReaderMap;

const ENRICHMENT_COLUMNS = ['id', ...Object.keys(ENRICHMENT_FIELDS)];

const enrichmentQuery = singleKeyPageQuery({
  table: 'enrichment_data',
  columns: ENRICHMENT_COLUMNS,
  scope: 'user',
});

/**
 * Every exported field of a linked authentication account, in the order the file emits
 * them. One declaration rather than three, on the same principle as
 * `SECURITY_FINDING_FIELDS`: the SELECT list, the probe's column declaration and the
 * emitted records are all derived from this, so a column cannot be selected without also
 * being probed for and emitted.
 *
 * `kilo_user_id` is deliberately absent. It is the scope column, so the subject already
 * implies it, and every other source omits its owner column for the same reason.
 *
 * Split in two on request: the key columns are read for the cursor and are not returned.
 */
const USER_AUTH_PROVIDER_KEY = ['provider', 'provider_account_id'] as const;

/** What the export returns: the profile each provider supplied, paired with its reader. */
const USER_AUTH_PROVIDER_FIELDS = {
  email: warehouseText,
  display_name: warehouseText,
  avatar_url: warehouseText,
  hosted_domain: warehouseText,
} satisfies FieldReaderMap;

/** Read for the key, then for the fields. Drives the SELECT and the probe alike. */
const USER_AUTH_PROVIDER_COLUMNS = [
  ...USER_AUTH_PROVIDER_KEY,
  ...Object.keys(USER_AUTH_PROVIDER_FIELDS),
];

/**
 * Which identity providers a person signed in with, and the profile each one supplied.
 *
 * One row per linked authentication account, NOT one per user: someone with Google and
 * GitHub linked has two, though most people have one.
 *
 * User only, and it is in `USER_ONLY_SOURCES` rather than left to the probe: the table
 * carries no organization column at all, so there is no organization reading to offer.
 * Attribution is `kilo_user_id`, proven rather than inferred — it is `notNull` in
 * `schema.ts` and the account-deletion transaction erases these rows by it. A row the
 * product destroys with the user is the user's.
 *
 * The cursor is `(provider, provider_account_id)`, prod's primary key and the only unique
 * key this table has. `kilo_user_id` repeats once per linked account, so a cursor on it
 * would skip rows at page boundaries — the defect that shipped twice already, on
 * `cli_sessions.session_id` and again on `system_prompt_prefix`. The warehouse carries
 * `user_auth_provider_user_page (kilo_user_id, provider, provider_account_id)`, so this
 * ordering is served from that index with no sort step.
 *
 * No `COALESCE` sentinel on either cursor column, unlike `system_prompt_prefix`. Both are
 * NOT NULL on the warehouse table, so neither can produce the NULL that makes a tuple
 * comparison yield NULL and silently drop the rows it was meant to keep.
 *
 * Warehouse nullability is not prod's, and the difference is the whole reason the readers
 * below are split. `schema.ts` marks several columns `notNull()`, but only the cursor pair
 * survives the load as NOT NULL. Every other column arrives nullable, `kilo_user_id` included. So a
 * prod constraint is not something a reader here may lean on, and the two columns that
 * can be read strictly are exactly the two this query pages on.
 *
 * Bare names in the ORDER BY are correct here: neither cursor column is selected through
 * a cast, so the output and input references are the same column. See `SCOPE_COLUMNS` for
 * the tables where that is not true and the qualifier is load-bearing.
 */
const userAuthProviderQuery = {
  query: `SELECT ${USER_AUTH_PROVIDER_COLUMNS.join(', ')}
FROM user_auth_provider
WHERE ${SCOPE_COLUMNS.user} = $1
  AND ($2::text IS NULL OR (provider, provider_account_id) > ($2::text, $3::text))
ORDER BY provider, provider_account_id
LIMIT $4`,
  scope: ownerScopePredicate('user'),
  table: 'user_auth_provider',
  columns: USER_AUTH_PROVIDER_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * Every exported field of an impact advocate program participant, paired with the reader
 * for its column. The owner column `kilo_user_id`, timestamps and registration error
 * bookkeeping are deliberately omitted: the subject already implies the owner, and the
 * rest is operational state rather than the person's stored data.
 *
 * Derived from one declaration so the SELECT list, the probe's column requirements and
 * the emitted records cannot drift apart.
 */
const IMPACT_ADVOCATE_PARTICIPANT_FIELDS: Record<string, (value: unknown) => string | null> = {
  program_key: warehouseText,
  advocate_id: warehouseText,
  advocate_account_id: warehouseText,
  opaque_referral_identifier: warehouseText,
  contact_email: warehouseText,
  locale: warehouseText,
  country_code: warehouseText,
  registration_state: warehouseText,
};

/** Cursor first, then the declared fields. */
const IMPACT_ADVOCATE_PARTICIPANT_COLUMNS = [
  'id',
  ...Object.keys(IMPACT_ADVOCATE_PARTICIPANT_FIELDS),
];

/**
 * The participant's stored contact and referral details for the advocate program.
 *
 * User-only: the table carries no organization column, so an organization export never
 * asks for it. See `USER_ONLY_SOURCES`. Keyset-paginated by `id` like every other
 * single-key source.
 */
const impactAdvocateParticipantQuery = singleKeyPageQuery({
  table: 'impact_advocate_participants',
  columns: IMPACT_ADVOCATE_PARTICIPANT_COLUMNS,
  scope: 'user',
});

/**
 * The owner column on the reward redemption table is `beneficiary_user_id`, not the
 * warehouse's usual `kilo_user_id` alias. Pinned in the closed scope set below like the
 * contributor-champion predicates.
 */
export const IMPACT_ADVOCATE_REWARD_REDEMPTION_SCOPE = 'beneficiary_user_id = $1';

/**
 * Every exported field of an impact advocate reward redemption, paired with the reader
 * for its column. `beneficiary_user_id`, bookkeeping (`dedupe_key`, `attempt_count`,
 * `next_retry_at`) and timestamps are deliberately omitted: the subject already implies
 * the owner, and the rest is operational state rather than the person's stored data.
 *
 * Derived from one declaration so the SELECT list, the probe's column requirements and
 * the emitted records cannot drift apart.
 */
const IMPACT_ADVOCATE_REWARD_REDEMPTION_FIELDS: Record<string, (value: unknown) => string | null> =
  {
    reward_id: warehouseText,
    state: warehouseText,
    impact_reward_id: warehouseText,
    request_payload: jsonValue,
    lookup_response_payload: jsonValue,
    redeem_response_payload: jsonValue,
    response_status_code: warehouseIntegerText,
  };

/** Cursor first, then the declared fields. */
const IMPACT_ADVOCATE_REWARD_REDEMPTION_COLUMNS = [
  'id',
  ...Object.keys(IMPACT_ADVOCATE_REWARD_REDEMPTION_FIELDS),
];

/**
 * The reward redemption attempts recorded for the advocate program, including the
 * request and response payloads that carry the beneficiary's email address.
 *
 * User-only: the table has no organization column, so an organization export never asks
 * for it. See `USER_ONLY_SOURCES`. Keyset-paginated by `id` like every other single-key
 * source.
 */
const impactAdvocateRewardRedemptionQuery = {
  query: `SELECT ${IMPACT_ADVOCATE_REWARD_REDEMPTION_COLUMNS.join(', ')}
FROM impact_advocate_reward_redemptions
WHERE ${IMPACT_ADVOCATE_REWARD_REDEMPTION_SCOPE}
  AND ($2::text IS NULL OR id > $2::text)
ORDER BY id
LIMIT $3`,
  scope: IMPACT_ADVOCATE_REWARD_REDEMPTION_SCOPE,
  table: 'impact_advocate_reward_redemptions',
  columns: IMPACT_ADVOCATE_REWARD_REDEMPTION_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * The owner column lives on the parent participant row, so registration attempts are
 * scoped through `participant_id`. Pinned in the closed scope set below like the
 * contributor-champion predicates.
 */
export const IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_SCOPE = `participant_id IN (SELECT id FROM impact_advocate_participants WHERE kilo_user_id = $1)`;

/**
 * Every exported field of an impact advocate registration attempt, paired with the
 * reader for its column. Operational bookkeeping (`dedupe_key`, `cookie_value_length`,
 * `attempt_count`, `next_retry_at`, `claimed_at`) and timestamps are deliberately omitted:
 * the subject already implies the owner, and the rest is operational state rather than
 * the person's stored data.
 */
const IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_FIELDS: Record<
  string,
  (value: unknown) => string | null
> = {
  program_key: warehouseText,
  participant_id: warehouseText,
  opaque_cookie_value: warehouseText,
  delivery_state: warehouseText,
  request_payload: jsonValue,
  response_payload: jsonValue,
  response_status_code: warehouseIntegerText,
};

/** Cursor first, then the declared fields. */
const IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_COLUMNS = [
  'id',
  ...Object.keys(IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_FIELDS),
];

/**
 * Registration attempts recorded for the advocate program, including the request payload
 * that carries the person's email address and the tracking cookie value.
 *
 * User-only: scoped through the parent participant, so an organization export never asks
 * for it. See `USER_ONLY_SOURCES`. Keyset-paginated by `id::text` like other uuid-keyed
 * sources.
 */
const impactAdvocateRegistrationAttemptQuery = {
  query: `SELECT ${IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_COLUMNS.join(', ')}
FROM impact_advocate_registration_attempts
WHERE ${IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_SCOPE}
  AND ($2::text IS NULL OR id::text > $2::text)
ORDER BY id::text
LIMIT $3`,
  scope: IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_SCOPE,
  table: 'impact_advocate_registration_attempts',
  columns: IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_COLUMNS,
  dependencies: [{ table: 'impact_advocate_participants', columns: ['id', 'kilo_user_id'] }],
} as const satisfies SourceQueryDefinition;

/**
 * The marketing view's copy of a person's email. Two columns in the table, one of which is
 * the scope, so `email` is all this returns.
 *
 * User-only, like `enrichment_data`: no organization column exists. See
 * `USER_ONLY_SOURCES`.
 *
 * No cursor, unlike every other paged source. `kilo_user_id` is unique and non-null across
 * the table, so the scope already selects at most one row and there is nothing left to
 * page.
 *
 * It still orders. Nothing here needs a deterministic sequence today, but the limit is
 * bound rather than fixed at 1 so that a table which stopped being one row per user would
 * return what it holds; an unordered LIMIT would make which rows it kept arbitrary.
 *
 * One caveat worth carrying: this is the only source NOT bounded to the snapshot. The dbt
 * model has no row timestamp, so it holds current state as of its last run rather than
 * state at the cutoff, and the file's single `snapshotAt` does not describe it. There is
 * no column to bound on.
 */
const AUDIENCE_FIELDS = { email: warehouseText } satisfies FieldReaderMap;

const AUDIENCE_COLUMNS = Object.keys(AUDIENCE_FIELDS);

const audienceQuery = {
  query: `SELECT ${AUDIENCE_COLUMNS.join(', ')}
FROM audiences
WHERE ${SCOPE_COLUMNS.user} = $1
ORDER BY ${AUDIENCE_COLUMNS.join(', ')}
LIMIT $2`,
  scope: ownerScopePredicate('user'),
  table: 'audiences',
  columns: AUDIENCE_COLUMNS,
} as const satisfies SourceQueryDefinition;

/**
 * Where a usage row was attributed to, geographically: the project it belonged to and the
 * city, country and coordinates derived from the requesting IP.
 *
 * The identity section already returns a country, region and city from analytics; this
 * source resolves location per usage row instead, down to coordinates.
 *
 * CURSOR. `id` alone, and that is measured rather than assumed: an exact
 * `COUNT(DISTINCT id)` against the source at this cutoff equalled `COUNT(*)`, with no NULL
 * and no empty value. An earlier approximate count could not settle it — its error margin
 * was wider than the gap it reported — so the exact one was run. No id repeats globally,
 * and none repeats within a single `kilo_user_id`, which is the property that actually
 * governs these queries since every read is already scoped to one owner.
 *
 * The uniqueness is a property of the DATA, not a constraint the source enforces. Snowflake
 * declares no unique key on this table and would not enforce one if it did, so a reload
 * from a later cutoff could in principle break it. That is the same class of fact as
 * `microdollar_usage_journal.payload_id`, which is also unique today — the difference is
 * that the journal has a known mechanism that would break it and a construction-unique
 * alternative to page on instead, whereas this table has neither. Re-verify on any reload;
 * `postgres/checks/cursor_uniqueness.sql` answers it from `pg_stats` without scanning.
 *
 * INDEXES. The warehouse carries one per scope, each leading with the owner column and
 * continuing into the cursor — `(kilo_user_id, id)` and `(organization_id, id)` — which is
 * exactly the shape `WHERE <owner> = $1 AND id > $2 ORDER BY id` reads. Both are partial,
 * conditioned on their owner being NOT NULL, and that costs these queries nothing: neither
 * scope predicate matches NULL, so no row an index omits was ever in scope. Same shape and
 * same reasoning as `source_embeddings`. Neither is created by the bootstrap, so they are
 * built deliberately rather than as a side effect of provisioning a database.
 *
 * OWNERSHIP, measured in the same pass. `kilo_user_id` is populated on every row, with no
 * NULLs and no empty strings, so every row names an individual. `organization_id` is NULL
 * on most rows and empty on none; the minority that carry an organization also carry a
 * user. So the two scopes overlap here rather than partition, and no row is unowned.
 *
 * That also settles the missing `NULLIF(col, '')`, which looked like an oversight beside
 * its dbt siblings and is not one. A model writing empty strings the way
 * `microdollar_usage_hourly` does would report `organization_id` as present on nearly
 * every row; this one reports it on a small minority. Absent means NULL on this table, and
 * the projection is right to leave it alone. `project_id` is the one exception, carrying a
 * negligible number of empty strings, passed through as the empty strings they are rather
 * than silently reinterpreted as absent — so `= ''` is not impossible on that column
 * specifically, even though `IS NULL` is the right test everywhere else here.
 *
 * `kilo_user_id` is variable width rather than a fixed-length uuid, so nothing should key
 * off its length. It is non-NULL and non-empty on every row, so no row is unattributed.
 *
 * A dbt model, so there is no CDC column and nothing to mark as deleted.
 */
const USAGE_ENRICHED_FIELDS: Record<string, (value: unknown) => string | number | null> = {
  project_id: warehouseText,
  // `bigint` and `double precision` in the warehouse. `warehouseNumber` reads both the
  // string and the number forms, since which one arrives depends on the driver's type
  // parsers. Geo ids are far below the precision a double loses.
  vercel_ip_city_id: warehouseNumber,
  vercel_ip_country_id: warehouseNumber,
  vercel_ip_latitude: warehouseNumber,
  vercel_ip_longitude: warehouseNumber,
};

/** Cursor first, then the declared fields. */
const USAGE_ENRICHED_COLUMNS = ['id', ...Object.keys(USAGE_ENRICHED_FIELDS)];

const usageEnrichedQueries = subjectPageQueries({
  table: 'int_microdollar_usage_enriched',
  columns: USAGE_ENRICHED_COLUMNS,
});

/**
 * The billing customer record Orb holds: postal addresses, tax id, contact emails and
 * name.
 *
 * Third user-only source. Orb has no notion of a Kilo organization, so there is no
 * organization reading. See `USER_ONLY_SOURCES`.
 *
 * `kilo_user_id` is NOT a column on the source table. It is derived by the load, matching
 * Orb's `external_customer_id` to a Kilo `users.user_id` with a cast on both sides.
 * Verified against data on 2026-08-11 rather than from code, because
 * the Orb integration does not live in this repo. Most customers matched a user; those that
 * did not carry a NULL `kilo_user_id` and reach nobody, since the scope predicate does not
 * match NULL. The join cannot fan out — `users.user_id` is
 * unique — so the grain stays one row per Orb customer.
 *
 * One case the export relies on being unreachable rather than filtered: some matched rows
 * belong to users Kilo has since deleted, whose own record was scrubbed to
 * `deleted+<uuid>@deleted.invalid` while Orb kept the original name, email and addresses.
 * Nothing here excludes them. They are unreachable because only a current user can request
 * an export, which is a property of the request path rather than of this query.
 */
const ORB_CUSTOMER_FIELDS: Record<string, (value: unknown) => string | null> = {
  additional_emails: jsonValue,
  billing_address: jsonValue,
  email: warehouseText,
  name: warehouseText,
  corp_tax_id: jsonValue,
  shipping_address: jsonValue,
};

/** Cursor first, then the declared fields. */
const ORB_CUSTOMER_COLUMNS = ['id', ...Object.keys(ORB_CUSTOMER_FIELDS)];

const orbCustomerQuery = singleKeyPageQuery({
  table: 'orb_customer',
  columns: ORB_CUSTOMER_COLUMNS,
  scope: 'user',
});

/**
 * The second journal in the export, and the one place where the cursor is deliberately
 * NOT the column that would work today.
 *
 * `payload_id` is unique across the table, measured 2026-08-11. It would serve
 * as a cursor on this data. It is unique by luck rather than by construction: the journal
 * emits only `IncrementalInsertRows`, so nothing produces a second row for an entity. The
 * moment an update event appears, `payload_id` repeats and a cursor built on it starts
 * skipping rows at page boundaries — which is not a hypothetical, it is the defect that
 * shipped on `cli_sessions.session_id` and again on `system_prompt_prefix`.
 *
 * The position pair is unique by construction, so that is the cursor. `payload_id` is
 * exported as a field instead, where its uniqueness does not have to hold.
 *
 * The ORDER BY stays table-qualified through `compositePositionPageQuery`.
 *
 * Both warehouse indexes are `(owner, most_significant_position,
 * least_significant_position)`, so this ordering is the one they already cover.
 */
const MICRODOLLAR_JOURNAL_FIELDS = {
  payload_id: warehouseText,
  project_id: warehouseText,
} satisfies FieldReaderMap;

const microdollarJournalQueries = compositePositionQueries({
  table: 'microdollar_usage_journal',
  columns: Object.keys(MICRODOLLAR_JOURNAL_FIELDS),
});

/**
 * User or org, never both — `organization_id` is set exactly when `kilo_user_id` is not.
 * That is stated by the table itself rather than inferred: prod carries two partial unique
 * indexes, one per owner column, each with a `WHERE <owner> IS NOT NULL` clause, because
 * the same upstream alert can exist independently for more than one Security Agent owner.
 * Ownership is part of a finding's identity here, not a tag on it.
 *
 * `ignored_by` is a third user column, and it is audit trail rather than attribution:
 * whoever dismissed the finding, not whoever owns it. The access path settles that — every
 * read in `security-agent/db/security-findings.ts` goes through `ownerFindingPredicate()`,
 * which matches the owner columns and nothing else. It is returned as a field and never
 * scoped on.
 *
 * The cursor is `id`, which both warehouse indexes already lead into as `(owner, id)`.
 *
 * Everything the source held is exported except the two owner columns, which the subject
 * already implies. That includes `raw_data`, the unmodified upstream alert, which is
 * carried whole rather than picked over: the export returns what is held about the owner
 * rather than a summary of it.
 *
 * `severity`, `cve_id` and `ghsa_id` are absent because the load dropped them on request.
 * A finding reads as less than it is without them, and that is a gap in the warehouse
 * rather than a choice made here.
 */
/**
 * Every exported field of a finding, paired with the reader for its column.
 *
 * One declaration rather than three, on the same principle as `WAREHOUSE_PROFILE_FIELDS`:
 * the SELECT list, the probe's column declaration and the emitted records are all derived
 * from this, so a column cannot be selected without being read, declared to the probe, and
 * emitted. At fifteen fields, three hand-maintained lists would drift.
 *
 * Readers are lenient by column type. The text columns take `warehouseText`, the two jsonb
 * payloads `jsonValue`, `cvss_score` `warehouseNumber` because it is `numeric(3,1)`, and
 * `fixed_at` the timestamp reader.
 *
 * `cwe_ids` is `text[]` in prod but reaches the warehouse flattened to a single string, so
 * it is carried verbatim. Splitting it would mean guessing at a serialisation nobody has
 * confirmed, and a wrong guess would quietly corrupt the list.
 */
const SECURITY_FINDING_FIELDS: Record<string, (value: unknown) => string | number | null> = {
  repo_full_name: warehouseText,
  package_name: warehouseText,
  manifest_path: warehouseText,
  title: warehouseText,
  description: warehouseText,
  status: warehouseText,
  ignored_reason: warehouseText,
  ignored_by: warehouseText,
  fixed_at: value => nullableTimestamp(value, 'fixed_at'),
  dependabot_html_url: warehouseText,
  cwe_ids: warehouseText,
  cvss_score: warehouseNumber,
  dependency_scope: warehouseText,
  analysis: jsonValue,
  raw_data: jsonValue,
};

/** The finding's own columns, cursor first. Interpolated from the constant above, never
 * from caller input, on the same basis as `singleKeyPageQuery`. */
const SECURITY_FINDING_COLUMNS = ['id', ...Object.keys(SECURITY_FINDING_FIELDS)];

/**
 * The same three fields as `code_indexing_manifest`, at a finer grain: that source holds
 * one row per indexed file, this one holds a row per indexed CHUNK of a file, so the same
 * path recurs across many rows. They are separate sources rather than merged because the
 * grain is the difference, and collapsing it would misreport how much was indexed.
 *
 * Ownership is the opposite of the manifest's, despite the subject matter being adjacent.
 * Both owner columns are `notNull()` with foreign keys in prod, so every row names both an
 * individual and an organization, putting this in the "both columns set" group with
 * `code_indexing_search`.
 *
 * `kilo_user_id` is the owner, settled on the strongest evidence available for any source
 * here: the account-erasure transaction at `apps/web/src/lib/user/index.ts:1395` deletes
 * these rows by that column when a user is deleted. A row the product destroys with the
 * user is the user's. Confirmed 2026-08-14 that this remains the only reference to the
 * table outside `schema.ts`, so there is no competing read path to weigh against it.
 *
 * `organization_id` is carried for a v2 that does not exist yet and narrows nothing today,
 * since every row has one. It is still the organization scope's predicate, because an
 * organization export asks what its workspace holds rather than what the product reads.
 * The consequence is the overlap `SCOPE_COLUMNS` describes: an organization's export
 * returns rows that are simultaneously some individual's, which is correct rather than a
 * leak. Personal lookups route on `kilo_user_id`, which is the only column that isolates
 * one person.
 *
 * The cursor is `id`, and the warehouse carries an index per scope that leads with the
 * owner and continues into it: `source_embeddings_user_page (kilo_user_id, id)` and
 * `source_embeddings_org_page (organization_id, id) WHERE organization_id IS NOT NULL`.
 * The organization index is partial, which costs this query nothing: `organization_id =
 * $1` cannot match NULL, so no row the index omits was ever in scope.
 *
 * The `embedding` column is not here. The load dropped it — it was essentially all of this
 * table's size — so the vectors are unavailable to any consumer. What remains is which files were indexed, on which branch, for which project.
 */
const SOURCE_EMBEDDING_FIELDS = {
  project_id: warehouseText,
  file_path: warehouseText,
  git_branch: warehouseText,
} satisfies FieldReaderMap;

const SOURCE_EMBEDDING_COLUMNS = ['id', ...Object.keys(SOURCE_EMBEDDING_FIELDS)];

const sourceEmbeddingQueries = subjectPageQueries({
  table: 'source_embeddings',
  columns: SOURCE_EMBEDDING_COLUMNS,
});

/**
 * Which source forge a workspace is connected to, under which account, and which
 * repositories that connection reaches.
 *
 * User XOR org, and this one is measured rather than inferred. Counted in Postgres
 * 2026-08-14 across the whole table: every row names either a user or an organization and
 * never both, and no row names neither. No row can reach both exports, and none reaches
 * neither.
 *
 * The warehouse aliases the source's `owned_by_user_id` and `owned_by_organization_id` to
 * the repo convention, and the `owned_by_` naming is the same one already settled on
 * `deployment_events` and `security_findings`: it is the owner, as against the
 * `created_by_user_id` this table also carries. That column is not exported and never
 * scopes anything, along with `suspended_by` and `kilo_requester_user_id` — three more
 * user-shaped columns that are audit trail rather than ownership.
 *
 * Deliberately narrow. The table holds 29 columns including installation ids, permission
 * and scope grants, and an auth-invalid reason; the export returns the three that describe
 * the connection as its owner would recognise it. The rest is integration plumbing, and
 * some of it is closer to a credential than to a fact about a person.
 */
const PLATFORM_INTEGRATION_FIELDS = {
  platform: warehouseText,
  platform_account_login: warehouseText,
  // jsonb, so the driver returns a parsed value. Serialized whole: which repositories a
  // connection reaches is the substance of it.
  repositories: jsonValue,
} satisfies FieldReaderMap;

const PLATFORM_INTEGRATION_COLUMNS = ['id', ...Object.keys(PLATFORM_INTEGRATION_FIELDS)];

const platformIntegrationQueries = subjectPageQueries({
  table: 'platform_integrations',
  columns: PLATFORM_INTEGRATION_COLUMNS,
});

/**
 * Which countries a person appeared from. Not usage history, despite the name: the table
 * was reduced on 2026-08-14 to the three columns it now holds, and `usage_daily` and
 * `microdollar_usage_hourly` are where the dates, models and volumes live.
 *
 * The reduction is what makes it safe to read. Its previous cursor,
 * `(kilo_user_id, usage_date)`, was never unique — a daily grain guarantees many rows per
 * user-day, so a page boundary inside one skipped the rest of it. The table now carries
 * `SELECT DISTINCT` over exactly its three columns, so the three together ARE the grain
 * and the cursor is unique by construction. The source's rows collapse substantially here,
 * and that collapse is the product rather than a defect.
 *
 * Its two siblings still carry the old defect and are deliberately not sources here. The
 * same reduction is not automatically right for them: country attribution can lose its
 * date, and usage history cannot.
 *
 * The scope pins one column, so the cursor is the other two. This table does not follow
 * "user or org, never both", so in a personal export the organization column becomes a
 * cursor column, which is why both owner columns must be present whichever subject asks.
 * See `TABLES_NEEDING_BOTH_SCOPE_COLUMNS`.
 *
 * Every column is nullable text, so both cursor columns are coalesced to the sentinel: a
 * NULL inside a tuple comparison yields NULL rather than false, and an uncoalesced cursor
 * would drop exactly the rows it exists to keep. The dbt source writes empty string for
 * absent values and the export normalises those to NULL, so a blank cannot collide with
 * the sentinel. No `::text` casts here, so the ORDER BY needs no qualifying — every
 * column is already text and the `COALESCE` expressions are input references.
 *
 * The same country can arrive more than once, with nothing in the file telling the copies
 * apart. That is by design, not a defect to collapse. The grain is a country per owner
 * pair, and only the country is returned, so two rows differing solely by the organization
 * emit identical records. Both are exported: each line stands for a row that exists, and
 * de-duplicating would hand back fewer than the source holds. The column that separates
 * them is read as a cursor column and deliberately not returned. Same shape on
 * `usage_daily`.
 */
const EXTERNAL_USAGE_DAILY_FIELDS = { geoip_country_code: warehouseText } satisfies FieldReaderMap;

const USAGE_DAILY_FIELDS = { country_code: warehouseText } satisfies FieldReaderMap;

function usageDailyPageQuery(
  table: 'external_usage_daily' | 'usage_daily',
  fields: FieldReaderMap,
  scope: keyof typeof SCOPE_COLUMNS
): SourceQueryDefinition {
  const cursorOwner = oppositeScopeColumn(scope);
  const fieldColumns = Object.keys(fields);
  const [countryColumn] = fieldColumns;
  const keyed = [coalescedCursorExpression(cursorOwner), coalescedCursorExpression(countryColumn)];
  return {
    query: `SELECT ${cursorOwner} AS cursor_owner, ${countryColumn}
FROM ${table}
WHERE ${SCOPE_COLUMNS[scope]} = $1
  AND ($2::text IS NULL OR (${keyed.join(', ')}) > ($2::text, $3::text))
ORDER BY ${keyed.join(', ')}
LIMIT $4`,
    scope: ownerScopePredicate(scope),
    table,
    columns: [cursorOwner, ...fieldColumns],
  };
}

const externalUsageDailyQueries: Record<ExportSubject['type'], SourceQueryDefinition> = {
  user: usageDailyPageQuery('external_usage_daily', EXTERNAL_USAGE_DAILY_FIELDS, 'user'),
  organization: usageDailyPageQuery(
    'external_usage_daily',
    EXTERNAL_USAGE_DAILY_FIELDS,
    'organization'
  ),
};

/**
 * Which countries a person appeared from, per project. Not usage history, despite the
 * name: the supplied projection carries no hour, model or volume.
 *
 * `SELECT DISTINCT` is ours rather than the load's, and it is what makes the cursor valid.
 * The warehouse table still holds the wider row — hour, session, machine and the rest — so
 * the five requested columns repeat many times over underneath. Paging on a repeated key
 * skips rows at any boundary that lands inside a run of them, which is the defect this
 * file has fixed four times. Deduplicating in the query makes the projected tuple unique,
 * at the cost of a dedup pass before `LIMIT` applies on each page.
 *
 * The scope pins one owner, so the cursor is the other four columns. Both owner columns
 * must therefore be present whichever subject asks; see `TABLES_NEEDING_BOTH_SCOPE_COLUMNS`.
 *
 * The `COALESCE` sentinels are not a choice, and they are not only about NULL handling.
 * Both warehouse indexes are EXPRESSION indexes over exactly these expressions, so a query
 * comparing the raw columns is not merely less tidy — it cannot use either index and
 * scans. The expressions here must stay character-for-character what the indexes were
 * built on, including `-1` for the `bigint` and `'-'` for the text columns, and in the
 * index's column order.
 *
 * `-1` rather than a text sentinel on `vercel_ip_country_id` keeps the comparison numeric,
 * so the cursor value for it travels as digits and binds as `bigint`.
 */
const MICRODOLLAR_USAGE_HOURLY_FIELDS = {
  project_id: warehouseText,
  vercel_ip_country_id: warehouseIntegerText,
  vercel_ip_country: warehouseText,
} satisfies FieldReaderMap;

const MICRODOLLAR_USAGE_HOURLY_COLUMNS = Object.keys(MICRODOLLAR_USAGE_HOURLY_FIELDS);

function microdollarUsageHourlyPageQuery(scope: keyof typeof SCOPE_COLUMNS): SourceQueryDefinition {
  const cursorOwner = oppositeScopeColumn(scope);
  const [projectColumn, ...countryColumns] = MICRODOLLAR_USAGE_HOURLY_COLUMNS;
  const keyed = [
    coalescedCursorExpression(cursorOwner),
    coalescedCursorExpression(projectColumn),
    coalescedCursorExpression(countryColumns[0], NULL_CURSOR_NUMBER),
    coalescedCursorExpression(countryColumns[1]),
  ];
  // The coalesced forms are SELECTed as well as ordered on, which `SELECT DISTINCT`
  // requires: Postgres rejects an ORDER BY expression that is not in the select list of a
  // DISTINCT query, and this read is the only one here that is DISTINCT. Selecting them
  // changes no grain — each is a function of a column already selected — and it removes
  // the risk of the cursor's SQL and its reader disagreeing, since the reader now takes
  // the coalesced value rather than recomputing it.
  const keyedSelect = keyed.map((expr, index) => `${expr} AS key_${index}`);
  return {
    query: `SELECT DISTINCT ${cursorOwner} AS cursor_owner, ${projectColumn},
  ${countryColumns.join(', ')},
  ${keyedSelect.join(', ')}
FROM microdollar_usage_hourly
WHERE ${SCOPE_COLUMNS[scope]} = $1
  AND ($2::text IS NULL
    OR (${keyed.join(', ')}) > ($2::text, $3::text, $4::bigint, $5::text))
ORDER BY ${keyed.join(', ')}
LIMIT $6`,
    scope: ownerScopePredicate(scope),
    table: 'microdollar_usage_hourly',
    columns: [cursorOwner, ...MICRODOLLAR_USAGE_HOURLY_COLUMNS],
  };
}

const microdollarUsageHourlyQueries: Record<ExportSubject['type'], SourceQueryDefinition> = {
  user: microdollarUsageHourlyPageQuery('user'),
  organization: microdollarUsageHourlyPageQuery('organization'),
};

/**
 * Which countries a person appeared from. Not usage history: no date, no measures. The
 * date survives only as the load's cutoff predicate, which excludes the cutoff day itself
 * as a partial one.
 *
 * No `DISTINCT` here, unlike `microdollar_usage_hourly`. The load has already reduced this
 * table to these three columns and deduplicated them, so the three together are the grain
 * and the cursor is unique by construction. If that ever stops being true the cursor stops
 * being unique with it.
 *
 * The scope pins one owner, so the cursor is the other two columns, in the order the
 * indexes were built in. Both owner columns must be present whichever subject asks; see
 * `TABLES_NEEDING_BOTH_SCOPE_COLUMNS`.
 *
 * The `COALESCE` sentinels are mandatory rather than defensive. Both warehouse indexes are
 * EXPRESSION indexes over exactly these forms, so a query comparing the raw columns cannot
 * use either and scans. They also do the job the sentinel exists for: a NULL inside a tuple
 * comparison yields NULL rather than false and would drop the rows the coalescing keeps.
 *
 * The same country can arrive more than once, with nothing in the file telling the copies
 * apart, for the reason given on `external_usage_daily`: the organization separating two
 * such rows is a cursor column and is not returned. Both are exported by design.
 *
 * `kilo_user_id` is not reliably a person here — it holds `anon:<ip address>` values,
 * because someone who signs in keeps the anonymous key they had before. Neither scope can
 * reach one: a personal read
 * binds a real user id, which no anonymous key equals, and an organization read was
 * measured 2026-08-15 to reach none because no anonymous row carries an organization at
 * all. Nothing here treats the column as an identifier; it is a predicate and a cursor
 * value, and it is not returned.
 */
const usageDailyQueries: Record<ExportSubject['type'], SourceQueryDefinition> = {
  user: usageDailyPageQuery('usage_daily', USAGE_DAILY_FIELDS, 'user'),
  organization: usageDailyPageQuery('usage_daily', USAGE_DAILY_FIELDS, 'organization'),
};

const securityFindingQueries = subjectPageQueries({
  table: 'security_findings',
  columns: SECURITY_FINDING_COLUMNS,
});

/**
 * Page sizes, and why each is the number it is.
 *
 * A page costs a few hundred milliseconds of fixed round trip before it has returned a
 * single row, which is most of what a small page costs at all. Measured on an organization
 * export 2026-08-15, raising the row count several fold cost well under double the time.
 * Wall clock is therefore governed by page COUNT far more than by page size, and every
 * size below is as large as its row width allows rather than as small as it can be.
 *
 * That inverts the reasoning these constants originally carried. They were cut to keep
 * large rows from making a page unwieldy, which was right, but the cut was expressed as a
 * row count, and a row count is not comparable across sources whose rows differ in width
 * by an order of magnitude. Each size is now that source's measured bytes per row divided
 * into a shared budget.
 *
 * The budget is about 2 MB of uncompressed payload per page, against a 128 MB Worker. A
 * page is live three times over at peak — the driver's rows, the mapped rows, the emitted
 * records — so the true high-water mark is nearer three times the figures below. Sizes are
 * bounded by each source's WORST observed row, not its average, because one page of
 * outliers is what would exhaust memory rather than the typical case.
 *
 * Measurements are from a single large organization and bound nothing about another one.
 * Where a source's observed spread is wide, the size stays conservative for that reason.
 */

/**
 * Whole conversations, one per row. Typical rows are modest, but the widest page observed
 * was an order of magnitude above that — the largest spread of any source here. The size
 * is set for that worst case rather than the typical one, which is why it rises less than
 * its typical width alone would allow.
 */
const MESSAGE_PAGE_SIZE = 500;

/**
 * Request log rows reference R2 payloads that can be large, so keep each page small
 * enough that the fetched payloads stay within the Worker memory budget.
 */
const API_REQUEST_LOG_PAGE_SIZE = 10;

/**
 * Bounded per-page I/O caps keep transient in-flight work well under Cloudflare Workers'
 * six simultaneous outbound connection limit while preserving page memory sizes.
 */
const API_REQUEST_LOG_BLOB_CONCURRENCY = 5;
const CLI_SESSIONS_V2_TRANSCRIPT_CONCURRENCY = 5;

/**
 * v2 session rows each carry a session-ingest transcript read, which can be large and is
 * fetched with bounded concurrency, so the page is kept small for the same reason request
 * logs are.
 */
const CLI_SESSIONS_V2_PAGE_SIZE = 10;

/**
 * `metadata` carries the whole result set of a search, not a single value. The widest
 * source measured here, and with little spread between its typical and worst rows. Raised
 * the least of the four, being the one whose rows are genuinely large rather than
 * occasionally large.
 */
const SEARCH_PAGE_SIZE = 400;

/**
 * A review journal row carries `previous_summary_body`, the whole prior summary text, and
 * several rows exist per review. Sized so that a page stays within the shared budget even
 * at the worst row width observed.
 */
const CODE_REVIEW_PAGE_SIZE = 1_000;

/**
 * Deployment events carry a payload per event, but the payloads proved uniform in width.
 * A tight distribution is what admits the largest jump, since the typical row and the
 * worst row size a page almost identically.
 */
const DEPLOYMENT_EVENT_PAGE_SIZE = 2_000;

/**
 * A finding carries the whole upstream alert in `raw_data`, plus a description and an
 * analysis blob, and emits fifteen records per row. Still cut hardest of the five, and the
 * only one raised without measurement: the organization profiled held no findings, so
 * there is no bytes-per-row figure to divide into the budget. Raised 2.5x on the strength
 * of the round-trip argument alone, which is the part that does not depend on width.
 */
const SECURITY_FINDING_PAGE_SIZE = 250;

/**
 * Sized from the worst row, not the typical one. A submission is capped at 128 KB
 * (`MAX_FEEDBACK_BYTES` in `apps/web/src/lib/feedback/submit.ts`), so ten rows stay inside the
 * 2 MB page budget. Rows stored before that cap can be wider, which is why this is not raised.
 */
const USER_FEEDBACK_PAGE_SIZE = 10;

/**
 * A reported message caps its message JSON at 256 KB. Its signature preserves the message
 * structure element-by-element, so the compact worst case — an array of single-digit
 * numbers — turns each 2-byte `0,` into a 9-byte `"number",`, growing a 256 KB message into
 * a signature of about 1.1 MB. One row is therefore up to roughly 1.4 MB, the widest page
 * that stays inside the 2 MB page budget.
 */
const APP_REPORTED_MESSAGE_PAGE_SIZE = 1;

/**
 * A to-do item carries notes capped at 10,000 characters
 * (`todo_items_notes_check` in `packages/db/src/schema.ts`) and a title capped at 500
 * (`todo_items_title_check`). Both are stored as JSON values, so commas, quotes and
 * control characters can expand under `JSON.stringify`: a worst-case row of 10,000 NUL
 * notes plus a 500-NUL title is roughly 64 KB across its five record envelopes. Twenty-five
 * rows stay comfortably inside the 2 MB page budget, where the 4,000-row narrow-table
 * default can exceed it.
 */
const TODO_ITEMS_PAGE_SIZE = 25;

/**
 * Bot requests and their cloud agent sessions have no database-level length caps on
 * their text and JSON columns, so each exported field is truncated to the bound declared
 * beside its reader. The page size is derived from that bound's worst-case serialized
 * row: NUL characters expand sixfold under JSON escaping, and the row is measured with
 * full record envelopes, not raw character counts.
 */
const BOT_REQUEST_PAGE_SIZE = budgetedPageSize('bot_requests', BOT_REQUEST_FIELD_LIMITS);

const BOT_REQUEST_CLOUD_AGENT_SESSION_PAGE_SIZE = budgetedPageSize(
  'bot_request_cloud_agent_sessions',
  BOT_REQUEST_CLOUD_AGENT_SESSION_FIELD_LIMITS
);

/**
 * `context_key` doubles as the record id and its reader caps it too, so the worst-case
 * row accounts for both the field and the id envelope.
 */
const AGENT_BRIEFING_CONTEXT_PREFERENCE_PAGE_SIZE = budgetedPageSize(
  'agent_briefing_context_preferences',
  AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELD_LIMITS,
  AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELD_LIMITS.context_key
);

/**
 * Workspace folders and worktrees cap their text, array and JSON fields with explicit
 * bounds, so each page size is derived from the worst-case serialized row. Folder ids
 * are fixed-width UUIDs; worktree ids are text and share the bounded identifier width.
 */
const CLOUD_AGENT_WORKSPACE_FOLDER_PAGE_SIZE = budgetedPageSize(
  'cloud_agent_workspace_folders',
  CLOUD_AGENT_WORKSPACE_FOLDER_FIELD_LIMITS,
  36
);

const CLOUD_AGENT_WORKTREE_PAGE_SIZE = budgetedPageSize(
  'cloud_agent_worktrees',
  CLOUD_AGENT_WORKTREE_FIELD_LIMITS,
  CLOUD_AGENT_WORKTREE_FIELD_LIMITS.parent_worktree_id
);

/**
 * Briefing snapshots carry `facts` and `summary` JSON capped at 48 KB each
 * (`BRIEFING_MAX_SNAPSHOT_BYTES`), so five rows stay well within the 2 MB page budget.
 */
const AGENT_BRIEFING_SNAPSHOT_PAGE_SIZE = 5;

/**
 * The one source that overrides the default UPWARD rather than down, because it is the
 * narrowest in the export and the default leaves half its budget unspent.
 *
 * Measured on the organization export of 2026-08-15: 0.25 KB per row, and the tightest
 * distribution of any source at 998 KB typical against 1,016 KB worst — under 2% spread,
 * so the worst case is the typical case. 8,000 rows is 2.0 MB, which is the budget, where
 * the shared default of 4,000 spends only 1.0 MB of it.
 *
 * Worth its own constant because this is the source that decides whether a large
 * organization finishes: it is both LAST in the order and the largest table in the
 * warehouse at 158,433,290 rows, so it inherits whatever deadline the thirteen before it
 * have left. The 2026-08-15 export died inside it having completed every other source.
 *
 * Expect roughly 60-90 seconds, not a fix. Fixed cost per page is only about a third of
 * this source's page time — it reads 0.79 KB/ms against ~1.5 for every other source,
 * being a keyset scan over the largest index here — so halving the page count does not
 * halve the time. See the note on the CPU ceiling in `worker.ts`.
 */
const MICRODOLLAR_JOURNAL_PAGE_SIZE = 8_000;

export { apiRequestLogBlobKey };

/**
 * Older export blobs stored opaque Enkrypt entries before the shared Enkrypt request log schema
 * existed. Keep accepting them here so existing exports do not lose request/response fields.
 */
const apiRequestLogBlobSchema = sharedApiRequestLogBlobSchema.extend({
  enkrypt: z.array(z.unknown()).optional(),
});

type ApiRequestLogRow = { id: string } & FieldValues<typeof API_REQUEST_LOG_FIELDS>;

type ApiRequestLogPayload = {
  request: string | null;
  response: string | null;
  response_truncated: boolean | null;
  error: string | null;
  enkrypt: string | null;
};

const EMPTY_API_REQUEST_LOG_PAYLOAD: ApiRequestLogPayload = {
  request: null,
  response: null,
  response_truncated: null,
  error: null,
  enkrypt: null,
};

function parseApiRequestLogPayload(text: string | null): ApiRequestLogPayload {
  if (text === null) return EMPTY_API_REQUEST_LOG_PAYLOAD;
  try {
    const parsed = apiRequestLogBlobSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return EMPTY_API_REQUEST_LOG_PAYLOAD;
    const blob = parsed.data;
    return {
      request: jsonValue(blob.request),
      response: blob.response,
      response_truncated: blob.response_truncated ?? false,
      error: jsonValue(blob.error),
      enkrypt: blob.enkrypt === undefined ? null : jsonValue(blob.enkrypt),
    };
  } catch {
    return EMPTY_API_REQUEST_LOG_PAYLOAD;
  }
}

type ProjectRow = { id: string } & FieldValues<typeof APP_BUILDER_PROJECT_FIELDS>;
type MessageRow = { id: string } & FieldValues<typeof MESSAGE_FIELDS>;
type CloudAgentCodeReviewRow = FieldValues<typeof CLOUD_AGENT_CODE_REVIEW_FIELDS> & {
  most_significant_position: string;
  least_significant_position: string;
};
type CloudAgentFeedbackRow = {
  id: string;
  fields: { field: string; value: string | number | boolean | null }[];
};
type CloudAgentWorkspaceFolderRow = { id: string } & FieldValues<
  typeof CLOUD_AGENT_WORKSPACE_FOLDER_FIELDS
>;
type CloudAgentWorktreeRow = { worktree_id: string } & FieldValues<
  typeof CLOUD_AGENT_WORKTREE_FIELDS
>;
type CliSessionRow = FieldValues<typeof CLI_SESSIONS_FIELDS> & {
  most_significant_position: string;
  least_significant_position: string;
};

type CliSessionV2Row = {
  session_id: string;
  kilo_user_id: string;
  fields: { field: string; value: string | number | boolean | null }[];
};
type SessionClosedTurnRow = {
  kilo_user_id: string;
  session_id: string;
  turn_message_id: string;
  fields: { field: string; value: string | number | boolean | null }[];
};
type SystemPromptRow = {
  system_prompt_prefix_id: string;
  cursor_secondary: string;
} & FieldValues<typeof SYSTEM_PROMPT_FIELDS>;
type UserPromptRow = { id: string } & FieldValues<typeof USER_PROMPT_FIELDS>;
type UsageDailyRow = { cursor_owner: string | null } & FieldValues<typeof USAGE_DAILY_FIELDS>;
type MicrodollarUsageHourlyRow = FieldValues<typeof MICRODOLLAR_USAGE_HOURLY_FIELDS> & {
  /** The coalesced cursor values, read from the query rather than recomputed. */
  key: string[];
};
type ExternalUsageDailyRow = { cursor_owner: string | null } & FieldValues<
  typeof EXTERNAL_USAGE_DAILY_FIELDS
>;
type PlatformIntegrationRow = { id: string } & FieldValues<typeof PLATFORM_INTEGRATION_FIELDS>;
type SourceEmbeddingRow = { id: string } & FieldValues<typeof SOURCE_EMBEDDING_FIELDS>;
type SecurityFindingRow = {
  id: string;
  fields: { field: string; value: string | number | null }[];
};
type MicrodollarJournalRow = FieldValues<typeof MICRODOLLAR_JOURNAL_FIELDS> & {
  most_significant_position: string;
  least_significant_position: string;
};
type EnrichmentRow = { id: string } & FieldValues<typeof ENRICHMENT_FIELDS>;
type AudienceRow = FieldValues<typeof AUDIENCE_FIELDS>;
type UsageEnrichedRow = {
  id: string;
  fields: { field: string; value: string | number | null }[];
};
type UserAuthProviderRow = FieldValues<typeof USER_AUTH_PROVIDER_FIELDS> & {
  provider: string;
  provider_account_id: string;
};
type OrbCustomerRow = {
  id: string;
  fields: { field: string; value: string | null }[];
};
type ImpactAdvocateParticipantRow = {
  id: string;
  fields: { field: string; value: string | null }[];
};
type ImpactAdvocateRewardRedemptionRow = { id: string } & FieldValues<
  typeof IMPACT_ADVOCATE_REWARD_REDEMPTION_FIELDS
>;
type ImpactAdvocateRegistrationAttemptRow = { id: string } & FieldValues<
  typeof IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_FIELDS
>;
type ContributorChampionRow = {
  id: string;
  fields: { field: string; value: string | number | boolean | null }[];
};
type TodoListRow = { id: string } & FieldValues<typeof TODO_LISTS_FIELDS>;
type TodoItemRow = { id: string } & FieldValues<typeof TODO_ITEMS_FIELDS>;
type TodoItemSessionRow = FieldValues<typeof TODO_ITEM_SESSIONS_FIELDS> & {
  session_id: string;
  kilo_user_id: string;
};
type BotRequestRow = { id: string } & FieldValues<typeof BOT_REQUEST_FIELDS>;
type BotRequestCloudAgentSessionRow = { id: string } & FieldValues<
  typeof BOT_REQUEST_CLOUD_AGENT_SESSION_FIELDS
>;
type AgentBriefingSnapshotRow = { id: string } & FieldValues<typeof AGENT_BRIEFING_SNAPSHOT_FIELDS>;
type AgentBriefingPreferencesRow = FieldValues<typeof AGENT_BRIEFING_PREFERENCES_FIELDS>;
type AgentBriefingContextPreferenceRow = {
  id: string;
  rawContextKey: string;
} & FieldValues<typeof AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELDS>;
type DeploymentEventRow = FieldValues<typeof DEPLOYMENT_EVENT_FIELDS> & {
  event_id: string;
};
type CodeIndexingSearchRow = { id: string } & FieldValues<typeof CODE_INDEXING_SEARCH_FIELDS>;
type CodeIndexingRow = { id: string } & FieldValues<typeof CODE_INDEXING_MANIFEST_FIELDS>;

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`Replica row has invalid ${field}`);
  return value;
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null) return null;
  return requiredString(value, field);
}

/**
 * A warehouse text column, where anything that is not a string reads as absent.
 *
 * Deliberately more tolerant than `nullableString`, and for the same reason
 * `warehouseProfileValue` is: these columns are unconstrained nullable text, and the
 * warehouse's own load checks count nulls rather than forbidding shapes. A strict mapper
 * throws a plain `Error`, which `handleGenerationFailure` treats as retryable, so a single
 * odd cell would spend the queue's four retries on a value frozen in the snapshot that no
 * retry can change, and then fail the whole export.
 *
 * The strictness is worth keeping on the primary, where the columns are NOT NULL and a
 * type mismatch means the query named the wrong one. Here it protects nothing: the probe
 * already guarantees the column exists, so the only thing left to be strict about is the
 * value, and one unusable value is not worth an export.
 */
function warehouseText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function warehouseBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** A PostgreSQL integer transported as text, number, or bigint by the active type parser. */
function warehouseIntegerText(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === 'bigint' || typeof value === 'string') return String(value);
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}

function requiredCursorValue(value: unknown): string {
  if (typeof value === 'bigint' || typeof value === 'string') return String(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  throw new Error('Replica row has invalid cursor');
}

/**
 * A `numeric` column, read as a number.
 *
 * Both branches are load-bearing rather than defensive. Postgres drivers may hand a
 * `numeric` back as a string, to avoid the precision loss of a float, or as a number if a
 * type parser is registered for the OID. Passing this through `warehouseText` would
 * silently drop the value on whichever of the two the driver did not do.
 *
 * A number rather than the text, because the one column that needs this is a score and a
 * quoted score reads as a label. `numeric(3,1)` has three significant digits, so nothing
 * is lost converting it; a wider numeric would need the string form kept instead.
 *
 * Lenient like `warehouseText`, and for the same reason: an unparseable cell is one bad
 * value, not grounds for failing an export against a frozen snapshot.
 */
function warehouseNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoTimestamp(value: unknown, field: string): string {
  if (!(typeof value === 'string' || value instanceof Date)) {
    throw new Error(`Replica row has invalid ${field}`);
  }
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) throw new Error(`Replica row has invalid ${field}`);
  return timestamp.toISOString();
}

function nullableTimestamp(value: unknown, field: string): string | null {
  if (value === null) return null;
  return isoTimestamp(value, field);
}

/**
 * The cursor for the next page, or null when this page ends the source.
 *
 * A full page is assumed to imply another page exists. That costs one extra empty
 * read when the row count is an exact multiple of the page size, which is cheaper
 * than the alternative failure: stopping early and silently truncating a user's
 * export. Defined once so this trade-off cannot be changed for some sources and
 * missed for others.
 */
function nextKeyCursor<Row>(
  rows: Row[],
  limit: number,
  keyOf: (row: Row) => string[]
): KeyCursor | null {
  const lastRow = rows.at(-1);
  if (rows.length < limit || !lastRow) return null;
  return { key: keyOf(lastRow) };
}

/** Digits only, so a cursor value can never carry anything but a key back into a query. */
function digitString(value: unknown, field: string): string {
  const text = requiredString(value, field);
  if (!/^\d+$/.test(text)) throw new Error(`Warehouse row has invalid ${field}`);
  return text;
}

/**
 * jsonb payload as text. SQL NULL is excluded by the export filter, so a null here is
 * the jsonb value 'null' and is preserved as a null record rather than the string.
 */
function jsonValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

export type SessionTranscriptRequest = UserDataExportSessionTranscriptRequest;

/**
 * One database, deliberately. The export used to read the primary as well, for profile
 * columns the warehouse did not carry; those columns are no longer returned, so the
 * primary is not read at all and every field in a file is as of the same snapshot.
 */
export type SourceAdapterQueries = {
  /** Export warehouse. Read only, frozen at its load cutoff. */
  warehouseQuery: ReplicaQuery;
  /** Reads an API request log payload from R2, or null when the object is absent. */
  readApiRequestLogBlob?: (key: string) => Promise<string | null>;
  /**
   * Reads a v2 session transcript from session-ingest, or null when the session has no
   * transcript or has been retired. Service and authentication failures reject so the
   * source fails rather than silently dropping transcripts.
   */
  readSessionTranscript?: (input: SessionTranscriptRequest) => Promise<string | null>;
};

/**
 * One manifest per export source: the adapter name, the warehouse table it reads and the
 * queries it exposes. Everything derived from a source's metadata or applicability comes
 * from here, so a source cannot be wired into the export while missing a query, or
 * claimed user-only while still exposing an organization reading.
 */
type SourceManifestEntry = {
  readonly warehouseTable: string;
  readonly queries: readonly (readonly [string, SourceQueryDefinition])[];
};

export const SOURCE_MANIFEST = {
  kilocode_users: {
    warehouseTable: 'users',
    queries: [['warehouseProfileQuery', warehouseProfileQuery]],
  },
  app_builder_projects: {
    warehouseTable: 'app_builder_projects',
    queries: [
      ['projectUserQuery', projectQueries.user],
      ['projectOrgQuery', projectQueries.organization],
    ],
  },
  app_builder_messages: {
    warehouseTable: 'app_builder_messages',
    queries: [
      ['messageUserQuery', messageQueries.user],
      ['messageOrgQuery', messageQueries.organization],
    ],
  },
  cli_sessions: {
    warehouseTable: 'cli_sessions',
    queries: [
      ['cliSessionUserQuery', cliSessionQueries.user],
      ['cliSessionOrgQuery', cliSessionQueries.organization],
    ],
  },
  cli_sessions_v2: {
    warehouseTable: 'cli_sessions_v2',
    queries: [
      ['cliSessionsV2UserQuery', cliSessionsV2Queries.user],
      ['cliSessionsV2OrgQuery', cliSessionsV2Queries.organization],
    ],
  },
  session_closed_turns: {
    warehouseTable: 'session_closed_turns',
    queries: [
      ['sessionClosedTurnsUserQuery', sessionClosedTurnsQueries.user],
      ['sessionClosedTurnsOrgQuery', sessionClosedTurnsQueries.organization],
    ],
  },
  cloud_agent_code_reviews: {
    warehouseTable: 'cloud_agent_code_reviews',
    queries: [
      ['cloudAgentCodeReviewUserQuery', cloudAgentCodeReviewQueries.user],
      ['cloudAgentCodeReviewOrgQuery', cloudAgentCodeReviewQueries.organization],
    ],
  },
  cloud_agent_feedback: {
    warehouseTable: 'cloud_agent_feedback',
    queries: [
      ['cloudAgentFeedbackUserQuery', cloudAgentFeedbackQueries.user],
      ['cloudAgentFeedbackOrgQuery', cloudAgentFeedbackQueries.organization],
    ],
  },
  cloud_agent_workspace_folders: {
    warehouseTable: 'cloud_agent_workspace_folders',
    queries: [
      ['cloudAgentWorkspaceFolderUserQuery', cloudAgentWorkspaceFolderQueries.user],
      ['cloudAgentWorkspaceFolderOrgQuery', cloudAgentWorkspaceFolderQueries.organization],
    ],
  },
  cloud_agent_worktrees: {
    warehouseTable: 'cloud_agent_worktrees',
    queries: [
      ['cloudAgentWorktreeUserQuery', cloudAgentWorktreeQueries.user],
      ['cloudAgentWorktreeOrgQuery', cloudAgentWorktreeQueries.organization],
    ],
  },
  user_feedback: {
    warehouseTable: 'user_feedback',
    queries: [['userFeedbackUserQuery', userFeedbackQuery]],
  },
  app_reported_messages: {
    warehouseTable: 'app_reported_messages',
    queries: [['appReportedMessageUserQuery', appReportedMessageQuery]],
  },
  system_prompt_prefix: {
    warehouseTable: 'system_prompt_prefix',
    queries: [
      ['systemPromptUserQuery', systemPromptQueries.user],
      ['systemPromptOrgQuery', systemPromptQueries.organization],
    ],
  },
  microdollar_usage_metadata: {
    warehouseTable: 'microdollar_usage_metadata',
    queries: [
      ['userPromptUserQuery', userPromptQueries.user],
      ['userPromptOrgQuery', userPromptQueries.organization],
    ],
  },
  code_indexing_manifest: {
    warehouseTable: 'code_indexing_manifest',
    queries: [
      ['codeIndexingUserQuery', codeIndexingQueries.user],
      ['codeIndexingOrgQuery', codeIndexingQueries.organization],
    ],
  },
  code_indexing_search: {
    warehouseTable: 'code_indexing_search',
    queries: [
      ['codeIndexingSearchUserQuery', codeIndexingSearchQueries.user],
      ['codeIndexingSearchOrgQuery', codeIndexingSearchQueries.organization],
    ],
  },
  deployment_events: {
    warehouseTable: 'deployment_events',
    queries: [
      ['deploymentEventUserQuery', deploymentEventQueries.user],
      ['deploymentEventOrgQuery', deploymentEventQueries.organization],
    ],
  },
  source_embeddings: {
    warehouseTable: 'source_embeddings',
    queries: [
      ['sourceEmbeddingUserQuery', sourceEmbeddingQueries.user],
      ['sourceEmbeddingOrgQuery', sourceEmbeddingQueries.organization],
    ],
  },
  security_findings: {
    warehouseTable: 'security_findings',
    queries: [
      ['securityFindingUserQuery', securityFindingQueries.user],
      ['securityFindingOrgQuery', securityFindingQueries.organization],
    ],
  },
  usage_daily: {
    warehouseTable: 'usage_daily',
    queries: [
      ['usageDailyUserQuery', usageDailyQueries.user],
      ['usageDailyOrgQuery', usageDailyQueries.organization],
    ],
  },
  microdollar_usage_hourly: {
    warehouseTable: 'microdollar_usage_hourly',
    queries: [
      ['microdollarUsageHourlyUserQuery', microdollarUsageHourlyQueries.user],
      ['microdollarUsageHourlyOrgQuery', microdollarUsageHourlyQueries.organization],
    ],
  },
  external_usage_daily: {
    warehouseTable: 'external_usage_daily',
    queries: [
      ['externalUsageDailyUserQuery', externalUsageDailyQueries.user],
      ['externalUsageDailyOrgQuery', externalUsageDailyQueries.organization],
    ],
  },
  platform_integrations: {
    warehouseTable: 'platform_integrations',
    queries: [
      ['platformIntegrationUserQuery', platformIntegrationQueries.user],
      ['platformIntegrationOrgQuery', platformIntegrationQueries.organization],
    ],
  },
  microdollar_usage_journal: {
    warehouseTable: 'microdollar_usage_journal',
    queries: [
      ['microdollarJournalUserQuery', microdollarJournalQueries.user],
      ['microdollarJournalOrgQuery', microdollarJournalQueries.organization],
    ],
  },
  impact_advocate_participants: {
    warehouseTable: 'impact_advocate_participants',
    queries: [['impactAdvocateParticipantUserQuery', impactAdvocateParticipantQuery]],
  },
  impact_advocate_reward_redemptions: {
    warehouseTable: 'impact_advocate_reward_redemptions',
    queries: [['impactAdvocateRewardRedemptionUserQuery', impactAdvocateRewardRedemptionQuery]],
  },
  impact_advocate_registration_attempts: {
    warehouseTable: 'impact_advocate_registration_attempts',
    queries: [
      ['impactAdvocateRegistrationAttemptUserQuery', impactAdvocateRegistrationAttemptQuery],
    ],
  },
  orb_customer: {
    warehouseTable: 'orb_customer',
    queries: [['orbCustomerUserQuery', orbCustomerQuery]],
  },
  int_microdollar_usage_enriched: {
    warehouseTable: 'int_microdollar_usage_enriched',
    queries: [
      ['usageEnrichedUserQuery', usageEnrichedQueries.user],
      ['usageEnrichedOrgQuery', usageEnrichedQueries.organization],
    ],
  },
  audiences: { warehouseTable: 'audiences', queries: [['audienceUserQuery', audienceQuery]] },
  enrichment_data: {
    warehouseTable: 'enrichment_data',
    queries: [['enrichmentUserQuery', enrichmentQuery]],
  },
  user_auth_provider: {
    warehouseTable: 'user_auth_provider',
    queries: [['userAuthProviderUserQuery', userAuthProviderQuery]],
  },
  contributor_champion_contributors: {
    warehouseTable: 'contributor_champion_contributors',
    queries: [['contributorChampionContributorUserQuery', contributorChampionContributorQuery]],
  },
  contributor_champion_events: {
    warehouseTable: 'contributor_champion_events',
    queries: [['contributorChampionEventUserQuery', contributorChampionEventQuery]],
  },
  contributor_champion_memberships: {
    warehouseTable: 'contributor_champion_memberships',
    queries: [['contributorChampionMembershipUserQuery', contributorChampionMembershipQuery]],
  },
  api_request_log_2: {
    warehouseTable: 'api_request_log_2',
    queries: [
      ['apiRequestLogUserQuery', apiRequestLogQueries.user],
      ['apiRequestLogOrgQuery', apiRequestLogQueries.organization],
    ],
  },
  todo_lists: {
    warehouseTable: 'todo_lists',
    queries: [['todoListUserQuery', todoListQuery]],
  },
  todo_items: {
    warehouseTable: 'todo_items',
    queries: [['todoItemUserQuery', todoItemQuery]],
  },
  todo_item_sessions: {
    warehouseTable: 'todo_item_sessions',
    queries: [['todoItemSessionUserQuery', todoItemSessionQuery]],
  },
  bot_requests: {
    warehouseTable: 'bot_requests',
    queries: [['botRequestUserQuery', botRequestUserQuery]],
  },
  bot_request_cloud_agent_sessions: {
    warehouseTable: 'bot_request_cloud_agent_sessions',
    queries: [['botRequestCloudAgentSessionUserQuery', botRequestCloudAgentSessionUserQuery]],
  },
  agent_briefing_snapshots: {
    warehouseTable: 'agent_briefing_snapshots',
    queries: [['agentBriefingSnapshotUserQuery', agentBriefingSnapshotUserQuery]],
  },
  agent_briefing_preferences: {
    warehouseTable: 'agent_briefing_preferences',
    queries: [['agentBriefingPreferencesUserQuery', agentBriefingPreferencesUserQuery]],
  },
  agent_briefing_context_preferences: {
    warehouseTable: 'agent_briefing_context_preferences',
    queries: [
      ['agentBriefingContextPreferencesUserQuery', agentBriefingContextPreferencesUserQuery],
    ],
  },
} as const satisfies Record<string, SourceManifestEntry>;

type SourceManifestQueryPairs<Manifest extends Record<string, SourceManifestEntry>> =
  Manifest[keyof Manifest]['queries'][number];
type SourceManifestQueries<Manifest extends Record<string, SourceManifestEntry>> = {
  [Pair in SourceManifestQueryPairs<Manifest> as Pair[0]]: Pair[1];
};

function indexSourceQueries<Manifest extends Record<string, SourceManifestEntry>>(
  manifest: Manifest
): SourceManifestQueries<Manifest> {
  return Object.fromEntries(
    Object.values(manifest).flatMap(entry => entry.queries)
  ) as SourceManifestQueries<Manifest>;
}

/**
 * Reader maps for the legacy adapters that predate the per-field convention. One map
 * per source drives its SELECT list, row parsing and record emission, so exported
 * fields cannot drift between those three declarations.
 */
export const LEGACY_SOURCE_FIELDS = {
  cli_sessions: CLI_SESSIONS_FIELDS,
  cloud_agent_code_reviews: CLOUD_AGENT_CODE_REVIEW_FIELDS,
  code_indexing_manifest: CODE_INDEXING_MANIFEST_FIELDS,
  code_indexing_search: CODE_INDEXING_SEARCH_FIELDS,
  deployment_events: DEPLOYMENT_EVENT_FIELDS,
  source_embeddings: SOURCE_EMBEDDING_FIELDS,
  platform_integrations: PLATFORM_INTEGRATION_FIELDS,
  microdollar_usage_journal: MICRODOLLAR_JOURNAL_FIELDS,
  enrichment_data: ENRICHMENT_FIELDS,
  user_auth_provider: USER_AUTH_PROVIDER_FIELDS,
} as const satisfies Record<string, FieldReaderMap>;

const manifestQueries = indexSourceQueries(SOURCE_MANIFEST);
const { warehouseProfileQuery: profileQueryDefinition, ...warehouseSourceDefinitions } =
  manifestQueries;

/**
 * Sources that describe an individual and have no organization reading at all, so an
 * organization export never asks for them.
 *
 * `kilocode_users` is the identity section, which is a person's own profile. It was
 * excluded by a name check in `partitionSources` long before this set existed.
 *
 * `enrichment_data`, `audiences` and `user_auth_provider` have no organization column in
 * the warehouse whatsoever: what third parties assembled about a person, the marketing
 * view's copy of their address, and which identity providers they signed in with.
 * `orb_customer` has none either — it is a billing record from Orb, which has no notion of
 * a Kilo organization and reaches a person only through a derived user id.
 * `impact_advocate_participants` likewise scopes only to a Kilo user, carrying the
 * referral and contact details that person supplied to the advocate program.
 * `impact_advocate_reward_redemptions` likewise scopes only to a Kilo user, carrying the
 * reward redemption attempts and their payloads, which include the beneficiary's email.
 * `user_feedback` likewise scopes only to a Kilo user: the feedback they submitted, with
 * no organization column. `app_reported_messages` is the same shape: reported chat
 * messages owned only by the submitting Kilo user.
 * `todo_lists`, `todo_items` and `todo_item_sessions` are the same shape: user-authored
 * to-do data owned by one Kilo user, even when a list names an organization workspace.
 * The bot request/session and agent briefing tables likewise scope to one Kilo user: bot
 * rows by `created_by` or their parent request, briefing rows by `kilo_user_id`.
 *
 * The three contributor-champion tables likewise describe an individual only: contributor
 * profiles, pull requests and program memberships, joined to the requester by an explicit
 * account link or a case-insensitive email match. They have no organization reading, so
 * organization exports never ask for them.
 *
 * All are derived from the manifest above rather than listed again: an entry is user-only
 * exactly when it has no organization query. That keeps applicability in lockstep with the
 * query registry instead of letting a source claim one and read the other.
 */
export const USER_ONLY_SOURCES: ReadonlySet<string> = new Set(
  Object.entries(SOURCE_MANIFEST)
    .filter(([, entry]) => !entry.queries.some(([name]) => name.endsWith('OrgQuery')))
    .map(([name]) => name)
);

/**
 * Every source query paired with its single-subject scoping predicate, including the
 * profile row that is not an owned-row warehouse query.
 */
export const sourceQueryDefinitions = {
  ...warehouseSourceDefinitions,
  warehouseProfileQuery: profileQueryDefinition,
} as const satisfies Record<string, SourceQueryDefinition>;

function sourceAdapterIdentity<Name extends keyof typeof SOURCE_MANIFEST>(name: Name) {
  return {
    name,
    warehouseTable: SOURCE_MANIFEST[name].warehouseTable,
  };
}

/**
 * Run independent per-item async work with a fixed ceiling on in-flight calls while
 * keeping results in input order. On error, stop dispatching new items, wait for
 * already-started calls to settle, then reject with the first observed error.
 */
async function mapWithConcurrency<Item, Result>(
  items: readonly Item[],
  concurrency: number,
  work: (item: Item, index: number) => Promise<Result>
): Promise<Result[]> {
  const results: Result[] = [];
  if (items.length === 0) return results;
  let nextIndex = 0;
  let firstError: { error: unknown } | undefined;
  const runWorker = async (): Promise<void> => {
    while (firstError === undefined && nextIndex < items.length) {
      const index = nextIndex++;
      const item = items[index];
      if (item === undefined) return;
      try {
        results[index] = await work(item, index);
      } catch (error) {
        if (firstError === undefined) firstError = { error };
        return;
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, runWorker);
  await Promise.all(workers);
  if (firstError !== undefined) throw firstError.error;
  return results;
}

export function createSourceAdapters(queries: SourceAdapterQueries): SourceAdapter[] {
  const { warehouseQuery, readApiRequestLogBlob, readSessionTranscript } = queries;

  return [
    {
      // Reads the warehouse's `users`, not a table of its own name; the table comes from
      // the source manifest so adapter identity and query metadata cannot drift.
      ...sourceAdapterIdentity('kilocode_users'),
      async readPage(input): Promise<SourcePage> {
        if (input.cursor) return { records: [], nextCursor: null };
        // Identity is a property of a person, and the warehouse holds no organization
        // record at all — it has no `organizations` table, and `users` has no org
        // column. An organization export therefore has no identity section; the
        // organization it belongs to is named in the file header instead.
        if (input.subject.type !== 'user') return { records: [], nextCursor: null };
        const profileRows = await warehouseQuery(warehouseProfileQuery.query, [
          input.subject.kiloUserId,
        ]);

        // Terminal, not retryable. The warehouse copy can be genuinely absent — an
        // account created after the load cutoff, or a gap in the load. No retry makes it
        // appear, so this fails on the first attempt with the real reason instead of
        // spending the queue's retries to arrive at the same place with a generic error.
        const profile = profileRows[0];
        if (!profile) {
          throw new TerminalExportError(
            'export_identity_row_missing',
            'Your account was not found in the data snapshot this export reads from. This can happen when the account was created after the snapshot was taken.',
            'Identity row was not present in the export warehouse'
          );
        }

        return {
          records: IDENTITY_FIELDS.map(field => ({
            source: 'kilocode_users',
            field,
            value: warehouseText(profile[field]),
          })),
          nextCursor: null,
        };
      },
    },
    {
      ...sourceAdapterIdentity('app_builder_projects'),
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: ProjectRow[] = await warehouseQuery(projectQueries[input.subject.type].query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(APP_BUILDER_PROJECT_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'app_builder_projects',
              fields: APP_BUILDER_PROJECT_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('app_builder_messages'),
      pageSize: MESSAGE_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: MessageRow[] = await warehouseQuery(messageQueries[input.subject.type].query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(MESSAGE_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'app_builder_messages',
              fields: MESSAGE_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('cli_sessions'),
      async readPage(input): Promise<SourcePage> {
        const [afterMost, afterLeast] = keyCursorValues(input.cursor, 2);
        const rows: CliSessionRow[] = await warehouseQuery(
          cliSessionQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterMost, afterLeast, input.limit]
        ).then(result =>
          result.map(row => ({
            ...readFields(CLI_SESSIONS_FIELDS, row),
            most_significant_position: digitString(
              row.most_significant_position,
              'most_significant_position'
            ),
            least_significant_position: digitString(
              row.least_significant_position,
              'least_significant_position'
            ),
          }))
        );
        return {
          records: rows.flatMap(row => {
            const id = `${row.most_significant_position}.${row.least_significant_position}`;
            return fieldRecords({
              source: 'cli_sessions',
              fields: CLI_SESSIONS_FIELDS,
              id,
              row,
            });
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => [
            row.most_significant_position,
            row.least_significant_position,
          ]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('cli_sessions_v2'),
      pageSize: CLI_SESSIONS_V2_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [afterSession, afterUser] = keyCursorValues(input.cursor, 2);
        const rows: CliSessionV2Row[] = await warehouseQuery(
          cliSessionsV2Queries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterSession, afterUser, input.limit]
        ).then(result =>
          result.map(row => ({
            session_id: requiredString(row.session_id, 'session_id'),
            kilo_user_id: requiredString(row.kilo_user_id, 'kilo_user_id'),
            fields: Object.entries(CLI_SESSIONS_V2_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        const transcripts = readSessionTranscript
          ? await mapWithConcurrency(rows, CLI_SESSIONS_V2_TRANSCRIPT_CONCURRENCY, row =>
              readSessionTranscript({
                sessionId: row.session_id,
                kiloUserId: row.kilo_user_id,
                ...(input.subject.type === 'organization'
                  ? { organizationId: input.subject.organizationId }
                  : {}),
              })
            )
          : rows.map(() => null);
        const records: ExportRecord[] = [];
        for (const [index, row] of rows.entries()) {
          // `session_id` is only unique per owner; include the owner so an organization export
          // keeps distinct rows' fields and transcripts apart.
          const id = `${row.session_id}.${row.kilo_user_id}`;
          for (const field of row.fields) {
            records.push({
              source: 'cli_sessions_v2',
              id,
              field: field.field,
              value: field.value,
            });
          }
          records.push({
            source: 'cli_sessions_v2',
            id,
            field: 'transcript',
            value: transcripts[index] ?? null,
          });
        }
        return {
          records,
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.session_id, row.kilo_user_id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('session_closed_turns'),
      async readPage(input): Promise<SourcePage> {
        const [afterUser, afterSession, afterTurn] = keyCursorValues(input.cursor, 3);
        const rows: SessionClosedTurnRow[] = await warehouseQuery(
          sessionClosedTurnsQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterUser, afterSession, afterTurn, input.limit]
        ).then(result =>
          result.map(row => ({
            kilo_user_id: requiredString(row.kilo_user_id, 'kilo_user_id'),
            session_id: requiredString(row.session_id, 'session_id'),
            turn_message_id: requiredString(row.turn_message_id, 'turn_message_id'),
            fields: Object.entries(SESSION_CLOSED_TURNS_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row => {
            // `(kilo_user_id, session_id, turn_message_id)` is the table primary key; two owners
            // can share both ids, so include the owner to keep organization records distinct.
            const id = `${row.kilo_user_id}.${row.session_id}.${row.turn_message_id}`;
            return row.fields.map(field => ({
              source: 'session_closed_turns',
              id,
              field: field.field,
              value: field.value,
            }));
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => [
            row.kilo_user_id,
            row.session_id,
            row.turn_message_id,
          ]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('cloud_agent_code_reviews'),
      pageSize: CODE_REVIEW_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [afterMost, afterLeast] = keyCursorValues(input.cursor, 2);
        const rows: CloudAgentCodeReviewRow[] = await warehouseQuery(
          cloudAgentCodeReviewQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterMost, afterLeast, input.limit]
        ).then(result =>
          result.map(row => ({
            ...readFields(CLOUD_AGENT_CODE_REVIEW_FIELDS, row),
            // The cursor pair, read strictly: a page that could not say where it ended
            // would restart the source rather than continue it.
            most_significant_position: digitString(
              row.most_significant_position,
              'most_significant_position'
            ),
            least_significant_position: digitString(
              row.least_significant_position,
              'least_significant_position'
            ),
          }))
        );
        return {
          records: rows.flatMap(row => {
            const id = `${row.most_significant_position}.${row.least_significant_position}`;
            return fieldRecords({
              source: 'cloud_agent_code_reviews',
              fields: CLOUD_AGENT_CODE_REVIEW_FIELDS,
              id,
              row,
            });
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => [
            row.most_significant_position,
            row.least_significant_position,
          ]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('cloud_agent_feedback'),
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: CloudAgentFeedbackRow[] = await warehouseQuery(
          cloudAgentFeedbackQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(CLOUD_AGENT_FEEDBACK_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'cloud_agent_feedback',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('cloud_agent_workspace_folders'),
      pageSize: CLOUD_AGENT_WORKSPACE_FOLDER_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: CloudAgentWorkspaceFolderRow[] = await warehouseQuery(
          cloudAgentWorkspaceFolderQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(CLOUD_AGENT_WORKSPACE_FOLDER_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'cloud_agent_workspace_folders',
              fields: CLOUD_AGENT_WORKSPACE_FOLDER_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('cloud_agent_worktrees'),
      pageSize: CLOUD_AGENT_WORKTREE_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: CloudAgentWorktreeRow[] = await warehouseQuery(
          cloudAgentWorktreeQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            worktree_id: requiredString(row.worktree_id, 'worktree_id'),
            ...readFields(CLOUD_AGENT_WORKTREE_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'cloud_agent_worktrees',
              fields: CLOUD_AGENT_WORKTREE_FIELDS,
              id: row.worktree_id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.worktree_id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('user_feedback'),
      pageSize: USER_FEEDBACK_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. user_feedback has no organization column.
        if (input.subject.type !== 'user') {
          throw new Error('user_feedback has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: CloudAgentFeedbackRow[] = await warehouseQuery(userFeedbackQuery.query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(USER_FEEDBACK_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'user_feedback',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('app_reported_messages'),
      pageSize: APP_REPORTED_MESSAGE_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. app_reported_messages has no organization column.
        if (input.subject.type !== 'user') {
          throw new Error('app_reported_messages has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: CloudAgentFeedbackRow[] = await warehouseQuery(appReportedMessageQuery.query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.report_id, 'report_id'),
            fields: Object.entries(APP_REPORTED_MESSAGE_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'app_reported_messages',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('system_prompt_prefix'),
      async readPage(input): Promise<SourcePage> {
        const [afterId, afterSecondary] = keyCursorValues(input.cursor, 2);
        const rows: SystemPromptRow[] = await warehouseQuery(
          systemPromptQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterId, afterSecondary, input.limit]
        ).then(result =>
          result.map(row => ({
            system_prompt_prefix_id: digitString(
              row.system_prompt_prefix_id,
              'system_prompt_prefix_id'
            ),
            // COALESCE in the query means this is '' rather than null on a personal row,
            // so the cursor always has a comparable value to carry forward.
            cursor_secondary: requiredString(row.cursor_secondary, 'cursor_secondary'),
            ...readFields(SYSTEM_PROMPT_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row => {
            // The prefix id repeats across the triple, so it cannot identify a row on
            // its own. The pair that orders the page does.
            const id = `${row.system_prompt_prefix_id}.${row.cursor_secondary}`;
            return fieldRecords({
              source: 'system_prompt_prefix',
              fields: SYSTEM_PROMPT_FIELDS,
              id,
              row,
            });
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => [
            row.system_prompt_prefix_id,
            row.cursor_secondary,
          ]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('microdollar_usage_metadata'),
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: UserPromptRow[] = await warehouseQuery(
          userPromptQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(USER_PROMPT_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'microdollar_usage_metadata',
              fields: USER_PROMPT_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('code_indexing_manifest'),
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: CodeIndexingRow[] = await warehouseQuery(
          codeIndexingQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            // The field readers are lenient through `warehouseText`, though all three are
            // NOT NULL on the primary: the warehouse declares no constraints, and a strict
            // mapper would spend the queue's retries on a value frozen in the snapshot. See
            // the note on `warehouseText`.
            ...readFields(CODE_INDEXING_MANIFEST_FIELDS, row),
          }))
        );
        return {
          // Records per manifest row, sharing the row's id, so a file and the branch and
          // project it was indexed under stay groupable. `file_hash`, `chunk_count` and
          // the line counts are deliberately not exported: they describe the index, not
          // the person's work.
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'code_indexing_manifest',
              fields: CODE_INDEXING_MANIFEST_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('code_indexing_search'),
      pageSize: SEARCH_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: CodeIndexingSearchRow[] = await warehouseQuery(
          codeIndexingSearchQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            // Every column here is NOT NULL on the primary, and the warehouse enforces
            // none of that, so each field reader tolerates a NULL the source could never
            // produce. What it does NOT have to tolerate is a wrong type: the loaded
            // column types still hold, so only the two text columns can carry something
            // unexpected, and only they need the lenient reader. `metadata` uses
            // `jsonValue` because the column is jsonb, so the driver hands back a parsed
            // object rather than text.
            ...readFields(CODE_INDEXING_SEARCH_FIELDS, row),
          }))
        );
        return {
          // Records per search, sharing the row's id, so the query, the project it ran
          // against and what it returned stay groupable as one search.
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'code_indexing_search',
              fields: CODE_INDEXING_SEARCH_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('deployment_events'),
      pageSize: DEPLOYMENT_EVENT_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [afterBuild, afterEvent] = keyCursorValues(input.cursor, 2);
        const rows: DeploymentEventRow[] = await warehouseQuery(
          deploymentEventQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterBuild, afterEvent, input.limit]
        ).then(result =>
          result.map(row => ({
            // The cursor pair, so both are read strictly: a page that could not say where
            // it ended would silently restart the source rather than continue it. The
            // remaining fields are LEFT JOIN results or unconstrained warehouse columns,
            // so their readers are lenient. See the note on `warehouseText`.
            ...readFields(DEPLOYMENT_EVENT_FIELDS, row),
            event_id: digitString(row.event_id, 'event_id'),
          }))
        );
        return {
          records: rows.flatMap(row => {
            // `event_id` is unique only within a build, so the pair identifies the event.
            // The same shape `cli_sessions` uses for its journal positions.
            const id = `${row.build_id}.${row.event_id}`;
            return fieldRecords({
              source: 'deployment_events',
              fields: DEPLOYMENT_EVENT_FIELDS,
              id,
              row,
            });
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.build_id, row.event_id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('source_embeddings'),
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: SourceEmbeddingRow[] = await warehouseQuery(
          sourceEmbeddingQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(SOURCE_EMBEDDING_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'source_embeddings',
              fields: SOURCE_EMBEDDING_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('security_findings'),
      pageSize: SECURITY_FINDING_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: SecurityFindingRow[] = await warehouseQuery(
          securityFindingQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(SECURITY_FINDING_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'security_findings',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('usage_daily'),
      async readPage(input): Promise<SourcePage> {
        const [afterOwner, afterCountry] = keyCursorValues(input.cursor, 2);
        const rows: UsageDailyRow[] = await warehouseQuery(
          usageDailyQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterOwner, afterCountry, input.limit]
        ).then(result =>
          result.map(row => ({
            cursor_owner: warehouseText(row.cursor_owner),
            ...readFields(USAGE_DAILY_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'usage_daily',
              fields: USAGE_DAILY_FIELDS,
              id: cursorKeyOrSentinel(row.country_code),
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [
            cursorKeyOrSentinel(row.cursor_owner),
            cursorKeyOrSentinel(row.country_code),
          ]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('microdollar_usage_hourly'),
      async readPage(input): Promise<SourcePage> {
        const [afterOwner, afterProject, afterCountryId, afterCountry] = keyCursorValues(
          input.cursor,
          4
        );
        const rows: MicrodollarUsageHourlyRow[] = await warehouseQuery(
          microdollarUsageHourlyQueries[input.subject.type].query,
          [
            subjectScopeValue(input.subject),
            afterOwner,
            afterProject,
            afterCountryId,
            afterCountry,
            input.limit,
          ]
        ).then(result =>
          result.map(row => ({
            ...readFields(MICRODOLLAR_USAGE_HOURLY_FIELDS, row),
            key: [0, 1, 2, 3].map(index => requiredCursorValue(row[`key_${index}`])),
          }))
        );
        return {
          records: rows.flatMap(row => {
            const id = row.key.slice(1).join('|');
            return fieldRecords({
              source: 'microdollar_usage_hourly',
              fields: MICRODOLLAR_USAGE_HOURLY_FIELDS,
              id,
              row,
            });
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => row.key),
        };
      },
    },
    {
      ...sourceAdapterIdentity('external_usage_daily'),
      async readPage(input): Promise<SourcePage> {
        const [afterOwner, afterCountry] = keyCursorValues(input.cursor, 2);
        const rows: ExternalUsageDailyRow[] = await warehouseQuery(
          externalUsageDailyQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterOwner, afterCountry, input.limit]
        ).then(result =>
          result.map(row => ({
            cursor_owner: warehouseText(row.cursor_owner),
            ...readFields(EXTERNAL_USAGE_DAILY_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'external_usage_daily',
              fields: EXTERNAL_USAGE_DAILY_FIELDS,
              id: cursorKeyOrSentinel(row.geoip_country_code),
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [
            cursorKeyOrSentinel(row.cursor_owner),
            cursorKeyOrSentinel(row.geoip_country_code),
          ]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('platform_integrations'),
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: PlatformIntegrationRow[] = await warehouseQuery(
          platformIntegrationQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(PLATFORM_INTEGRATION_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'platform_integrations',
              fields: PLATFORM_INTEGRATION_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('microdollar_usage_journal'),
      pageSize: MICRODOLLAR_JOURNAL_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [afterMost, afterLeast] = keyCursorValues(input.cursor, 2);
        const rows: MicrodollarJournalRow[] = await warehouseQuery(
          microdollarJournalQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), afterMost, afterLeast, input.limit]
        ).then(result =>
          result.map(row => ({
            ...readFields(MICRODOLLAR_JOURNAL_FIELDS, row),
            // The cursor pair, read strictly: a page that could not say where it ended
            // would restart the source rather than continue it.
            most_significant_position: digitString(
              row.most_significant_position,
              'most_significant_position'
            ),
            least_significant_position: digitString(
              row.least_significant_position,
              'least_significant_position'
            ),
          }))
        );
        return {
          records: rows.flatMap(row => {
            // The position pair identifies the event, not `payload_id`. Same shape as
            // `cli_sessions`, and for the reason set out on the query above.
            const id = `${row.most_significant_position}.${row.least_significant_position}`;
            return fieldRecords({
              source: 'microdollar_usage_journal',
              fields: MICRODOLLAR_JOURNAL_FIELDS,
              id,
              row,
            });
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => [
            row.most_significant_position,
            row.least_significant_position,
          ]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('impact_advocate_participants'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. A throw rather than an empty page, as with the other
        // user-only sources: this table has no organization scope to answer with.
        if (input.subject.type !== 'user') {
          throw new Error('impact_advocate_participants has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: ImpactAdvocateParticipantRow[] = await warehouseQuery(
          impactAdvocateParticipantQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(IMPACT_ADVOCATE_PARTICIPANT_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'impact_advocate_participants',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('impact_advocate_reward_redemptions'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. A throw rather than an empty page, as with the other
        // user-only sources: this table has no organization scope to answer with.
        if (input.subject.type !== 'user') {
          throw new Error('impact_advocate_reward_redemptions has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: ImpactAdvocateRewardRedemptionRow[] = await warehouseQuery(
          impactAdvocateRewardRedemptionQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(IMPACT_ADVOCATE_REWARD_REDEMPTION_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'impact_advocate_reward_redemptions',
              fields: IMPACT_ADVOCATE_REWARD_REDEMPTION_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('impact_advocate_registration_attempts'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. A throw rather than an empty page, as with the other
        // user-only sources: this table has no organization scope to answer with.
        if (input.subject.type !== 'user') {
          throw new Error('impact_advocate_registration_attempts has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: ImpactAdvocateRegistrationAttemptRow[] = await warehouseQuery(
          impactAdvocateRegistrationAttemptQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'impact_advocate_registration_attempts',
              fields: IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('orb_customer'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this before an organization export
        // reaches a read. Orb has no notion of a Kilo organization.
        if (input.subject.type !== 'user') {
          throw new Error('orb_customer has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: OrbCustomerRow[] = await warehouseQuery(orbCustomerQuery.query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(ORB_CUSTOMER_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'orb_customer',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('int_microdollar_usage_enriched'),
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: UsageEnrichedRow[] = await warehouseQuery(
          usageEnrichedQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(USAGE_ENRICHED_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'int_microdollar_usage_enriched',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('audiences'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable, on the same basis as `enrichment_data` below: no organization
        // reading of this table exists, so an empty page would answer a question the
        // source cannot be asked.
        if (input.subject.type !== 'user') {
          throw new Error('audiences has no organization scope');
        }
        const rows: AudienceRow[] = await warehouseQuery(audienceQuery.query, [
          subjectScopeValue(input.subject),
          input.limit,
        ]).then(result => result.map(row => readFields(AUDIENCE_FIELDS, row)));
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'audiences',
              fields: AUDIENCE_FIELDS,
              row,
            })
          ),
          // Always null: `kilo_user_id` is unique, so the scope predicate has already
          // returned everything this source holds for the subject. There is no second
          // page and no key left to page on.
          nextCursor: null,
        };
      },
    },
    {
      ...sourceAdapterIdentity('enrichment_data'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. Kept as a throw rather than an empty page because the
        // two are not the same statement — an empty page would tell an organization that
        // no enrichment is held, when the truth is that none was asked for.
        if (input.subject.type !== 'user') {
          throw new Error('enrichment_data has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: EnrichmentRow[] = await warehouseQuery(enrichmentQuery.query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(ENRICHMENT_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'enrichment_data',
              fields: ENRICHMENT_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('user_auth_provider'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. A throw rather than an empty page, for the same reason
        // `enrichment_data` throws — an empty page would tell an organization that no
        // accounts are linked, when the truth is that the question never applied to it.
        if (input.subject.type !== 'user') {
          throw new Error('user_auth_provider has no organization scope');
        }
        const [afterProvider, afterAccountId] = keyCursorValues(input.cursor, 2);
        const rows: UserAuthProviderRow[] = await warehouseQuery(userAuthProviderQuery.query, [
          subjectScopeValue(input.subject),
          afterProvider,
          afterAccountId,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            // The cursor pair, read strictly. Both are NOT NULL on the warehouse table —
            // the only two that are — and a page that could not say where it ended would
            // restart the source rather than continue it. Same handling as the position
            // pairs on the two journals.
            provider: requiredString(row.provider, 'provider'),
            provider_account_id: requiredString(row.provider_account_id, 'provider_account_id'),
            // Every field takes its lenient warehouse reader from the map: these columns
            // are nullable and unconstrained here, and one odd cell is not worth failing
            // an export against a frozen snapshot. See `warehouseText`.
            ...readFields(USER_AUTH_PROVIDER_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row => {
            // No record key: the pair that could serve as one was dropped from the
            // returned set, so two linked accounts supplying the same profile produce
            // indistinguishable records. The pair is still read, for the cursor.
            return fieldRecords({
              source: 'user_auth_provider',
              fields: USER_AUTH_PROVIDER_FIELDS,
              row,
            });
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => [
            row.provider,
            row.provider_account_id,
          ]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('contributor_champion_contributors'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. It has no organization column to answer with.
        if (input.subject.type !== 'user') {
          throw new Error('contributor_champion_contributors has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: ContributorChampionRow[] = await warehouseQuery(
          contributorChampionContributorQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(CONTRIBUTOR_CHAMPION_CONTRIBUTOR_FIELDS).map(
              ([field, read]) => ({ field, value: read(row[field]) })
            ),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'contributor_champion_contributors',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('contributor_champion_events'),
      async readPage(input): Promise<SourcePage> {
        if (input.subject.type !== 'user') {
          throw new Error('contributor_champion_events has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: ContributorChampionRow[] = await warehouseQuery(
          contributorChampionEventQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(CONTRIBUTOR_CHAMPION_EVENT_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'contributor_champion_events',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('contributor_champion_memberships'),
      async readPage(input): Promise<SourcePage> {
        if (input.subject.type !== 'user') {
          throw new Error('contributor_champion_memberships has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: ContributorChampionRow[] = await warehouseQuery(
          contributorChampionMembershipQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            fields: Object.entries(CONTRIBUTOR_CHAMPION_MEMBERSHIP_FIELDS).map(([field, read]) => ({
              field,
              value: read(row[field]),
            })),
          }))
        );
        return {
          records: rows.flatMap(row =>
            row.fields.map(({ field, value }) => ({
              source: 'contributor_champion_memberships',
              id: row.id,
              field,
              value,
            }))
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('api_request_log_2'),
      pageSize: API_REQUEST_LOG_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: ApiRequestLogRow[] = await warehouseQuery(
          apiRequestLogQueries[input.subject.type].query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(API_REQUEST_LOG_FIELDS, row),
          }))
        );
        const payloads = readApiRequestLogBlob
          ? await mapWithConcurrency(rows, API_REQUEST_LOG_BLOB_CONCURRENCY, async row => {
              const key = apiRequestLogBlobKey(row);
              const text = await readApiRequestLogBlob(key);
              return parseApiRequestLogPayload(text);
            })
          : rows.map(() => EMPTY_API_REQUEST_LOG_PAYLOAD);
        return {
          records: rows.flatMap((row, index) => {
            const payload = payloads[index] ?? EMPTY_API_REQUEST_LOG_PAYLOAD;
            return [
              ...fieldRecords({
                source: 'api_request_log_2',
                fields: API_REQUEST_LOG_FIELDS,
                id: row.id,
                row,
              }),
              {
                source: 'api_request_log_2',
                id: row.id,
                field: 'request',
                value: payload.request,
              },
              {
                source: 'api_request_log_2',
                id: row.id,
                field: 'response',
                value: payload.response,
              },
              {
                source: 'api_request_log_2',
                id: row.id,
                field: 'response_truncated',
                value: payload.response_truncated,
              },
              {
                source: 'api_request_log_2',
                id: row.id,
                field: 'error',
                value: payload.error,
              },
              {
                source: 'api_request_log_2',
                id: row.id,
                field: 'enkrypt',
                value: payload.enkrypt,
              },
            ];
          }),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('todo_lists'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. A list may name an organization workspace, but it
        // belongs to the individual whose account owns it.
        if (input.subject.type !== 'user') {
          throw new Error('todo_lists has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: TodoListRow[] = await warehouseQuery(todoListQuery.query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(TODO_LISTS_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'todo_lists',
              fields: TODO_LISTS_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('todo_items'),
      pageSize: TODO_ITEMS_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. todo_items has no organization column.
        if (input.subject.type !== 'user') {
          throw new Error('todo_items has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: TodoItemRow[] = await warehouseQuery(todoItemQuery.query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(TODO_ITEMS_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'todo_items',
              fields: TODO_ITEMS_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('todo_item_sessions'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. todo_item_sessions has no organization column.
        if (input.subject.type !== 'user') {
          throw new Error('todo_item_sessions has no organization scope');
        }
        const [afterSession, afterUser] = keyCursorValues(input.cursor, 2);
        const rows: TodoItemSessionRow[] = await warehouseQuery(todoItemSessionQuery.query, [
          subjectScopeValue(input.subject),
          afterSession,
          afterUser,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            ...readFields(TODO_ITEM_SESSIONS_FIELDS, row),
            session_id: requiredString(row.session_id, 'session_id'),
            kilo_user_id: requiredString(row.kilo_user_id, 'kilo_user_id'),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'todo_item_sessions',
              fields: TODO_ITEM_SESSIONS_FIELDS,
              id: row.session_id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.session_id, row.kilo_user_id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('bot_requests'),
      pageSize: BOT_REQUEST_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. Bot requests belong to the person who created them.
        if (input.subject.type !== 'user') {
          throw new Error('bot_requests has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: BotRequestRow[] = await warehouseQuery(botRequestUserQuery.query, [
          subjectScopeValue(input.subject),
          after,
          input.limit,
        ]).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(BOT_REQUEST_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'bot_requests',
              fields: BOT_REQUEST_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('bot_request_cloud_agent_sessions'),
      pageSize: BOT_REQUEST_CLOUD_AGENT_SESSION_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. Sessions are owned through their parent bot request.
        if (input.subject.type !== 'user') {
          throw new Error('bot_request_cloud_agent_sessions has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: BotRequestCloudAgentSessionRow[] = await warehouseQuery(
          botRequestCloudAgentSessionUserQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(BOT_REQUEST_CLOUD_AGENT_SESSION_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'bot_request_cloud_agent_sessions',
              fields: BOT_REQUEST_CLOUD_AGENT_SESSION_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('agent_briefing_snapshots'),
      pageSize: AGENT_BRIEFING_SNAPSHOT_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. Briefing snapshots belong to the individual.
        if (input.subject.type !== 'user') {
          throw new Error('agent_briefing_snapshots has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: AgentBriefingSnapshotRow[] = await warehouseQuery(
          agentBriefingSnapshotUserQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => ({
            id: requiredString(row.id, 'id'),
            ...readFields(AGENT_BRIEFING_SNAPSHOT_FIELDS, row),
          }))
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'agent_briefing_snapshots',
              fields: AGENT_BRIEFING_SNAPSHOT_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.id]),
        };
      },
    },
    {
      ...sourceAdapterIdentity('agent_briefing_preferences'),
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. Briefing preferences belong to the individual.
        if (input.subject.type !== 'user') {
          throw new Error('agent_briefing_preferences has no organization scope');
        }
        if (input.cursor) return { records: [], nextCursor: null };
        const rows: AgentBriefingPreferencesRow[] = await warehouseQuery(
          agentBriefingPreferencesUserQuery.query,
          [subjectScopeValue(input.subject), 1]
        ).then(result => result.map(row => readFields(AGENT_BRIEFING_PREFERENCES_FIELDS, row)));
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'agent_briefing_preferences',
              fields: AGENT_BRIEFING_PREFERENCES_FIELDS,
              row,
            })
          ),
          nextCursor: null,
        };
      },
    },
    {
      ...sourceAdapterIdentity('agent_briefing_context_preferences'),
      pageSize: AGENT_BRIEFING_CONTEXT_PREFERENCE_PAGE_SIZE,
      async readPage(input): Promise<SourcePage> {
        // Unreachable: `USER_ONLY_SOURCES` drops this source before an organization
        // export reaches a read. Per-context briefing preferences belong to the individual.
        if (input.subject.type !== 'user') {
          throw new Error('agent_briefing_context_preferences has no organization scope');
        }
        const [after] = keyCursorValues(input.cursor, 1);
        const rows: AgentBriefingContextPreferenceRow[] = await warehouseQuery(
          agentBriefingContextPreferencesUserQuery.query,
          [subjectScopeValue(input.subject), after, input.limit]
        ).then(result =>
          result.map(row => {
            const rawContextKey = requiredString(row.context_key, 'context_key');
            const fields = readFields(AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELDS, row);
            return {
              rawContextKey,
              id: fields.context_key ?? rawContextKey,
              ...fields,
            };
          })
        );
        return {
          records: rows.flatMap(row =>
            fieldRecords({
              source: 'agent_briefing_context_preferences',
              fields: AGENT_BRIEFING_CONTEXT_PREFERENCE_FIELDS,
              id: row.id,
              row,
            })
          ),
          nextCursor: nextKeyCursor(rows, input.limit, row => [row.rawContextKey]),
        };
      },
    },
  ];
}

/**
 * The only predicates that scope a query to a single subject. `kilo_user_id = $1`
 * matches rows one user owns; `organization_id = $1` matches rows one organization
 * owns; `id = $1` and `user_id = $1` match the user's own profile row on the primary
 * and in the warehouse respectively, which name the same column differently.
 *
 * All four take the subject id as their sole bind parameter, and none can match SQL
 * NULL. That bounds each query to one subject. It does not make the subjects disjoint,
 * and is not meant to: work done in an organization's workspace belongs to both that
 * organization and the person who did it. What the predicates do guarantee is the one
 * direction that matters, that an organization export can never reach a member's
 * personal workspace, since those rows carry no organization. See `SCOPE_COLUMNS`.
 *
 * A closed set rather than a free string: a source scoped some other way cannot
 * declare its own predicate and pass the guard below on a technicality. Widening
 * this list is the deliberate, reviewable act that adding such a source requires.
 */
export const SCOPE_PREDICATES = [
  'kilo_user_id = $1',
  'organization_id = $1',
  'id = $1',
  'user_id = $1',
  CONTRIBUTOR_CHAMPION_MEMBERSHIP_SCOPE,
  CONTRIBUTOR_CHAMPION_CONTRIBUTOR_SCOPE,
  CONTRIBUTOR_CHAMPION_EVENT_SCOPE,
  IMPACT_ADVOCATE_REWARD_REDEMPTION_SCOPE,
  IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_SCOPE,
  BOT_REQUEST_USER_SCOPE,
  BOT_REQUEST_CLOUD_AGENT_SESSION_SCOPE,
] as const;
export type ScopePredicate = (typeof SCOPE_PREDICATES)[number];

export type SourceQueryDefinition = {
  readonly query: string;
  readonly scope: ScopePredicate;
  readonly table: string;
  readonly columns: readonly string[];
  /**
   * Other warehouse tables the query reads in subqueries. The availability probe must
   * check these tables and columns too, since the warehouse loads table by table and a
   * source whose own table has landed can still fail at read time when a table its scope
   * references is missing.
   */
  readonly dependencies?: readonly {
    readonly table: string;
    readonly columns: readonly string[];
  }[];
};

/**
 * The closed `ScopePredicate` type rejects a predicate outside `SCOPE_PREDICATES`.
 *
 * Each source appears twice, once per subject, and the two must not agree: a query
 * named `*OrgQuery` scoped on `kilo_user_id` would export the wrong rows to the wrong
 * requester, which is the failure these definitions are here to make visible.
 */
function pickDefinitionField<
  Definitions extends Record<string, SourceQueryDefinition>,
  Field extends keyof SourceQueryDefinition,
>(definitions: Definitions, field: Field): Record<keyof Definitions, SourceQueryDefinition[Field]> {
  return Object.fromEntries(
    Object.entries(definitions).map(([name, definition]) => [name, definition[field]])
  ) as Record<keyof Definitions, SourceQueryDefinition[Field]>;
}

/**
 * Owned-row warehouse queries, both subject variants of each.
 *
 * The user variant filters on `kilo_user_id = $1` and returns everything that person
 * owns, in their personal workspace and in any organization workspace they worked in.
 * It skips rows an organization owns outright with no user attached, which exist on
 * `app_builder_projects`, `app_builder_messages` and `code_indexing_manifest`. On the last
 * of those every organization-scoped row is of that shape, so an organization's indexing
 * reaches only the organization variant.
 *
 * The organization variant filters on `organization_id = $1`, which returns that
 * organization's workspace and never a member's personal workspace, since the predicate
 * cannot match SQL NULL.
 *
 * The two therefore overlap on work done inside an organization, by design. See the note
 * on `SCOPE_COLUMNS` for the measured counts.
 *
 * `userQuery` is scoped differently (`id = $1`, the user's own row rather than a row it
 * owns) and is not part of this map.
 */
export const warehouseQueries = pickDefinitionField(warehouseSourceDefinitions, 'query');

export const sourceQueries = pickDefinitionField(sourceQueryDefinitions, 'query');

/**
 * The single-subject scoping predicate each query in `sourceQueries` must contain.
 */
export const sourceQueryScopes = pickDefinitionField(sourceQueryDefinitions, 'scope');

/**
 * Which of the tables an export wants are actually readable by it.
 *
 * The warehouse is loaded incrementally and the export ships ahead of it, so a source
 * naming a table that has not landed yet is an expected state rather than a fault. Asked
 * once per export, before anything is written, so the header can name what is missing
 * instead of the file simply ending early.
 *
 * Existence of the table is not sufficient. A table can be present from an earlier load
 * and still lack a column a newer query selects: the warehouse is loaded table by table,
 * and a source selecting a column against a not-yet-reloaded table fails at read time with
 * an undefined-column error rather than being classified unavailable. So this asks about
 * columns, and a source counts as present only when every column it requires is
 * there.
 *
 * Reads `information_schema` rather than probing with a real query: a probe that fails
 * is indistinguishable from a table that exists but is momentarily unreadable, and this
 * has to be a fact about the schema alone.
 */
export const warehouseColumnProbeQuery = `SELECT table_name, column_name
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = ANY($1::text[])`;

export type WarehouseTableRequirement = {
  table: string;
  requiredColumns: readonly string[];
  dependencies?: readonly { table: string; requiredColumns: readonly string[] }[];
};

/**
 * The owner column each single-subject predicate filters on, and which subject it
 * belongs to. Most predicates use the standard user/organization owner columns; a
 * source whose table names its owner column differently (such as reward redemptions'
 * `beneficiary_user_id`) declares it here so the probe requires it for the right subject
 * without listing it in the SELECT list.
 */
const SCOPE_PREDICATE_OWNER_COLUMNS: Partial<
  Record<ScopePredicate, { subject: keyof typeof SCOPE_COLUMNS; column: string }>
> = {
  [ownerScopePredicate('user')]: { subject: 'user', column: SCOPE_COLUMNS.user },
  [ownerScopePredicate('organization')]: {
    subject: 'organization',
    column: SCOPE_COLUMNS.organization,
  },
  [IMPACT_ADVOCATE_REWARD_REDEMPTION_SCOPE]: {
    subject: 'user',
    column: 'beneficiary_user_id',
  },
};

const OWNER_SCOPE_COLUMNS: ReadonlySet<string> = new Set([
  ...Object.values(SCOPE_COLUMNS),
  ...Object.values(SCOPE_PREDICATE_OWNER_COLUMNS).flatMap(owner => (owner ? [owner.column] : [])),
]);

function uniqueColumns(columns: readonly string[]): string[] {
  return [...new Set(columns)];
}

const sourceDefinitionsByTable = new Map<string, SourceQueryDefinition[]>();
for (const definition of Object.values(sourceQueryDefinitions)) {
  const definitions = sourceDefinitionsByTable.get(definition.table);
  if (definitions) definitions.push(definition);
  else sourceDefinitionsByTable.set(definition.table, [definition]);
}

const warehouseTableMetadata = [...sourceDefinitionsByTable].map(([table, definitions]) => {
  const columns = uniqueColumns(definitions.flatMap(definition => definition.columns));
  const ownerColumnsBySubject: Record<keyof typeof SCOPE_COLUMNS, Set<string>> = {
    user: new Set(),
    organization: new Set(),
  };
  for (const definition of definitions) {
    const owner = SCOPE_PREDICATE_OWNER_COLUMNS[definition.scope];
    if (owner) ownerColumnsBySubject[owner.subject].add(owner.column);
  }
  const dependencyColumns = new Map<string, Set<string>>();
  for (const definition of definitions) {
    for (const dependency of definition.dependencies ?? []) {
      const required = dependencyColumns.get(dependency.table) ?? new Set<string>();
      for (const column of dependency.columns) required.add(column);
      dependencyColumns.set(dependency.table, required);
    }
  }
  return {
    table,
    ownerColumns: columns.filter(column => OWNER_SCOPE_COLUMNS.has(column)),
    nonOwnerColumns: columns.filter(column => !OWNER_SCOPE_COLUMNS.has(column)),
    ownerColumnsBySubject: {
      user: [...ownerColumnsBySubject.user],
      organization: [...ownerColumnsBySubject.organization],
    },
    subjectScoped: definitions.some(
      definition => SCOPE_PREDICATE_OWNER_COLUMNS[definition.scope] !== undefined
    ),
    dependencies: [...dependencyColumns].map(([dependencyTable, required]) => ({
      table: dependencyTable,
      requiredColumns: [...required],
    })),
  };
});

const warehouseTableMetadataByTable = new Map(
  warehouseTableMetadata.map(metadata => [metadata.table, metadata] as const)
);

/**
 * Every warehouse column each source reads, excluding the subject-scoped owner columns
 * that `warehouseRequirements` adds per subject.
 *
 * Derived from the paired query definitions rather than maintained separately, so a
 * column a query selects, filters or orders on cannot be missing from the probe.
 *
 * The scope column is deliberately NOT listed here. It is added per subject below,
 * because requiring both would let a table missing `organization_id` be withheld from
 * personal exports too — dropping a section from an export that could have been served
 * perfectly well from `kilo_user_id`.
 *
 * `users` is scoped by `user_id`, which is one of its own columns rather than a scope
 * column, so it takes no addition.
 */
export const WAREHOUSE_SOURCE_COLUMNS: Record<string, readonly string[]> = Object.fromEntries(
  [
    ...warehouseTableMetadata.filter(metadata => metadata.table === 'users'),
    ...warehouseTableMetadata.filter(metadata => metadata.table !== 'users'),
  ].map(metadata => [metadata.table, metadata.nonOwnerColumns])
);

/**
 * The probe input for a set of adapters, for one subject.
 *
 * Subject-dependent because the two scopes read different owner columns, and a table
 * that can serve one is usable for that one even if it cannot serve the other. A query
 * whose cursor or ordering reads the opposite owner column declares it in its definition
 * metadata, so that column is required whichever subject is asking without any separate
 * table list.
 *
 * This does couple a personal export to a column only an organization export filters on
 * where a cursor spans both — deliberately. The alternative, falling back to a
 * single-column cursor when `organization_id` is absent, would page on a key that repeats
 * and silently skip rows at page boundaries, which is the defect the composite cursor
 * exists to fix. A source correctly reported as unavailable beats a section that quietly
 * omits prompts.
 */
export function warehouseRequirements(
  adapters: Pick<SourceAdapter, 'warehouseTable'>[],
  subjectType: ExportSubject['type']
): WarehouseTableRequirement[] {
  return adapters
    .map(adapter => adapter.warehouseTable)
    .filter((table): table is string => table !== undefined)
    .map(table => {
      const metadata = warehouseTableMetadataByTable.get(table);
      if (!metadata) return { table, requiredColumns: [] };
      const ownerColumns = metadata.subjectScoped
        ? uniqueColumns([...metadata.ownerColumnsBySubject[subjectType], ...metadata.ownerColumns])
        : metadata.ownerColumns;
      return {
        table,
        requiredColumns: [...ownerColumns, ...metadata.nonOwnerColumns],
        ...(metadata.dependencies.length > 0 ? { dependencies: metadata.dependencies } : {}),
      };
    });
}

export async function findPresentWarehouseTables(
  warehouseQuery: ReplicaQuery,
  requirements: WarehouseTableRequirement[]
): Promise<Set<string>> {
  if (requirements.length === 0) return new Set();
  const tables = [
    ...new Set([
      ...requirements.map(requirement => requirement.table),
      ...requirements.flatMap(requirement =>
        (requirement.dependencies ?? []).map(dependency => dependency.table)
      ),
    ]),
  ];
  const rows = await warehouseQuery(warehouseColumnProbeQuery, [tables]);
  const columnsByTable = new Map<string, Set<string>>();
  for (const row of rows) {
    const table = requiredString(row.table_name, 'table_name');
    const column = requiredString(row.column_name, 'column_name');
    const columns = columnsByTable.get(table) ?? new Set<string>();
    columns.add(column);
    columnsByTable.set(table, columns);
  }
  const hasColumns = (table: string, requiredColumns: readonly string[]) => {
    const columns = columnsByTable.get(table);
    // No columns at all means the table itself is absent.
    if (!columns) return false;
    return requiredColumns.every(column => columns.has(column));
  };
  return new Set(
    requirements
      .filter(
        requirement =>
          hasColumns(requirement.table, requirement.requiredColumns) &&
          (requirement.dependencies ?? []).every(dependency =>
            hasColumns(dependency.table, dependency.requiredColumns)
          )
      )
      .map(requirement => requirement.table)
  );
}
