import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';

import {
  knownPlatformBucket,
  normalisePlatformSelection,
  PLATFORM_FILTERS,
  type ProjectFilterOption,
  projectOptionKey,
} from '@/components/agents/session-list-helpers';
import { i18n } from '@/i18n';
import { foldForSearch } from '@/i18n/fold-for-search';
import { sessionBranchLabel } from '@/lib/session-branch-label';
import { sessionDisplayTitle } from '@/lib/session-display-title';

/** The part of an active session the live filters read. */
export type LiveFilterSession = {
  id?: string;
  title?: string;
  gitUrl?: string | null;
  gitBranch?: string;
  createdOnPlatform?: string;
  associatedPr?: { number?: number; title?: string | null } | null;
};

export type LiveSessionQuery = {
  platformFilter: readonly string[];
  projectFilter: readonly string[];
  /** Free text, matched against the session title and metadata. */
  searchQuery: string;
};

export type LiveFilterOptions = {
  projectOptions: ProjectFilterOption[];
  platformOptions: string[];
};

/**
 * Filter bucket for one live row's origin. Returns null when the origin is
 * missing or still 'unknown' (a CLI row before its first enrichment), so such
 * a row offers no option and is never claimed by a platform filter. The
 * variant→bucket mapping lives in `knownPlatformBucket` so there is one place
 * to keep in sync.
 */
export function liveSessionPlatformBucket(createdOnPlatform: string | undefined): string | null {
  if (!createdOnPlatform || createdOnPlatform === 'unknown') {
    return null;
  }
  return knownPlatformBucket(createdOnPlatform) ?? 'other';
}

/**
 * Build the filter options from the live rows themselves, so the picker never
 * offers a repository or an origin that has nothing running. Options are
 * derived from the unfiltered set, so applying a filter does not shrink them.
 * Repositories that render to the same label are one option (first git URL
 * wins), so the sheet never shows the same project twice.
 */
export function buildLiveFilterOptions(sessions: readonly LiveFilterSession[]): LiveFilterOptions {
  const projects = new Map<string, ProjectFilterOption>();
  const platforms = new Set<string>();
  for (const session of sessions) {
    if (session.gitUrl) {
      const key = projectOptionKey(session.gitUrl);
      if (!projects.has(key)) {
        projects.set(key, {
          gitUrl: session.gitUrl,
          displayName: formatGitUrlProject(session.gitUrl),
        });
      }
    }
    const bucket = liveSessionPlatformBucket(session.createdOnPlatform);
    if (bucket) {
      platforms.add(bucket);
    }
  }
  return {
    projectOptions: [...projects.values()]
      // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; the spread already copies so nothing shared is mutated
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    // Keep the canonical platform order the filter modal uses.
    platformOptions: PLATFORM_FILTERS.filter(bucket => platforms.has(bucket)),
  };
}

// The live list can hold up to 500 cloud-agent candidates plus live CLI rows,
// so the cap leaves room for that full set: a smaller cache thrashes, because
// on a list longer than the cache each keystroke inserts row 0 and evicts row
// 1, then inserts row 1 and evicts row 2, and so on, turning every lookup into
// a miss and re-folding every haystack.
const LIVE_SESSION_FILTER_CACHE_MAX_SIZE = 1000;
const LIVE_SESSION_FILTER_CACHE_TTL_MS = 5 * 60_000;
// Sweeping the whole cache is cheap at its bound, but there is no reason to do
// it on every keystroke; the interval also bounds how long an expired entry
// for a row that left the live list can occupy a slot.
const LIVE_SESSION_FILTER_CACHE_SWEEP_INTERVAL_MS = 30_000;

type LiveSessionFieldSnapshot = {
  id: string | undefined;
  title: string | undefined;
  gitUrl: string | null | undefined;
  gitBranch: string | undefined;
  prTitle: string | null | undefined;
  prNumber: number | undefined;
};

type LiveSessionDerivedValues = {
  haystack?: string[];
  projectKey?: string;
  projectLanguage?: string;
};

type LiveSessionCacheEntry = LiveSessionDerivedValues & {
  snapshot: LiveSessionFieldSnapshot;
  expiresAt: number;
};

const liveSessionFilterCache = new Map<string, LiveSessionCacheEntry>();
let nextLiveSessionFilterCacheSweepAt = 0;

/** Drop every cached session search haystack and repository key. */
export function clearLiveSessionFilterCache(): void {
  liveSessionFilterCache.clear();
  nextLiveSessionFilterCacheSweepAt = 0;
}

function sweepExpiredCacheEntries(now: number): void {
  for (const [key, entry] of liveSessionFilterCache) {
    if (entry.expiresAt <= now) {
      liveSessionFilterCache.delete(key);
    }
  }
  nextLiveSessionFilterCacheSweepAt = now + LIVE_SESSION_FILTER_CACHE_SWEEP_INTERVAL_MS;
}

function snapshotSessionFields(session: LiveFilterSession): LiveSessionFieldSnapshot {
  return {
    id: session.id,
    title: session.title,
    gitUrl: session.gitUrl,
    gitBranch: session.gitBranch,
    prTitle: session.associatedPr?.title,
    prNumber: session.associatedPr?.number,
  };
}

function snapshotsMatch(a: LiveSessionFieldSnapshot, b: LiveSessionFieldSnapshot): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.gitUrl === b.gitUrl &&
    a.gitBranch === b.gitBranch &&
    a.prTitle === b.prTitle &&
    a.prNumber === b.prNumber
  );
}

function cacheEntryFor(session: LiveFilterSession, id: string, now: number): LiveSessionCacheEntry {
  const key = `id:${id}`;
  const snapshot = snapshotSessionFields(session);
  const existing = liveSessionFilterCache.get(key);
  if (existing && existing.expiresAt > now && snapshotsMatch(existing.snapshot, snapshot)) {
    // Reinsert so the map's iteration order stays least-recently-used first.
    liveSessionFilterCache.delete(key);
    liveSessionFilterCache.set(key, existing);
    return existing;
  }
  const entry: LiveSessionCacheEntry = {
    snapshot,
    expiresAt: now + LIVE_SESSION_FILTER_CACHE_TTL_MS,
  };
  liveSessionFilterCache.delete(key);
  liveSessionFilterCache.set(key, entry);
  while (liveSessionFilterCache.size > LIVE_SESSION_FILTER_CACHE_MAX_SIZE) {
    const oldest = liveSessionFilterCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    liveSessionFilterCache.delete(oldest);
  }
  return entry;
}

/**
 * Index the values the row actually paints. The title goes through
 * `sessionDisplayTitle`, so the server's creation-default placeholder
 * (`New session - <ISO timestamp>`) is not searchable: the row shows the
 * generic untitled label for it, never that timestamp.
 *
 * The branch appears twice on purpose: the haystack holds both the stored
 * (percent-encoded) branch and the decoded branch the row paints, so a person
 * finds the row by typing either form. Each field stays its own folded string
 * so a query cannot match across two adjacent fields.
 */
function searchHaystackFor(
  session: LiveFilterSession,
  entry: LiveSessionDerivedValues
): readonly string[] {
  // Every compared value folds case and diacritics, the same as the query, so
  // an unaccented query finds `Revisão do fluxo` and an accented query still
  // matches an accented branch or URL: folding is a superset of the plain
  // lowercase comparison, so no match it found is lost.
  entry.haystack ??= [
    sessionDisplayTitle(session.title),
    session.id,
    session.gitUrl,
    session.gitUrl ? formatGitUrlProject(session.gitUrl) : undefined,
    session.gitBranch,
    sessionBranchLabel(session.gitBranch),
    session.associatedPr?.title,
    session.associatedPr?.number?.toString(),
  ]
    .filter((value): value is string => value != null)
    .map(value => foldForSearch(value));
  return entry.haystack;
}

function projectKeyFor(
  session: LiveFilterSession,
  entry: LiveSessionDerivedValues
): string | undefined {
  if (session.gitUrl == null) {
    return undefined;
  }
  const language = i18n.language;
  if (entry.projectKey === undefined || entry.projectLanguage !== language) {
    entry.projectKey = projectOptionKey(session.gitUrl);
    entry.projectLanguage = language;
  }
  return entry.projectKey;
}

/**
 * Client-side live-list query: repository, origin, and free-text search, all
 * combined with AND. An empty selection or an empty query means "no filter".
 * The live list is fully loaded in memory, so it filters locally — no refetch,
 * and no debounce needed.
 */
export function filterLiveSessions<T extends LiveFilterSession>(
  sessions: T[],
  query: LiveSessionQuery
): T[] {
  const { platformFilter, projectFilter } = query;
  const now = Date.now();
  if (now >= nextLiveSessionFilterCacheSweepAt) {
    sweepExpiredCacheEntries(now);
  }
  // Fold the query exactly as `matchesSearch` folds every compared value, so a
  // match the plain lowercase comparison found is never lost.
  const needle = foldForSearch(query.searchQuery.trim());
  if (platformFilter.length === 0 && projectFilter.length === 0 && needle.length === 0) {
    return sessions;
  }
  // Collapse each persisted platform through its bucket (the same vocabulary
  // the sheet and the badge use), so a legacy stored variant still matches the
  // single row it renders.
  const platformBuckets = new Set(normalisePlatformSelection(platformFilter));
  // Match by visible-label identity, not by the raw stored URL, so one stored
  // URL still matches every row the merged option covers (https vs ssh, a
  // `.git` suffix, host case).
  const projectKeys = new Set(projectFilter.map(gitUrl => projectOptionKey(gitUrl)));
  const needsProject = projectFilter.length > 0;
  const needsSearch = needle.length > 0;
  // A list that cannot fit the cache would rotate every entry out on each
  // pass; derive haystacks for this pass only instead of churning the map.
  const cacheable = sessions.length <= LIVE_SESSION_FILTER_CACHE_MAX_SIZE;
  return sessions.filter(session => {
    if (platformBuckets.size > 0) {
      const bucket = liveSessionPlatformBucket(session.createdOnPlatform);
      if (bucket === null || !platformBuckets.has(bucket)) {
        return false;
      }
    }
    if (!needsProject && !needsSearch) {
      return true;
    }
    if (needsProject && session.gitUrl == null) {
      return false;
    }
    // Without an id there is no stable key, so never retain the session
    // object itself; derive its values for this pass only.
    const id = session.id;
    const entry: LiveSessionDerivedValues =
      cacheable && id !== undefined ? cacheEntryFor(session, id, now) : {};
    if (needsProject) {
      const key = projectKeyFor(session, entry);
      if (key === undefined || !projectKeys.has(key)) {
        return false;
      }
    }
    if (needsSearch) {
      const haystack = searchHaystackFor(session, entry);
      if (!haystack.some(value => value.includes(needle))) {
        return false;
      }
    }
    return true;
  });
}
