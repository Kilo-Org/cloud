/* eslint-disable max-lines -- one module owns the document builders, the route allowlist, and the diff plan they feed */
/**
 * Index documents for the phone's own search (Spotlight on iOS, app search
 * on Android), built from rows the app has already fetched.
 *
 * Pure: no React, no react-query, no network. The collectors in
 * `system-search-collect.ts` turn cached query data into these documents,
 * `planSystemSearchUpdate` says what changed, and the platform bridge
 * consumes the result.
 *
 * The document `id` IS the in-app route the result opens — built by the
 * app's own route builders, never a hand-built string — so an id can never
 * describe a screen the app cannot show. `route` is that same id as the link
 * the OS hands back when the result is picked.
 */

import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import { z } from 'zod';

import { getAgentSessionPath } from '@/components/agents/session-detail-routes';
import {
  githubPrRef,
  isProviderPrPlatform,
  providerPrNumber,
  type ProviderPrRef,
  providerPrRefLabel,
  providerPrRepoPath,
  providerPrRoutePath,
} from '@/lib/pr-review/provider-pr-ref';
import { providerRefFromRecentPr, type RecentPrRef } from '@/lib/pr-review/recent-prs';
import { getSecurityAgentPath } from '@/lib/security-agent';
import { sessionBranchLabel } from '@/lib/session-branch-label';
import { sessionDisplayTitle } from '@/lib/session-display-title';

import {
  APP_SCHEME,
  canonicalSystemSearchId,
  deeplinkPathFromHref,
  FINDING_HREF_PREFIX,
  PULL_REQUEST_HREF_PREFIX,
  SESSION_HREF_PREFIX,
} from './system-search-families';

/** One indexed entity, in the shape the platform bridge takes. */
export type SystemSearchDocument = {
  id: string;
  title: string;
  description: string;
  keywords: string[];
  /**
   * The OS-facing link for this entry, built from `id` by
   * `systemSearchDeeplinkFromId`. The Android module stores it and hands it
   * back when the entry is picked; iOS ignores it and returns `id`.
   */
  route: string;
  /**
   * Stable JSON of the content fields, the route, and the source when the
   * entry has one. It changes when title, description, keywords, the route or
   * the source change, so a renamed row is re-indexed, an entry indexed before
   * the route or the source existed is re-indexed, and an unrelated re-render
   * is not.
   */
  fingerprint: string;
};

/** The route families an indexed id can name, one per source the app indexes. */
export type SystemSearchFamily = 'sessions' | 'pullRequests' | 'findings';

// A non-empty segment that is never `.` or `..`, so traversal and extra
// segments cannot pass the allowlist and reach `router.navigate` verbatim.
const ID_SEGMENT = String.raw`(?!\.\.?(?:[/?#]|$))[^/?#]+`;

const escapeRegExp = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

// The canonical prefix and shape tail of each route group, so the allowlist
// and every other prefix consumer share one source of truth.
/**
 * The three route groups an indexed id is allowed to name. A valid entry is
 * kept even when its source could not be enumerated this run (a cold start
 * hydrates only some queries); {@link planSystemSearchUpdate} decides removal
 * from the source scopes the run did observe.
 */
const HREF_FAMILIES: readonly { prefix: string; tail: string }[] = [
  { prefix: SESSION_HREF_PREFIX, tail: '' },
  { prefix: PULL_REQUEST_HREF_PREFIX, tail: `(?:/${ID_SEGMENT})*` },
  { prefix: FINDING_HREF_PREFIX, tail: `/findings/${ID_SEGMENT}` },
];

/** The route groups an indexed id is allowed to name. */
const HREF_PREFIXES = HREF_FAMILIES.map(entry => entry.prefix);

const ROUTE_ID_PATTERNS = HREF_FAMILIES.map(
  ({ prefix, tail }) =>
    new RegExp(String.raw`^${escapeRegExp(prefix)}${ID_SEGMENT}${tail}(?:\?[^#]*)?$`)
);

type DocumentContent = {
  id: string;
  title: string;
  description: string;
  keywords: string[];
  /**
   * The source scope this document was enumerated from, when the id alone
   * cannot name it. A provider pull-request route carries the provider but not
   * the organization its inbox ran under, so the source rides in the
   * fingerprint — the one ownership field the platform index stores beside the
   * id — and `planSystemSearchUpdate` reads it back to match the entry to the
   * scope that may remove it.
   */
  source?: string;
};

type DocumentSourceKeys = {
  id: string;
  fingerprint: string;
  /** The source embedded in the fingerprint, `null` when none, undefined until read. */
  embeddedSource?: string | null;
  /** The source keys resolved for the current id and fingerprint. */
  keys?: string[];
};

// Documents are reused across syncs by the collectors, so their derived source
// keys are cached by identity and invalidated when `id` or `fingerprint` changes.
const sourceKeysByDocument = new WeakMap<SystemSearchDocument, DocumentSourceKeys>();

function buildDocument(input: DocumentContent): SystemSearchDocument {
  const keywords = input.keywords.filter(keyword => keyword.length > 0);
  // Every builder hands `buildDocument` the output of the app's own route
  // builder, so `id` is always an id the allowlist knows and the link is
  // always built; the id stays the fallback for the day it is not.
  const route = systemSearchDeeplinkFromId(input.id) ?? input.id;
  const document: SystemSearchDocument = {
    id: input.id,
    title: input.title,
    description: input.description,
    keywords,
    route,
    fingerprint: JSON.stringify({
      title: input.title,
      description: input.description,
      keywords,
      route,
      ...(input.source === undefined ? {} : { source: input.source }),
    }),
  };
  // The builder already knows whether the fingerprint embeds a source, so
  // planning does not need to parse it back out.
  sourceKeysByDocument.set(document, {
    id: document.id,
    fingerprint: document.fingerprint,
    embeddedSource: input.source === undefined || input.source.length === 0 ? null : input.source,
  });
  return document;
}

// ── sessions ───────────────────────────────────────────────────────────────

/** A stored-history (`cliSessionsV2.list`) session row. */
export type SystemSearchStoredSessionRow = {
  session_id: string;
  title?: string | null;
  organization_id?: string | null;
  git_branch?: string | null;
};

/** A live (`activeSessions.list`) session row. */
export type SystemSearchActiveSessionRow = {
  id: string;
  title?: string | null;
  organizationId?: string | null;
  gitBranch?: string | null;
};

/**
 * The stored-history document for one session, or null when it has no title.
 *
 * A session still carrying the backend's `New session - ${ISO}` placeholder
 * counts as title-less too (see `sessionDisplayTitle`). The app paints
 * `agents.sessionRow.untitled` for a title-less session, so indexing it would
 * add one identical label per untitled row — and, without the placeholder
 * check, one identical machine string per fresh session.
 *
 * `fallbackOrganizationId` is the scope the list query ran under: a row that
 * omits its own attribution belongs to that scope rather than to the account.
 */
export function storedSessionSearchDocument(
  row: SystemSearchStoredSessionRow,
  fallbackOrganizationId?: string | null
): SystemSearchDocument | null {
  return sessionSearchDocument({
    sessionId: row.session_id,
    title: row.title,
    organizationId: row.organization_id ?? fallbackOrganizationId,
    gitBranch: row.git_branch,
  });
}

/** The live-session document for one session, or null when it has no title. */
export function activeSessionSearchDocument(
  row: SystemSearchActiveSessionRow
): SystemSearchDocument | null {
  // `undefined` means the row was inserted by the WS push path, which cannot
  // carry an organization. `filterActiveSessionsByOrganization` hides such a
  // row in every filtered context and only `null` means personal, so indexing
  // it would put an org session's live row under a personal route under a
  // different id than the later tRPC-attributed row. Skip it until the next
  // fetch attributes it.
  if (row.organizationId === undefined) {
    return null;
  }
  return sessionSearchDocument({
    sessionId: row.id,
    title: row.title,
    organizationId: row.organizationId,
    gitBranch: row.gitBranch,
  });
}

function sessionSearchDocument(input: {
  sessionId: string;
  title: string | null | undefined;
  organizationId?: string | null;
  gitBranch?: string | null;
}): SystemSearchDocument | null {
  // A backend default title (`New session - <ISO>`) is machine output, so the
  // entry is treated like a title-less row and stays out of the index. The
  // helper trims a padded title, so it indexes and fingerprints identically to
  // the unpadded value.
  const title = sessionDisplayTitle(input.title);
  if (title === undefined) {
    return null;
  }
  return buildDocument({
    // The route builder carries the organization context, so an org-scoped
    // session keeps its `organizationId` in the id.
    id: getAgentSessionPath(input.sessionId, input.organizationId ?? undefined) as string,
    title,
    description: sessionBranchLabel(input.gitBranch) ?? '',
    keywords: [],
  });
}

// ── pull requests ──────────────────────────────────────────────────────────

/** A `githubPrReview.listInbox` item. */
export type SystemSearchInboxPrRow = {
  owner: string;
  repo: string;
  number: number;
  title?: string | null;
};

/** A `getRecentPrs()` entry. */
export type SystemSearchRecentPrRow = RecentPrRef & { title: string };

/** The document for one inbox row, enumerated from `source` when given. */
export function inboxPrSearchDocument(
  row: SystemSearchInboxPrRow,
  source?: string
): SystemSearchDocument {
  return providerPrSearchDocument(
    githubPrRef(row.owner, row.repo, row.number),
    row.title ?? '',
    source
  );
}

/**
 * The document for one recents entry. Recents keep their provider (s7), so a
 * GitLab or Bitbucket entry routes through its own provider route.
 *
 * Recents carry no organization: the entry is account-level, so its source is
 * the recents list itself, one scope per provider. No inbox query can speak for
 * every recents entry — Bitbucket's inbox is organization-only and GitLab's
 * personal one is absent in an organization context — so the collector observes
 * the recents scopes from its own read of the list. An entry the user removed,
 * or one evicted by newer opens, then leaves the index; a provider inbox
 * enumeration never authorises that removal.
 */
export function recentPrSearchDocument(row: SystemSearchRecentPrRow): SystemSearchDocument {
  const platform = row.platform ?? 'github';
  return providerPrSearchDocument(
    providerRefFromRecentPr(row),
    row.title,
    recentsSourceScope(platform)
  );
}

/** The account-level recents list's scope name, distinct from any inbox scope. */
const RECENTS_SOURCE_SCOPE = 'recents';

/**
 * The source scope the stored recents list enumerates for one provider. The
 * `recents` segment keeps it distinct from every inbox scope, so a provider
 * inbox enumeration never authorises removing an entry the recents still carry.
 */
export function recentsSourceScope(platform: string): string {
  return systemSearchSourceKey('pullRequests', `${platform}:${RECENTS_SOURCE_SCOPE}`);
}

/**
 * Every source scope a fully-read recents list enumerates. The list is
 * account-level and read whole, so a provider with no entry in it is genuinely
 * absent rather than a query the cache has not hydrated yet, and each provider's
 * scope is observed from that one read.
 */
export function recentPrSourceScopes(): string[] {
  return CODE_REVIEW_PLATFORMS.map(platform => recentsSourceScope(platform));
}

/**
 * The shared PR document for one provider ref. The GitHub inbox, the stored
 * recents and the GitLab/Bitbucket provider inbox all funnel through this one
 * builder, so a PR/MR the user already has is indexed under one document
 * shape whichever cache carried it in — and the dedupe by id in the collector
 * sees one entry, not two. `source` is the scope that enumerated the row, kept
 * in the fingerprint so removal stays scoped to that scope.
 */
export function providerPrSearchDocument(
  ref: ProviderPrRef,
  title: string,
  source?: string
): SystemSearchDocument {
  return buildDocument({
    id: providerPrRoutePath(ref) as string,
    title,
    description: providerPrRefLabel(ref),
    keywords: [providerPrRepoPath(ref), String(providerPrNumber(ref))],
    ...(source === undefined ? {} : { source }),
  });
}

/**
 * The source scope one provider inbox enumerated: the provider plus the
 * organization the query ran under (the personal scope when it named none), so
 * an authoritative GitLab or Bitbucket cache for one organization never speaks
 * for another organization's rows.
 */
export function providerInboxSourceScope(
  provider: string,
  organizationId: string | null | undefined
): string {
  return systemSearchSourceKey(
    'pullRequests',
    organizationId ? `${provider}:${organizationId}` : `${provider}:${PERSONAL_SOURCE_SCOPE}`
  );
}

// ── security findings ──────────────────────────────────────────────────────

/** A `securityAgent.listFindings` / `organizations.securityAgent.listFindings` row. */
export type SystemSearchFindingRow = {
  id: string;
  title?: string | null;
  severity?: string | null;
  repo_full_name?: string | null;
};

/** The document for one finding, scoped to the personal or organization surface. */
export function findingSearchDocument(
  row: SystemSearchFindingRow,
  scope: string
): SystemSearchDocument {
  const repo = row.repo_full_name ?? '';
  const severity = row.severity ?? '';
  return buildDocument({
    id: getSecurityAgentPath(scope, `findings/${row.id}`) as string,
    title: row.title ?? '',
    description: [repo, severity].filter(part => part.length > 0).join(' · '),
    keywords: [repo, severity],
  });
}

// ── identifiers back to routes ─────────────────────────────────────────────

/**
 * The in-app route an indexed id names, or null when it is not an id this
 * section issued. The three known route shapes are the only allowlist, so an
 * unrecognised identifier — a stale index, a hand-made deeplink — can never
 * navigate.
 */
export function systemSearchHrefFromId(id: string): string | null {
  // An id indexed before a route moved resolves to where the screen lives now;
  // the OS hands the old id back until the next sync replaces the entry.
  const canonical = canonicalSystemSearchId(id);
  const known = ROUTE_ID_PATTERNS.some(pattern => pattern.test(canonical));
  return known ? canonical : null;
}

/** The personal scope name shared by the session and finding sources. */
export const PERSONAL_SOURCE_SCOPE = 'personal';

/**
 * The evidence key for one fully enumerated source: a family plus the scope
 * within it — the personal scope, one organization, or one pull-request
 * provider. Two queries that enumerate different scopes of a family (the
 * personal findings list and an organization's, or the GitHub inbox and the
 * GitLab one) must not authorise each other's removals, so the plan matches an
 * indexed id against the key of the scope it actually belongs to rather than
 * against a family-wide flag.
 */
export function systemSearchSourceKey(family: SystemSearchFamily, scope: string): string {
  return `${family}:${scope}`;
}

/**
 * The source keys whose full enumeration authorises removing one indexed id,
 * or an empty list when the id is not one this section issued. The scope is
 * read back out of the id the app's route builders produced: a session's
 * `organizationId` parameter, a pull request's provider segment, or a
 * finding's scope segment. The sync removes an indexed entry only when its own
 * source was enumerated this run, so an id whose query is not in the cache (a
 * cold start hydrates only some queries) is left in place.
 */
export function systemSearchSourceKeysOfId(id: string): string[] {
  const href = systemSearchHrefFromId(id);
  if (href === null) {
    return [];
  }
  const canonical = href;
  if (canonical.startsWith(SESSION_HREF_PREFIX)) {
    return [
      systemSearchSourceKey(
        'sessions',
        organizationIdOfSessionId(canonical) ?? PERSONAL_SOURCE_SCOPE
      ),
    ];
  }
  if (canonical.startsWith(PULL_REQUEST_HREF_PREFIX)) {
    return [systemSearchSourceKey('pullRequests', providerOfPullRequestId(canonical))];
  }
  if (canonical.startsWith(FINDING_HREF_PREFIX)) {
    const scope = findingScopeOfId(canonical);
    return scope === null ? [] : [systemSearchSourceKey('findings', scope)];
  }
  return [];
}

const ORGANIZATION_ID_IN_ID = /[?&]organizationId=([^&#]*)/;

/** The `organizationId` an indexed session id carries, or null for personal. */
function organizationIdOfSessionId(id: string): string | null {
  const encoded = ORGANIZATION_ID_IN_ID.exec(id)?.[1];
  if (encoded === undefined) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.length > 0 ? decoded : null;
  } catch {
    // A malformed percent-escape means the id cannot name a real scope.
    return null;
  }
}

/**
 * The provider an indexed pull-request id belongs to. A GitHub id is
 * `<owner>/<repo>/<number>` and carries no platform segment, so a first
 * segment that is not a canonical provider is GitHub; misreading a GitHub repo
 * literally named after a provider only ever keeps an entry longer.
 */
function providerOfPullRequestId(id: string): string {
  const first = id.slice(PULL_REQUEST_HREF_PREFIX.length).split(/[/?#]/, 1)[0] ?? '';
  return isProviderPrPlatform(first) ? first : 'github';
}

/** The `personal`/organization scope segment of an indexed finding id. */
function findingScopeOfId(id: string): string | null {
  const first = id.slice(FINDING_HREF_PREFIX.length).split('/', 1)[0] ?? '';
  return first.length > 0 ? first : null;
}

/**
 * The id as a link the OS can hand back to the app. The Expo Router group
 * (`(app)`) is app-internal and never appears in a deeplink, so it is
 * stripped; null for an unrecognised id.
 */
export function systemSearchDeeplinkFromId(id: string): string | null {
  const href = systemSearchHrefFromId(id);
  return href === null ? null : `${APP_SCHEME}${deeplinkPathFromHref(href)}`;
}

/**
 * The in-app route a result the OS handed back names: the bare id iOS returns
 * from `consumePendingRoute`, or the `kiloapp://` link the Android module
 * stores as the document's `route`. Null for anything else — a stale index or
 * a hand-made link — so an identifier can only ever navigate to one of the
 * three screens this section issued.
 *
 * The shared universal-link table cannot do this: it maps web paths, and two
 * of the three shapes here (`/agent-chat/...`, `/security-agent/...`) are not
 * rows in it. The inverse of `systemSearchDeeplinkFromId` is exact instead.
 */
export function systemSearchHrefFromRoute(route: string): string | null {
  const href = systemSearchHrefFromId(route);
  if (href !== null) {
    return href;
  }
  if (!route.startsWith(APP_SCHEME)) {
    return null;
  }
  const path = route.slice(APP_SCHEME.length);
  for (const prefix of HREF_PREFIXES) {
    const linkPrefix = deeplinkPathFromHref(prefix);
    if (path.startsWith(linkPrefix)) {
      // `systemSearchHrefFromId` rejects the prefix alone, so a link that
      // names no entry stays unroutable.
      return systemSearchHrefFromId(`${prefix}${path.slice(linkPrefix.length)}`);
    }
  }
  return null;
}

// ── the diff ───────────────────────────────────────────────────────────────

/** The work one index refresh must do. */
export type SystemSearchUpdatePlan = {
  add: SystemSearchDocument[];
  remove: string[];
};

/**
 * What the indexer must do to move from `indexed` to `documents`.
 *
 * Documents are deduped by id (first occurrence wins, matching the app's own
 * row order). A document is added when its id is unknown or its fingerprint
 * changed. An indexed id is removed only when the documents no longer carry it
 * AND its own source scope was fully enumerated this run: the react-query cache
 * is the only evidence the app has, and a cold start hydrates a subset of the
 * source queries, so an id whose query is simply absent must stay rather than
 * be dropped as if the user could no longer see it. This is still how an item
 * the user can no longer see leaves the index — its source was enumerated, so
 * its absence is evidence, not ignorance.
 *
 * A membership read is the second piece of evidence. When the account's own
 * organization list settled and no longer names an organization, that scope is
 * gone whatever its queries answered: the cache can still hold the last payload
 * the scope delivered, so its documents leave the desired set, and its indexed
 * entries are removed whether or not their source was enumerated this run. A
 * scope the list does not mention is never inferred from a read that did not
 * settle, so an absent, loading or failed list keeps every entry it cannot
 * speak for.
 */
export function planSystemSearchUpdate(input: {
  indexed: readonly SystemSearchDocument[];
  documents: readonly SystemSearchDocument[];
  /** The source scopes the current run could fully enumerate from the cache. */
  observedSources: ReadonlySet<string>;
  /**
   * The organizations a settled membership read still names, or `null` when no
   * such read settled this run.
   */
  accessibleOrganizations?: ReadonlySet<string> | null;
}): SystemSearchUpdatePlan {
  const indexedById = indexById(input.indexed);
  const accessibleOrganizations = input.accessibleOrganizations;
  const documentsById = indexById(
    accessibleOrganizations === null || accessibleOrganizations === undefined
      ? input.documents
      : input.documents.filter(
          document =>
            !sourceKeysOfIndexedDocument(document).some(source =>
              isClosedOrganizationScope(source, accessibleOrganizations)
            )
        )
  );
  const add: SystemSearchDocument[] = [];
  for (const [id, document] of documentsById) {
    const current = indexedById.get(id);
    if (!current || current.fingerprint !== document.fingerprint) {
      add.push(document);
    }
  }
  const remove = [...indexedById.values()]
    .filter(document => {
      if (documentsById.has(document.id)) {
        return false;
      }
      return sourceKeysOfIndexedDocument(document).some(
        source =>
          input.observedSources.has(source) ||
          isClosedOrganizationScope(source, input.accessibleOrganizations)
      );
    })
    .map(document => document.id);
  return { add, remove };
}

/**
 * Whether a removal plan removes an indexed document whose source belongs to
 * an organization the account's settled membership read no longer names.
 */
export function planRemovesClosedOrganizationDocument(input: {
  indexed: readonly SystemSearchDocument[];
  remove: readonly string[];
  accessibleOrganizations: ReadonlySet<string> | null | undefined;
}): boolean {
  const removed = new Set(input.remove);
  return input.indexed.some(
    document =>
      removed.has(document.id) &&
      sourceKeysOfIndexedDocument(document).some(source =>
        isClosedOrganizationScope(source, input.accessibleOrganizations)
      )
  );
}

/** The organization ids referenced by any of the given documents. */
export function organizationIdsOfDocuments(
  documents: readonly SystemSearchDocument[]
): Set<string> {
  const organizations = new Set<string>();
  for (const document of documents) {
    for (const source of sourceKeysOfIndexedDocument(document)) {
      const organizationId = organizationIdOfSourceScope(source);
      if (organizationId !== null) {
        organizations.add(organizationId);
      }
    }
  }
  return organizations;
}

/**
 * Whether any of the given documents belongs to an organization a settled
 * membership read no longer names.
 */
export function documentsContainClosedOrganization(input: {
  documents: readonly SystemSearchDocument[];
  accessibleOrganizations: ReadonlySet<string> | null | undefined;
}): boolean {
  if (input.accessibleOrganizations === null || input.accessibleOrganizations === undefined) {
    return false;
  }
  return input.documents.some(document =>
    sourceKeysOfIndexedDocument(document).some(source =>
      isClosedOrganizationScope(source, input.accessibleOrganizations)
    )
  );
}

/**
 * The source scopes that may remove one indexed document. A document whose
 * fingerprint names its own source (a provider pull request) is matched on
 * that source alone: the route cannot say which organization the inbox ran
 * under, so inferring the scope from the id would let one organization's cache
 * remove another organization's rows. Every other document — a session or a
 * finding, whose id already carries its scope — falls back to the id.
 */
function sourceKeysOfIndexedDocument(document: SystemSearchDocument): string[] {
  let cached = sourceKeysByDocument.get(document);
  if (
    cached === undefined ||
    cached.id !== document.id ||
    cached.fingerprint !== document.fingerprint
  ) {
    cached = { id: document.id, fingerprint: document.fingerprint };
    sourceKeysByDocument.set(document, cached);
  }
  if (cached.keys !== undefined) {
    return cached.keys;
  }
  if (cached.embeddedSource === undefined) {
    cached.embeddedSource = fingerprintSource(document.fingerprint);
  }
  cached.keys =
    cached.embeddedSource === null
      ? systemSearchSourceKeysOfId(document.id)
      : [cached.embeddedSource];
  return cached.keys;
}

/**
 * Whether one source scope names an organization that a settled membership
 * read no longer lists. `null`/`undefined` is "no read settled", and the
 * personal and account-level scopes belong to no organization, so neither is
 * ever evidence of a loss.
 */
function isClosedOrganizationScope(
  source: string,
  accessibleOrganizations: ReadonlySet<string> | null | undefined
): boolean {
  if (accessibleOrganizations === null || accessibleOrganizations === undefined) {
    return false;
  }
  const organizationId = organizationIdOfSourceScope(source);
  return organizationId !== null && !accessibleOrganizations.has(organizationId);
}

/**
 * The organization one source key belongs to, or null when it belongs to the
 * account at large. A session or finding key carries its scope directly
 * (`personal` or an organization id). A pull-request key carries a provider
 * first and then the organization or `personal`/`recents` its query ran under;
 * the GitHub inbox is account-wide and names the provider alone.
 */
function organizationIdOfSourceScope(source: string): string | null {
  const familySeparator = source.indexOf(':');
  if (familySeparator === -1) {
    return null;
  }
  const family = source.slice(0, familySeparator);
  let scope = source.slice(familySeparator + 1);
  if (family === 'pullRequests') {
    const providerSeparator = scope.indexOf(':');
    if (providerSeparator === -1) {
      return null;
    }
    scope = scope.slice(providerSeparator + 1);
  } else if (family !== 'sessions' && family !== 'findings') {
    return null;
  }
  if (scope.length === 0 || scope === PERSONAL_SOURCE_SCOPE || scope === RECENTS_SOURCE_SCOPE) {
    return null;
  }
  return scope;
}

/** The source scope a document's fingerprint carries, or null when it names none. */
function fingerprintSource(fingerprint: string): string | null {
  try {
    const parsed = fingerprintSourceSchema.safeParse(JSON.parse(fingerprint));
    return parsed.success ? parsed.data.source : null;
  } catch {
    // A fingerprint this module did not write names no source.
    return null;
  }
}

// A fingerprint without a non-empty `source` names none, so the id-derived
// scope still governs.
const fingerprintSourceSchema = z.object({ source: z.string().min(1) });

function indexById(documents: readonly SystemSearchDocument[]): Map<string, SystemSearchDocument> {
  const byId = new Map<string, SystemSearchDocument>();
  for (const document of documents) {
    if (!byId.has(document.id)) {
      byId.set(document.id, document);
    }
  }
  return byId;
}
