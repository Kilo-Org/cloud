import { KNOWN_PLATFORMS } from '@kilocode/app-shared/platforms';
import { normalizeGitUrl } from '@kilocode/worker-utils/normalize-git-url';
import { createdOnPlatformForFilter } from './hooks/sidebar-queries';

/** The part of a live session the sidebar filters read. */
export type LiveSidebarSession = {
  id: string;
  title: string;
  gitUrl?: string | null;
  gitBranch?: string;
  /**
   * Stored origin from `cli_sessions_v2`, absent until the session has been
   * ingested. The connection's own `platform` is deliberately not read here:
   * that field is the client the CLI runs in ("darwin", "vscode"), not the
   * origin the session was created on.
   */
  createdOnPlatform?: string | null;
  /**
   * Stored owner scope from `cli_sessions_v2`: an organization id, `null` for
   * personal. Absent until the session has been ingested.
   */
  organizationId?: string | null;
};

export type LiveSidebarQuery = {
  platformFilter: readonly string[];
  projectFilter: readonly string[];
  searchQuery: string;
  /**
   * The sidebar's organization scope: a uuid for that organization, `null`
   * for the personal view, `undefined` when the caller wants no scope filter.
   */
  organizationId?: string | null;
};

const KNOWN_PLATFORM_VALUES = new Set<string>(KNOWN_PLATFORMS);

/**
 * Stored platform values a filter selection covers. The family map lives in
 * `hooks/sidebar-queries.ts` because the stored list's server query reads it
 * too, and the two must collapse a family the same way.
 */
export function platformFilterValues(platformFilter: readonly string[]): string[] {
  return createdOnPlatformForFilter(platformFilter) ?? [];
}

/**
 * The filter bucket a stored origin falls in: the origin itself when the
 * platform is known, "other" when it is not — the same split the stored
 * session query makes, where "other" is every platform outside
 * `KNOWN_PLATFORMS`. A row with no reported origin is claimed by no bucket,
 * so a filtered sidebar never shows a session it cannot attribute.
 */
function livePlatformBucket(createdOnPlatform: string | null | undefined): string | null {
  if (!createdOnPlatform) return null;
  return KNOWN_PLATFORM_VALUES.has(createdOnPlatform) ? createdOnPlatform : 'other';
}

/**
 * Whether a live row belongs to the current platform selection. Mirrors the
 * stored list's query, including "other" matching any origin the platform
 * catalogue does not name.
 */
function matchesLivePlatformBucket(
  session: Pick<LiveSidebarSession, 'createdOnPlatform'>,
  selectedPlatforms: ReadonlySet<string>
): boolean {
  const bucket = livePlatformBucket(session.createdOnPlatform);
  if (bucket === null) return false;
  return selectedPlatforms.has(bucket);
}

function filterValues(filter: string | readonly string[] | undefined): string[] {
  if (filter === undefined) return [];
  return typeof filter === 'string' ? [filter] : [...filter];
}

export function matchesLivePlatformFilter(
  session: Pick<LiveSidebarSession, 'createdOnPlatform'>,
  platformFilter: string | readonly string[] | undefined
): boolean {
  const values = filterValues(platformFilter);
  if (values.length === 0) return true;
  return matchesLivePlatformBucket(session, new Set(platformFilterValues(values)));
}

/**
 * Whether a live row belongs to the current repository selection. Compares
 * normalized URLs on both sides, and treats an empty selection as no filter.
 */
export function matchesLiveRepositoryFilter(
  session: Pick<LiveSidebarSession, 'gitUrl'>,
  projectFilter: string | readonly string[] | undefined
): boolean {
  const values = filterValues(projectFilter);
  if (values.length === 0) return true;
  const selected = new Set(values.map(normalizeGitUrl));
  return session.gitUrl != null && selected.has(normalizeGitUrl(session.gitUrl));
}

/**
 * Whether a live row is inside the sidebar's organization scope.
 *
 * `undefined` is the unscoped sidebar, which lists every session the user can
 * reach — the same set the stored list's unscoped query returns (see
 * `addOrganizationCondition`). `null` is the personal view, which the server
 * maps to `organization_id IS NULL`, exactly as the stored list queries it.
 * Strict equality against either scope leaves a row the server has not
 * attributed yet (no `organizationId`) out of both filtered views.
 */
function matchesOrganizationScope(
  session: LiveSidebarSession,
  organizationId: string | null | undefined
): boolean {
  if (organizationId === undefined) return true;
  return session.organizationId === organizationId;
}

/**
 * The stored search also matches pull-request title, pull-request number, and
 * the worktree name. A connection payload carries none of those, so a live row
 * matches on what it does have: title, id, repository, and branch. A
 * repository or branch search therefore still finds its live row, while a
 * search for a pull request or worktree name cannot.
 */
function matchesLiveSearch(session: LiveSidebarSession, needle: string): boolean {
  return [session.title, session.id, session.gitUrl, session.gitBranch].some(value =>
    value?.toLowerCase().includes(needle)
  );
}

/**
 * Client-side filter for the live (Remote) rows: origin, repository, free
 * text, and organization, combined with AND. An empty selection or an empty
 * query means "no filter". The live rows are already in memory, so this filters
 * locally — the stored list is filtered by the same selections server-side.
 *
 * Repository comparison normalizes both sides: the option comes from a stored
 * row while the live row carries the URL the connection reported, and the two
 * routinely disagree on spelling.
 */
export function filterLiveSidebarSessions<T extends LiveSidebarSession>(
  sessions: readonly T[],
  query: LiveSidebarQuery
): T[] {
  // Mirrors the stored search: trim, lower-case, one leading `#` stripped. A
  // query that reduces to an empty needle matches nothing rather than
  // everything, which is what the stored search does with it.
  const trimmedQuery = query.searchQuery.trim().toLowerCase();
  const needle = trimmedQuery.startsWith('#') ? trimmedQuery.slice(1) : trimmedQuery;
  const isSearchActive = query.searchQuery.length > 0;
  return sessions.filter(session => {
    const platformMatches = matchesLivePlatformFilter(session, query.platformFilter);
    const projectMatches = matchesLiveRepositoryFilter(session, query.projectFilter);
    const searchMatches =
      !isSearchActive || (needle.length > 0 && matchesLiveSearch(session, needle));
    const organizationMatches = matchesOrganizationScope(session, query.organizationId);
    return platformMatches && projectMatches && searchMatches && organizationMatches;
  });
}
