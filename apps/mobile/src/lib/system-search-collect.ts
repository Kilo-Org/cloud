/* eslint-disable max-lines -- the collector decodes every source shape and the completeness checks live beside the decoders they guard */
/**
 * Collect the index documents from what the app already holds.
 *
 * The collector reads only the react-query cache (`getQueryCache().getAll()`)
 * plus the locally stored PR recents, so building the index never starts a
 * background fetch: no `fetchQuery`, `prefetchQuery`, `refetch` or tRPC
 * client is reachable from this module. Every cached value is decoded row by
 * row and a malformed row is skipped, never thrown on — one bad row must not
 * cost the rest of its page.
 */

import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import {
  PERSONAL_SECURITY_SCOPE,
  SECURITY_FINDING_QUERY_NARROWING_KEYS,
} from '@kilocode/app-shared/security-agent';
import { type Query, type QueryCacheNotifyEvent, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { AGENT_SESSION_LIST_NARROWING_KEYS } from '@/lib/agent-session-input';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { getRecentPrsForIndex, subscribeRecentPrsChanges } from '@/lib/pr-review/recent-prs';
import { dedupeBy } from '@/lib/query/dedupe-by-id';
import { sessionDisplayTitle } from '@/lib/session-display-title';
import {
  activeSessionSearchDocument,
  findingSearchDocument,
  inboxPrSearchDocument,
  PERSONAL_SOURCE_SCOPE,
  providerInboxSourceScope,
  providerPrSearchDocument,
  recentPrSearchDocument,
  recentPrSourceScopes,
  storedSessionSearchDocument,
  type SystemSearchDocument,
  systemSearchSourceKey,
  systemSearchSourceKeysOfId,
} from '@/lib/system-search-entries';
import { isPermissionDeniedError } from '@/lib/trpc-error';
import { parseTimestamp } from '@/lib/utils';

// ── cache decoding ─────────────────────────────────────────────────────────
// The cache holds `unknown` payloads, so each known query shape is decoded at
// this boundary. A page keeps its rows `unknown` so one malformed row is
// dropped alone; a payload that does not match at all yields no documents.

const sessionTimestampNumberSchema = z.number();
const sessionTimestampTextSchema = z.string();
const sessionTimestampInputSchema = z
  .union([sessionTimestampTextSchema, sessionTimestampNumberSchema, z.date()])
  .nullish();

/** The same value, already read as milliseconds, so rows carry a usable time. */
const sessionTimestampSchema = sessionTimestampInputSchema.transform(readSessionTimestamp);

/**
 * The row's update time in milliseconds, or null when it cannot be read.
 *
 * The read can hand back a `Date`, an ISO string, or a Postgres-rendered string,
 * and this module must accept all three: a schema that only accepted one would
 * drop the whole row, which costs the row its search entry as well. An
 * unreadable time only lowers the row's priority, never removes the row.
 */
function readSessionTimestamp(value: z.infer<typeof sessionTimestampInputSchema>): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.getTime();
  }
  const timestampNumber = sessionTimestampNumberSchema.safeParse(value);
  if (timestampNumber.success) {
    return Number.isFinite(timestampNumber.data) ? timestampNumber.data : null;
  }
  const text = sessionTimestampTextSchema.safeParse(value);
  if (!text.success) {
    return null;
  }
  const iso = parseTimestamp(text.data).getTime();
  if (!Number.isNaN(iso)) {
    return iso;
  }
  // Postgres renders `YYYY-MM-DD HH:MM:SS[.fff][+TZ]`, which is not the ISO form
  // every engine parses. Normalise the UTC suffix once, then let parseTimestamp
  // rewrite the separator and the offset's hours-only form, and give up if it
  // still does not read.
  const normalised = text.data.replace(/\s+UTC$/, 'Z');
  const parsed = parseTimestamp(normalised).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

const storedSessionRowSchema = z.object({
  session_id: z.string(),
  title: z.string().nullish(),
  organization_id: z.string().nullish(),
  git_branch: z.string().nullish(),
  updated_at: sessionTimestampSchema,
});

const storedSessionsPageSchema = z.object({ cliSessions: z.array(z.unknown()) });

const activeSessionRowSchema = z.object({
  id: z.string(),
  title: z.string().nullish(),
  organizationId: z.string().nullish(),
  gitBranch: z.string().nullish(),
  updatedAt: sessionTimestampSchema,
});

const activeSessionsDataSchema = z.object({ sessions: z.array(z.unknown()) });

const inboxItemRowSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string().nullish(),
});

const inboxPageSchema = z.object({ items: z.array(z.unknown()) });

// The GitLab/Bitbucket inbox row carries its own ref, so the document can
// route through the row's provider instead of a fixed platform.
const providerPrRefSchema = z.discriminatedUnion('platform', [
  z.object({
    platform: z.literal('github'),
    owner: z.string(),
    repo: z.string(),
    number: z.number(),
  }),
  z.object({
    platform: z.literal('gitlab'),
    projectPath: z.string(),
    mrIid: z.number(),
    instanceHint: z.string().optional(),
  }),
  z.object({
    platform: z.literal('bitbucket'),
    workspace: z.string(),
    repoSlug: z.string(),
    prId: z.number(),
  }),
]);

const providerInboxItemRowSchema = z.object({
  ref: providerPrRefSchema,
  title: z.string().nullish(),
});

const findingRowSchema = z.object({
  id: z.string(),
  title: z.string().nullish(),
  severity: z.string().nullish(),
  repo_full_name: z.string().nullish(),
});

const findingsPageSchema = z.object({ findings: z.array(z.unknown()) });

const queryKeyMetaSchema = z.object({ input: z.unknown().optional() });
const organizationScopeInputSchema = z.object({ organizationId: z.string() });
// The membership answer itself: one row per organization the account joined,
// and the organizations an owner or billing manager also reaches through each
// one.
const organizationsListDataSchema = z.array(
  z.object({
    organizationId: z.string().min(1),
    inheritedChildren: z.array(z.object({ organizationId: z.string().min(1) })).nullish(),
  })
);

/** A minimal decoder, so a row schema can be passed without its generics. */
type RowDecoder<TRow> = {
  safeParse: (value: unknown) => { success: true; data: TRow } | { success: false };
};

/**
 * Every document the app can build from its current cache, plus its stored PR
 * recents, deduped by id (first occurrence wins), together with the source
 * scopes this run could fully enumerate.
 *
 * The sources are what lets the sync distinguish "the source says the user can
 * no longer see this" from "the source's query is not in the cache this run"
 * (a cold start hydrates only a subset), so it never drops a still-valid entry
 * just because its query has not loaded yet. A scope is recorded only by a
 * source that enumerated it completely: an unfiltered list whose page window
 * `maxPages` has not trimmed, or the stored recents list, which is read whole.
 */
export type SystemSearchCollection = {
  documents: SystemSearchDocument[];
  observedSources: Set<string>;
  /**
   * The organizations a settled `organizations.list` read still names, or null
   * when no such read settled this run. This is the account's own answer about
   * which scopes it can open, so it is the evidence a source scope that stopped
   * answering cannot supply: the plan keeps only documents from an organization
   * this set names, and removes the ones it does not.
   *
   * Null is "the list has not settled" — absent from the cache, still loading,
   * or errored — and then nothing is removed on its strength, because a read
   * that did not happen proves nothing about the account's memberships.
   */
  accessibleOrganizations: Set<string> | null;
  /**
   * The named sessions this run could see, most recently updated first, for the
   * App Intents entity catalog — or null when no sessions read has settled.
   *
   * The Siri and Shortcuts picker offers the same rows the index carries, but
   * keyed by session id instead of by the route the index opens, because an
   * intent names a session and the app's own pipeline builds the destination.
   * The list is ordered by the row's own update time across every query, then
   * deduped and capped; `KiloSessionCatalogStore` applies the same bound on the
   * device.
   *
   * Null is "not loaded yet", not "no sessions": a launch collects an empty
   * cache before the stored history answers, and a rename drops the cached list
   * entry while the first page is refetched. Publishing either as an empty
   * catalog would wipe the titles a saved shortcut resolves against, so a null
   * leaves the stored catalog alone. An empty array is a settled read that
   * returned no sessions, which is the only evidence that nothing is left to
   * offer.
   */
  sessions: SessionCatalogEntry[] | null;
};

/** One session the App Intents entity catalog can offer, keyed by session id. */
export type SessionCatalogEntry = { id: string; title: string };

/**
 * A catalog entry with the row's own update time, so the merge across queries
 * can order by recency instead of by the order the cache happened to insert
 * the queries in, and the row's organization, so a scope the account lost can
 * be left out of the publish. Neither leaves this module.
 */
type SessionCatalogCandidate = SessionCatalogEntry & {
  updatedAt: number | null;
  organizationId: string | null;
};

/**
 * How many sessions the catalog keeps. The list is ordered by recency first, so
 * the cap drops the oldest titles — the ones least likely to be spoken. The
 * native store carries the same bound.
 */
const SESSION_CATALOG_MAX_ENTRIES = 50;

/**
 * One query's collected documents. `data`, `status` and `maxPages` are the
 * query fields the decode reads: a changed `status` or `maxPages` invalidates
 * the query memo, while a changed `data` wrapper rebuilds the combined output
 * from the per-page WeakMap caches so retained pages are decoded once.
 */
type QueryCollectionMemo = {
  data: unknown;
  status: Query['state']['status'];
  maxPages: unknown;
  documents: SystemSearchDocument[];
  sessions: SessionCatalogCandidate[];
  sessionsSettled: boolean;
  observedSource: string | null;
  /**
   * Per-page caches keyed by the retained page object identity. WeakMaps so a
   * page React Query drops can be collected, while a page retained across an
   * outer `{ pages }` append reuses its decoded rows and documents.
   */
  storedSessionPages: WeakMap<object, StoredSessionPage | null>;
  inboxPages: WeakMap<object, InboxPage | null>;
  providerInboxPages: WeakMap<object, InboxPage | null>;
  findingsPages: WeakMap<object, FindingsPage | null>;
};

/** One decoded stored-session page: rows reduced to their document and catalog candidate. */
type StoredSessionPage = {
  entries: {
    sessionId: string;
    document: SystemSearchDocument | null;
    session: SessionCatalogCandidate | null;
  }[];
};

/** One decoded inbox page: the documents its rows build. */
type InboxPage = { documents: SystemSearchDocument[] };

/** One decoded findings page: its documents and its completeness counters. */
type FindingsPage = {
  documents: SystemSearchDocument[];
  findingsCount: number | null;
  totalCount: number | null;
};

/**
 * Per-client memo of each cached query's documents, keyed by `queryHash`. Keyed
 * by the client so two clients holding the same query key never read each
 * other's documents (production has one `QueryClient`; the tests build a new
 * one per case), and WeakMap so the memo goes with the client it describes.
 */
const collectionsByClient = new WeakMap<QueryClient, Map<string, QueryCollectionMemo>>();

export async function collectSystemSearchDocuments(
  queryClient: QueryClient
): Promise<SystemSearchCollection> {
  const documents: SystemSearchDocument[] = [];
  const sessions: SessionCatalogCandidate[] = [];
  const observedSources = new Set<string>();
  const deniedSources = new Set<string>();
  let accessibleOrganizations: Set<string> | null = null;
  const settledSessionScopes: (string | null)[] = [];
  const collections = collectionsFor(queryClient);
  const seen = new Set<string>();
  for (const query of queryClient.getQueryCache().getAll()) {
    if (!isSystemSearchQueryKey(query.queryKey)) {
      // eslint-disable-next-line no-continue -- unrelated cache entries must not reach the decoder or memo
      continue;
    }
    if (query.state.status === 'error' && isPermissionDeniedError(query.state.error)) {
      const deniedSource = deniedFindingsSource(query.queryKey);
      if (deniedSource !== null) {
        deniedSources.add(deniedSource);
        observedSources.add(deniedSource);
      }
      // A denied query contributes no documents, sessions or memo; leaving its
      // hash out of `seen` also evicts any memo retained from before the denial.
      // eslint-disable-next-line no-continue -- permission-denied entries must not reach the decoder or memo
      continue;
    }
    const queryHash = query.queryHash;
    seen.add(queryHash);
    const collected = collectOrReuse(collections, query, queryHash);
    documents.push(...collected.documents);
    sessions.push(...collected.sessions);
    if (collected.sessionsSettled) {
      settledSessionScopes.push(sessionListOrganizationId(query.queryKey));
    }
    // Only a successful query that fully enumerated a source scope is
    // authoritative. A query can hold the family path without enumerating it —
    // the findings capacity probe fetches `limit: 1` under `listFindings`, a
    // filtered list enumerates a subset, and a window trimmed by `maxPages`
    // enumerates only the newest pages — so its success is not evidence that
    // the rest of the source is gone, and it must not authorise removing that
    // source's index entries.
    if (query.state.status === 'success' && collected.observedSource !== null) {
      observedSources.add(collected.observedSource);
    }
    // The account's membership list is the only read that speaks for the scopes
    // themselves rather than for the rows inside them. A settled payload names
    // every organization the account can open, so a scope it omits is gone
    // even when that scope's own query never answers again.
    if (query.state.status === 'success' && queryKeyPath(query.queryKey) === 'organizations.list') {
      const organizationIds = organizationIdsOfList(query.state.data);
      if (organizationIds !== null) {
        accessibleOrganizations ??= new Set<string>();
        for (const organizationId of organizationIds) {
          accessibleOrganizations.add(organizationId);
        }
      }
    }
  }
  // Drop the queries the cache no longer holds, so a removed-then-re-added
  // query decodes its new payload and the memo stays bounded to the cache.
  for (const queryHash of collections.keys()) {
    if (!seen.has(queryHash)) {
      collections.delete(queryHash);
    }
  }
  const recents = await recentPrDocuments(queryClient);
  documents.push(...recents.documents);
  for (const source of recents.observedSources) {
    observedSources.add(source);
  }
  const dedupedDocuments = dedupeBy(documents, document => document.id);
  const visibleDocuments =
    deniedSources.size === 0
      ? dedupedDocuments
      : dedupedDocuments.filter(
          document =>
            !systemSearchSourceKeysOfId(document.id).some(source => deniedSources.has(source))
        );
  const hasOpenableSettledScope = settledSessionScopes.some(
    organizationId =>
      organizationId === null ||
      accessibleOrganizations === null ||
      accessibleOrganizations.has(organizationId)
  );
  // A settled read of a scope that a settled membership list no longer names is
  // evidence that the only sessions this run saw belong to a scope the account
  // cannot open. Publishing an empty catalog there clears the device's stored
  // titles instead of leaving the revoked scope's sessions offered. Without any
  // such revocation — a cold launch before the history loads — the catalog
  // stays null so the stored titles are preserved.
  const hasRevokedSettledScope =
    accessibleOrganizations !== null &&
    settledSessionScopes.some(
      organizationId => organizationId !== null && !accessibleOrganizations.has(organizationId)
    );
  const hasRevokedSessionCandidate =
    accessibleOrganizations !== null &&
    sessions.some(
      session =>
        session.organizationId !== null && !accessibleOrganizations.has(session.organizationId)
    );
  let sessionCatalog: SessionCatalogEntry[] | null = null;
  if (hasOpenableSettledScope) {
    sessionCatalog = catalogEntries(sessions, accessibleOrganizations);
  } else if (hasRevokedSettledScope || hasRevokedSessionCandidate) {
    sessionCatalog = [];
  }
  return {
    documents: visibleDocuments,
    observedSources,
    accessibleOrganizations,
    // A settled read is the only thing that may replace the device's catalog.
    // Building the entries only then keeps the caller from publishing a
    // half-loaded cache under the account's titles. The read has to belong to a
    // scope the account can still open as well: a read from any other scope
    // carries only that scope's rows, so it must not replace titles the run has
    // not re-read.
    sessions: sessionCatalog,
  };
}

/**
 * The catalog's entries: one per session id, newest first, capped.
 *
 * A session from an organization a settled membership read no longer names
 * stays out: the catalog replaces the device's stored titles, so publishing it
 * would put that scope's names back into the picker on the same run that drops
 * its search entries. A personal session, and every session while no list has
 * settled, is unaffected.
 */
function catalogEntries(
  sessions: readonly SessionCatalogCandidate[],
  accessibleOrganizations: ReadonlySet<string> | null
): SessionCatalogEntry[] {
  return dedupeBy(
    sortedByRecency(sessions).filter(
      session =>
        session.organizationId === null ||
        accessibleOrganizations === null ||
        accessibleOrganizations.has(session.organizationId)
    ),
    session => session.id
  )
    .slice(0, SESSION_CATALOG_MAX_ENTRIES)
    .map(session => ({ id: session.id, title: session.title }));
}

/**
 * The candidates by their own update time, newest first, with a row that
 * carries no time after the rows that do. The sort is stable, so two rows that
 * share a time keep the order their query produced — the stored history before
 * the live list — which is what makes the cap drop the oldest titles instead of
 * whichever query the cache happened to insert last.
 */
function sortedByRecency(sessions: readonly SessionCatalogCandidate[]): SessionCatalogCandidate[] {
  return [...sessions].sort(
    (left, right) =>
      (right.updatedAt ?? Number.NEGATIVE_INFINITY) - (left.updatedAt ?? Number.NEGATIVE_INFINITY)
  );
}

/** The query memo belonging to one client, created on first use. */
function collectionsFor(queryClient: QueryClient): Map<string, QueryCollectionMemo> {
  const existing = collectionsByClient.get(queryClient);
  if (existing !== undefined) {
    return existing;
  }
  const created = new Map<string, QueryCollectionMemo>();
  collectionsByClient.set(queryClient, created);
  return created;
}

function createQueryCollectionMemo(query: Query): QueryCollectionMemo {
  return {
    data: query.state.data,
    status: query.state.status,
    maxPages: query.options.maxPages,
    documents: [],
    sessions: [],
    sessionsSettled: false,
    observedSource: null,
    storedSessionPages: new WeakMap(),
    inboxPages: new WeakMap(),
    providerInboxPages: new WeakMap(),
    findingsPages: new WeakMap(),
  };
}

/**
 * Decode a page once per retained page object identity and keep the result
 * (including a malformed-page failure) in the memo's WeakMap. A cache hit
 * returns without touching any property on the page object.
 */
function memoizedPage<TPage>(
  cache: WeakMap<object, TPage | null>,
  page: unknown,
  decode: (page: unknown) => TPage | null
): TPage | null {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- page objects come from the untyped react-query cache
  if (typeof page !== 'object' || page === null) {
    return null;
  }
  if (cache.has(page)) {
    return cache.get(page) ?? null;
  }
  const decoded = decode(page);
  cache.set(page, decoded);
  return decoded;
}

/** The shallow outer infinite-query envelope: only `pages` is read here. */
function pageList(data: unknown): unknown[] | null {
  const parsed = pagesDataSchema.safeParse(data);
  return parsed.success ? parsed.data.pages : null;
}

/**
 * One query's documents: reused from the memo when the payload identity it
 * decoded is unchanged, decoded and memoized otherwise. `data`, `status` and
 * `maxPages` are the fields the decode reads, so comparing them is enough to
 * know the cached entry describes the query in front of us.
 */
function collectOrReuse(
  collections: Map<string, QueryCollectionMemo>,
  query: Query,
  queryHash: string
): QueryDocuments {
  const existing = collections.get(queryHash);
  if (
    existing !== undefined &&
    existing.status === query.state.status &&
    existing.maxPages === query.options.maxPages
  ) {
    if (existing.data === query.state.data) {
      // The payload is the same object this entry decoded, so its documents and
      // their fingerprints are reused rather than rebuilt.
      return existing;
    }
    // The outer `{ pages }` wrapper changed (for example a pagination append)
    // while the query's status and page window did not: keep the per-page
    // caches so retained pages are not decoded again.
    return refreshQueryCollectionMemo(existing, query);
  }
  // A status or maxPages change invalidates the query-level memo (and its
  // per-page caches) exactly as it invalidated the old outer memo. The memo is
  // stored only after the decode succeeds, so a throwing decode leaves no
  // stale entry behind for later collections to reuse.
  const memo = createQueryCollectionMemo(query);
  const refreshed = refreshQueryCollectionMemo(memo, query);
  collections.set(queryHash, refreshed);
  return refreshed;
}

function refreshQueryCollectionMemo(memo: QueryCollectionMemo, query: Query): QueryCollectionMemo {
  const collected = documentsFromQuery(query, memo);
  memo.data = query.state.data;
  memo.status = query.state.status;
  memo.maxPages = query.options.maxPages;
  memo.documents = collected.documents;
  memo.sessions = collected.sessions;
  memo.sessionsSettled = collected.sessionsSettled;
  memo.observedSource = collected.observedSource;
  return memo;
}

/**
 * What one cached query carries: the documents it enumerates, and the source
 * scope key it fully enumerated, or null when it did not enumerate one. The
 * observed source is non-null only when `data` decoded as that source's list
 * payload, the key input carried no narrowing filter, and the page window was
 * not trimmed, so a probe, a filtered list or a partial window never claims a
 * source.
 */
type QueryDocuments = {
  documents: SystemSearchDocument[];
  /** The named sessions this query enumerates, for the intent catalog. */
  sessions: SessionCatalogCandidate[];
  /**
   * Whether this query delivered a sessions list this run may speak for: one
   * unfiltered stored-history payload with at least one page. A narrowed list
   * (one platform or repository) and a list the app has not fetched yet are not
   * whole answers, so neither may become the catalog.
   */
  sessionsSettled: boolean;
  observedSource: string | null;
};

const NOT_ENUMERATED: QueryDocuments = {
  documents: [],
  sessions: [],
  sessionsSettled: false,
  observedSource: null,
};

const sessionScopeInputSchema = z.object({ organizationId: z.string().min(1).nullish() });
const providerInboxPlatformSchema = z
  .enum(CODE_REVIEW_PLATFORMS)
  .refine(platform => platform !== 'github');
const providerInboxInputSchema = z
  .object({
    platform: providerInboxPlatformSchema,
    organizationId: z.string().optional(),
  })
  .strict();
const queryInputSchema = z.record(z.string(), z.unknown());
const maxPagesSchema = z.number();
const pagesDataSchema = z.object({ pages: z.array(z.unknown()) });
// The cursor-paginated lists (sessions, both inboxes) hand back the next
// cursor on every page and `null` on the terminal one. The schema demands the
// `null` marker, so a page that advertises a cursor, or carries no cursor field
// at all, parses as "not the end".
const terminalCursorPageSchema = z.object({ nextCursor: z.null() });
// The findings list is offset-paginated: its terminal marker is the page's own
// `totalCount` against the rows loaded so far, not a cursor.
const findingsCountPageSchema = z.object({
  findings: z.array(z.unknown()),
  totalCount: z.number(),
});

type QueryInput = z.infer<typeof queryInputSchema>;

function documentsFromQuery(query: Query, memo: QueryCollectionMemo): QueryDocuments {
  const queryKey = query.queryKey;
  const data = query.state.data;
  const path = queryKeyPath(queryKey);
  if (path === 'cliSessionsV2.list') {
    const pages = pageList(data);
    if (pages === null) {
      return NOT_ENUMERATED;
    }
    // The stored list is the cursor-paginated cliSessions shape, deduped by
    // session id with the first page's occurrence winning. Only a page object
    // this query has not decoded before is validated and built.
    const seenSessionIds = new Set<string>();
    const documents: SystemSearchDocument[] = [];
    const sessions: SessionCatalogCandidate[] = [];
    const queryOrganizationId = sessionListOrganizationId(queryKey);
    for (const page of pages) {
      const decoded = memoizedPage(memo.storedSessionPages, page, pageValue =>
        storedSessionPage(pageValue, queryOrganizationId)
      );
      if (decoded === null) {
        return NOT_ENUMERATED;
      }
      for (const entry of decoded.entries) {
        if (seenSessionIds.has(entry.sessionId)) {
          // eslint-disable-next-line no-continue -- duplicate session ids keep the first page's occurrence
          continue;
        }
        seenSessionIds.add(entry.sessionId);
        if (entry.document !== null) {
          documents.push(entry.document);
        }
        if (entry.session !== null) {
          sessions.push(entry.session);
        }
      }
    }
    return {
      documents,
      sessions,
      // A page-less payload is an infinite query the app has built and not
      // fetched, which is the cold-launch state; a narrowed list is one
      // platform's or repository's subset of the account's sessions. Neither is
      // the whole answer the catalog replaces the device's list with.
      sessionsSettled:
        pages.length > 0 &&
        !hasNarrowingFilter(queryInput(queryKey), AGENT_SESSION_LIST_NARROWING_KEYS),
      observedSource: sessionObservedSource(query, pages),
    };
  }
  if (path === 'activeSessions.list') {
    const parsed = activeSessionsDataSchema.safeParse(data);
    if (!parsed.success) {
      return NOT_ENUMERATED;
    }
    // The live list enumerates only currently running sessions, a subset of
    // the stored history that already carries every session, so it contributes
    // documents but never authorises a removal, and never becomes the catalog
    // on its own: a launch that has only the live list has not read the
    // history yet.
    const rows = decodedRows(parsed.data.sessions, activeSessionRowSchema);
    return {
      documents: rows.flatMap(row => presentOrEmpty(activeSessionSearchDocument(row))),
      sessions: namedSessions(
        // A live row without an organization attribution stays out of the
        // picker as well as out of the index, so the picker offers the same
        // rows the index does.
        rows
          .filter(row => row.organizationId !== undefined)
          .map(row => ({
            id: row.id,
            title: row.title,
            updatedAt: row.updatedAt,
            organizationId: row.organizationId ?? null,
          }))
      ),
      sessionsSettled: false,
      observedSource: null,
    };
  }
  if (path === 'githubPrReview.listInbox') {
    const pages = pageList(data);
    if (pages === null) {
      return NOT_ENUMERATED;
    }
    // The GitHub inbox is the whole GitHub provider list (`{}` is its only
    // input); the stored recents are unioned in below, so a GitHub id absent
    // from both is genuinely gone. A non-empty input is a filtered inbox.
    const input = queryInput(queryKey);
    const isDefaultInput = input !== null && Object.keys(input).length === 0;
    const documents: SystemSearchDocument[] = [];
    for (const page of pages) {
      const decoded = memoizedPage(memo.inboxPages, page, githubInboxPage);
      if (decoded === null) {
        return NOT_ENUMERATED;
      }
      documents.push(...decoded.documents);
    }
    return {
      documents,
      sessions: [],
      sessionsSettled: false,
      observedSource: isDefaultInput
        ? untrimmedSource(query, systemSearchSourceKey('pullRequests', 'github'), {
            pages,
            hasMore: cursorHasMore,
          })
        : null,
    };
  }
  if (path === 'providerReview.listInbox') {
    // GitLab and Bitbucket fetch their inbox under the provider query (the
    // GitHub inbox keeps its own query), so without this branch those rows
    // were only ever indexed when they were also recents. Each row carries
    // its ref, so the document routes through the row's own provider.
    const pages = pageList(data);
    if (pages === null) {
      return NOT_ENUMERATED;
    }
    const provider = providerInboxProvider(queryInput(queryKey));
    const organizationId = providerInboxOrganizationId(queryInput(queryKey));
    const documents: SystemSearchDocument[] = [];
    for (const page of pages) {
      const decoded = memoizedPage(memo.providerInboxPages, page, p =>
        providerInboxPage(p, organizationId)
      );
      if (decoded === null) {
        return NOT_ENUMERATED;
      }
      documents.push(...decoded.documents);
    }
    return {
      documents,
      sessions: [],
      sessionsSettled: false,
      observedSource:
        provider === null
          ? null
          : untrimmedSource(query, providerInboxSourceScope(provider, organizationId), {
              pages,
              hasMore: cursorHasMore,
            }),
    };
  }
  if (path === 'securityAgent.listFindings') {
    return findingsFromQuery(query, PERSONAL_SECURITY_SCOPE, memo);
  }
  if (path === 'organizations.securityAgent.listFindings') {
    const organization = organizationScope(queryKey);
    return organization === null ? NOT_ENUMERATED : findingsFromQuery(query, organization, memo);
  }
  return NOT_ENUMERATED;
}

function findingsFromQuery(query: Query, scope: string, memo: QueryCollectionMemo): QueryDocuments {
  const pages = pageList(query.state.data);
  if (pages === null) {
    return NOT_ENUMERATED;
  }
  const pageEntries: FindingsPage[] = [];
  for (const page of pages) {
    const decoded = memoizedPage(memo.findingsPages, page, p => findingsPage(p, scope));
    if (decoded === null) {
      return NOT_ENUMERATED;
    }
    pageEntries.push(decoded);
  }
  // The findings list is filtered by status/severity/outcome by default, so a
  // query with any of those keys enumerates only a subset and must not speak
  // for the whole scope. Only the unfiltered list (the "all" status) does.
  const filtered = hasNarrowingFilter(
    findingsFilters(query.queryKey),
    SECURITY_FINDING_QUERY_NARROWING_KEYS
  );
  return {
    documents: pageEntries.flatMap(entry => entry.documents),
    sessions: [],
    sessionsSettled: false,
    observedSource: filtered
      ? null
      : untrimmedSource(query, systemSearchSourceKey('findings', scope), {
          pages: pageEntries,
          hasMore: findingsHasMore,
        }),
  };
}

/**
 * The filters segment of a findings list key. The screen builds the list as
 * `[...queryKey(), filters]`, so the filters ride in tRPC's third segment while
 * the meta (carrying the organization input, if any) stays at index 1. A
 * length-two key (the capacity probe's `queryOptions` shape) keeps its input in
 * the meta instead.
 */
function findingsFilters(queryKey: readonly unknown[]): QueryInput | null {
  const filters = queryInputSchema.safeParse(queryKey[2]);
  return filters.success ? filters.data : queryInput(queryKey);
}

/**
 * The organization a stored-history query enumerates, or null for the personal
 * scope and for an input this module cannot read. The catalog's published set
 * is decided per settled read, so each read has to name the scope it speaks
 * for.
 */
function sessionListOrganizationId(queryKey: readonly unknown[]): string | null {
  const scope = sessionScopeInputSchema.safeParse(queryInput(queryKey));
  return scope.success ? (scope.data.organizationId ?? null) : null;
}

/**
 * The source key a stored-sessions query fully enumerated, or null when its
 * input narrows the list (a platform or repository filter) so it only carries
 * a subset of its scope.
 */
function sessionObservedSource(query: Query, pages: readonly unknown[]): string | null {
  const input = queryInput(query.queryKey);
  if (hasNarrowingFilter(input, AGENT_SESSION_LIST_NARROWING_KEYS)) {
    return null;
  }
  const scope = sessionScopeInputSchema.safeParse(input);
  const organizationId = scope.success ? scope.data.organizationId : undefined;
  return untrimmedSource(
    query,
    systemSearchSourceKey('sessions', organizationId ?? PERSONAL_SOURCE_SCOPE),
    { pages, hasMore: cursorHasMore }
  );
}

/**
 * The candidate source key, or null when the cached pages do not prove the
 * query enumerated the whole source. Two things can make the window partial:
 * a full `maxPages` window may already have evicted its oldest pages, and a
 * last page that advertises a further page means the query stopped early — a
 * refresh then holds only a prefix of the source, so its rows are a subset and
 * its success must not authorise removing the rest.
 */
function untrimmedSource<TPage>(
  query: Query,
  source: string,
  probe: { pages: readonly TPage[]; hasMore: (pages: readonly TPage[]) => boolean }
): string | null {
  const bound = maxPagesSchema.safeParse(query.options.maxPages);
  if (bound.success && probe.pages.length >= bound.data) {
    return null;
  }
  return probe.hasMore(probe.pages) ? null : source;
}

/**
 * Whether a cursor-paginated window stopped before the source's end. The last
 * page's `nextCursor: null` is the terminal marker: a non-null cursor, or a
 * page that carries no cursor field at all, is not evidence the source is
 * fully enumerated.
 */
function cursorHasMore(pages: readonly unknown[]): boolean {
  return !terminalCursorPageSchema.safeParse(pages.at(-1)).success;
}

/**
 * Whether a findings window stopped before the scope's end. The list is
 * offset-paginated and reports the scope's `totalCount`, so the rows loaded
 * across the retained pages are compared against it; a page that omits the
 * count, or a window whose rows fall short of it, is not a complete
 * enumeration.
 */
function findingsHasMore(pages: readonly FindingsPage[]): boolean {
  const last = pages.at(-1);
  if (last?.totalCount == null) {
    return true;
  }
  let loaded = 0;
  for (const page of pages) {
    if (page.findingsCount !== null) {
      loaded += page.findingsCount;
    }
  }
  return loaded < last.totalCount;
}

/** Decode one stored-session page, dropping malformed rows alone. */
function storedSessionPage(
  page: unknown,
  queryOrganizationId: string | null
): StoredSessionPage | null {
  const parsed = storedSessionsPageSchema.safeParse(page);
  if (!parsed.success) {
    return null;
  }
  return {
    entries: decodedRows(parsed.data.cliSessions, storedSessionRowSchema).map(row => ({
      sessionId: row.session_id,
      document: storedSessionSearchDocument(row, queryOrganizationId),
      session:
        namedSessions([
          {
            id: row.session_id,
            title: row.title,
            updatedAt: row.updated_at,
            // A row without its own attribution belongs to the scope its list
            // query ran under, so a row from a revoked organization's query
            // cannot pass as a personal session.
            organizationId: row.organization_id ?? queryOrganizationId,
          },
        ])[0] ?? null,
    })),
  };
}

/** Decode one GitHub inbox page, dropping malformed rows alone. */
function githubInboxPage(page: unknown): InboxPage | null {
  const parsed = inboxPageSchema.safeParse(page);
  if (!parsed.success) {
    return null;
  }
  return {
    documents: decodedRows(parsed.data.items, inboxItemRowSchema).map(row =>
      inboxPrSearchDocument(row, systemSearchSourceKey('pullRequests', 'github'))
    ),
  };
}

/** Decode one provider inbox page, dropping malformed rows alone. */
function providerInboxPage(page: unknown, organizationId: string | undefined): InboxPage | null {
  const parsed = inboxPageSchema.safeParse(page);
  if (!parsed.success) {
    return null;
  }
  return {
    documents: decodedRows(parsed.data.items, providerInboxItemRowSchema).map(row =>
      providerPrSearchDocument(
        row.ref,
        row.title ?? '',
        providerInboxSourceScope(row.ref.platform, organizationId)
      )
    ),
  };
}

/** Decode one findings page, dropping malformed rows alone. */
function findingsPage(page: unknown, scope: string): FindingsPage | null {
  const parsed = findingsPageSchema.safeParse(page);
  if (!parsed.success) {
    return null;
  }
  const counted = findingsCountPageSchema.safeParse(page);
  return {
    documents: decodedRows(parsed.data.findings, findingRowSchema).map(row =>
      findingSearchDocument(row, scope)
    ),
    findingsCount: counted.success ? counted.data.findings.length : null,
    totalCount: counted.success ? counted.data.totalCount : null,
  };
}

/** Whether the query's input carries any of the narrowing filter keys. */
function hasNarrowingFilter(input: QueryInput | null, keys: readonly string[]): boolean {
  // An input this module does not recognise is not evidence of a full read.
  if (input === null) {
    return true;
  }
  return keys.some(key => {
    const value = input[key];
    return value !== undefined && value !== null && value !== '';
  });
}

/** The `platform` a provider inbox query enumerates, or null when filtered. */
function providerInboxProvider(input: QueryInput | null): string | null {
  const parsed = providerInboxInputSchema.safeParse(input);
  return parsed.success ? parsed.data.platform : null;
}

/**
 * The organization a provider inbox query ran under, or undefined for the
 * personal scope. It belongs to the source scope: the same provider's inbox
 * for two organizations is two sources, so one must never authorise removing
 * the other's rows.
 */
function providerInboxOrganizationId(input: QueryInput | null): string | undefined {
  const parsed = providerInboxInputSchema.safeParse(input);
  return parsed.success ? parsed.data.organizationId : undefined;
}

/** Decode one page of rows, dropping a malformed row alone. */
function decodedRows<TRow>(rows: readonly unknown[], rowSchema: RowDecoder<TRow>): TRow[] {
  const decoded: TRow[] = [];
  for (const row of rows) {
    const result = rowSchema.safeParse(row);
    if (result.success) {
      decoded.push(result.data);
    }
  }
  return decoded;
}

/** The `organizationId` of an organization-scoped query key, or null. */
function organizationScope(queryKey: readonly unknown[]): string | null {
  const meta = queryKeyMetaSchema.safeParse(queryKey[1]);
  if (!meta.success) {
    return null;
  }
  const input = organizationScopeInputSchema.safeParse(meta.data.input);
  return input.success ? input.data.organizationId : null;
}

/**
 * The findings source scope a permission-denied query speaks for, or null when
 * the key does not name an organization-scoped findings list it can read. A
 * denial on either findings procedure denies the whole scope regardless of
 * filters, limit or pagination state.
 */
export function deniedFindingsSource(queryKey: readonly unknown[]): string | null {
  const path = queryKeyPath(queryKey);
  if (path === 'securityAgent.listFindings') {
    return systemSearchSourceKey('findings', PERSONAL_SECURITY_SCOPE);
  }
  if (path === 'organizations.securityAgent.listFindings') {
    const organizationId = organizationScope(queryKey);
    return organizationId === null ? null : systemSearchSourceKey('findings', organizationId);
  }
  return null;
}

/**
 * Tracks findings scopes whose cached queries were denied by the server, so a
 * sync that runs after React Query dropped an inactive denied entry still
 * evicts that scope. Entries are fenced by auth epoch and cleared only by a
 * later success for the source, an auth epoch change, or detach.
 */
export class DeniedFindingsSources {
  private readonly entries = new Map<string, number>();

  record(event: QueryCacheNotifyEvent): void {
    if (event.type !== 'updated') {
      return;
    }
    const source = deniedFindingsSource(event.query.queryKey as readonly unknown[]);
    if (source === null) {
      return;
    }
    this.prune(currentAuthEpoch());
    const { action } = event;
    if (action.type === 'error') {
      if (isPermissionDeniedError(action.error)) {
        this.markDenied(source);
      }
      return;
    }
    if (action.type === 'success') {
      this.entries.delete(source);
      return;
    }
    if (action.type === 'setState') {
      if (action.state.status === 'error' && isPermissionDeniedError(action.state.error)) {
        this.markDenied(source);
      } else if (action.state.status === 'success') {
        this.entries.delete(source);
      }
    }
  }

  prune(epoch: number): void {
    for (const [source, entryEpoch] of this.entries) {
      if (entryEpoch !== epoch) {
        this.entries.delete(source);
      }
    }
  }

  snapshot(epoch: number): Set<string> {
    this.prune(epoch);
    return new Set(this.entries.keys());
  }

  clear(): void {
    this.entries.clear();
  }

  private markDenied(source: string): void {
    this.entries.set(source, currentAuthEpoch());
  }
}

/**
 * The organization ids one settled `organizations.list` payload names: the
 * account's own memberships plus the organizations it reaches through a parent
 * organization. Null for a payload this module does not recognise, which
 * observes nothing and so authorises no removal.
 */
function organizationIdsOfList(data: unknown): string[] | null {
  const parsed = organizationsListDataSchema.safeParse(data);
  if (!parsed.success) {
    return null;
  }
  const organizationIds: string[] = [];
  for (const entry of parsed.data) {
    organizationIds.push(entry.organizationId);
    for (const child of entry.inheritedChildren ?? []) {
      organizationIds.push(child.organizationId);
    }
  }
  return organizationIds;
}

/** The query key's input payload as a plain object, or null when it has none. */
function queryInput(queryKey: readonly unknown[]): QueryInput | null {
  const meta = queryKeyMetaSchema.safeParse(queryKey[1]);
  const parsed = queryInputSchema.safeParse(meta.success ? meta.data.input : undefined);
  return parsed.success ? parsed.data : null;
}

/**
 * The query families the search index reads. Every other cached query is
 * ignored before decoding or memoizing, so unrelated cache traffic costs the
 * collector nothing.
 */
const SYSTEM_SEARCH_QUERY_FAMILIES: ReadonlySet<string> = new Set([
  'cliSessionsV2.list',
  'activeSessions.list',
  'githubPrReview.listInbox',
  'providerReview.listInbox',
  'securityAgent.listFindings',
  'organizations.securityAgent.listFindings',
  'organizations.list',
]);

/** Whether a query key names one of the families the search index reads. */
export function isSystemSearchQueryKey(queryKey: readonly unknown[]): boolean {
  const path = queryKeyPath(queryKey);
  return path !== null && SYSTEM_SEARCH_QUERY_FAMILIES.has(path);
}

function queryKeyPath(queryKey: readonly unknown[]): string | null {
  const segments = queryKey[0];
  if (!Array.isArray(segments) || segments.length === 0) {
    return null;
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- query keys come from the untyped react-query cache, so the family segments are decoded at this boundary
  if (!segments.every(segment => typeof segment === 'string')) {
    return null;
  }
  return segments.join('.');
}

/** How long a parsed PR recents snapshot stays usable for a client. */
export const RECENT_PRS_CACHE_TTL_MS = 5 * 60 * 1000;

/** How many recents documents one cached snapshot may hold. */
export const RECENT_PRS_CACHE_MAX_DOCUMENTS = 50;

type RecentPrsSnapshot = {
  documents: SystemSearchDocument[];
  observedSources: string[];
  storedAt: number;
  generation: number;
  epoch: number;
};

/**
 * Per-client snapshot of the parsed PR recents. WeakMap so the snapshot goes
 * with the QueryClient it describes, and generation/epoch stamped so every
 * invalidation applies to every client at once.
 */
const recentPrsByClient = new WeakMap<QueryClient, RecentPrsSnapshot>();
let recentPrsGeneration = 0;
let recentPrsSubscriptionInstalled = false;

function ensureRecentPrsSubscription(): void {
  if (recentPrsSubscriptionInstalled) {
    return;
  }
  recentPrsSubscriptionInstalled = true;
  subscribeRecentPrsChanges(() => {
    recentPrsGeneration += 1;
  });
}

/**
 * Drop every cached PR recents snapshot. Called at an account boundary so the
 * next collection re-reads the stored recents instead of reusing the previous
 * account's list.
 */
export function clearRecentPrsCollectionCache(): void {
  recentPrsGeneration += 1;
}

async function recentPrDocuments(queryClient: QueryClient): Promise<{
  documents: SystemSearchDocument[];
  observedSources: string[];
}> {
  ensureRecentPrsSubscription();
  const snapshot = recentPrsByClient.get(queryClient);
  if (snapshot !== undefined) {
    const age = Date.now() - snapshot.storedAt;
    if (
      snapshot.generation === recentPrsGeneration &&
      snapshot.epoch === currentAuthEpoch() &&
      age >= 0 &&
      age < RECENT_PRS_CACHE_TTL_MS
    ) {
      return { documents: snapshot.documents, observedSources: snapshot.observedSources };
    }
    recentPrsByClient.delete(queryClient);
  }
  // SecureStore can fail (locked device, corrupt entry); `undefined` is that
  // failed read, and the index then simply carries no recents and observes no
  // recents scope, so nothing is removed on the strength of a read that did not
  // happen. A read list is read whole, so every provider's recents scope is
  // enumerated this run: an entry that is no longer in the list is genuinely
  // gone, not a source the cache has not hydrated. No inbox query can stand in
  // for this — Bitbucket's inbox is organization-only and GitLab's personal one
  // is absent in an organization context — so a recents entry would otherwise
  // never leave the index.
  const generation = recentPrsGeneration;
  const epoch = currentAuthEpoch();
  const recents = await getRecentPrsForIndex();
  if (recents === undefined) {
    // A failed read proves nothing; never cache it and drop any prior snapshot.
    recentPrsByClient.delete(queryClient);
    return { documents: [], observedSources: [] };
  }
  const result = {
    documents: recents
      .slice(0, RECENT_PRS_CACHE_MAX_DOCUMENTS)
      .map(entry => recentPrSearchDocument(entry)),
    observedSources: recentPrSourceScopes(),
  };
  // A write or auth-epoch bump that landed while the read was in flight makes
  // this result stale, so it must not populate the cache.
  if (recentPrsGeneration === generation && isCurrentAuthEpoch(epoch)) {
    recentPrsByClient.set(queryClient, {
      ...result,
      storedAt: Date.now(),
      generation,
      epoch,
    });
  }
  return result;
}

/**
 * The catalog entries for one page of session rows.
 *
 * Only the rows a person could recognise are offered, so a title-less session
 * and the backend's `New session - <ISO>` placeholder stay out of the picker.
 * `sessionDisplayTitle` owns that rule, which is what keeps the picker and the
 * search index offering the same names.
 */
function namedSessions(
  rows: readonly {
    id: string;
    title: string | null | undefined;
    updatedAt?: number | null;
    organizationId?: string | null;
  }[]
): SessionCatalogCandidate[] {
  return rows.flatMap(row => {
    const title = sessionDisplayTitle(row.title);
    return title === undefined
      ? []
      : [
          {
            id: row.id,
            title,
            updatedAt: row.updatedAt ?? null,
            organizationId: row.organizationId ?? null,
          },
        ];
  });
}

function presentOrEmpty(document: SystemSearchDocument | null): SystemSearchDocument[] {
  return document === null ? [] : [document];
}
