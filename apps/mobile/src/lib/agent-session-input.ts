import {
  type AgentSessionSortBy,
  DEFAULT_AGENT_SESSION_SORT,
  parseAgentSessionSortBy,
} from './agent-session-sort';

/**
 * Pure input-builder for the `cliSessionsV2.list` tRPC query. Lives in its
 * own module (no React, no react-query) so the test suite can exercise
 * sorting/filtering without pulling in the native bridge.
 *
 * Defaults `orderBy` to `updated_at` so callers that don't care about
 * sort (e.g. Home's session surface) keep the legacy behavior bit-for-bit.
 */
export type AgentSessionListInput = {
  limit: number;
  orderBy: AgentSessionSortBy;
  includeChildren: boolean;
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
  organizationId?: string | null;
};

/** Query fields that narrow a session list to a subset of its scope. */
export type AgentSessionListNarrowingKey = Exclude<
  keyof AgentSessionListInput,
  'limit' | 'orderBy' | 'includeChildren' | 'organizationId'
>;

// The Record forces a classification decision for every field added to
// AgentSessionListInput: a new field must either be listed here as a narrowing
// filter or added to the Exclude above as a non-narrowing field.
const AGENT_SESSION_LIST_NARROWING_KEY_MAP = {
  createdOnPlatform: true,
  gitUrl: true,
} satisfies Record<AgentSessionListNarrowingKey, true>;

export const AGENT_SESSION_LIST_NARROWING_KEYS = Object.keys(
  AGENT_SESSION_LIST_NARROWING_KEY_MAP
) as readonly AgentSessionListNarrowingKey[];

const SESSIONS_PAGE_SIZE = 30;

function resolveSortBy(sortBy: AgentSessionSortBy | undefined): AgentSessionSortBy {
  return parseAgentSessionSortBy(sortBy ?? DEFAULT_AGENT_SESSION_SORT);
}

export function buildAgentSessionListInput(options: {
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
  organizationId?: string | null;
  sortBy?: AgentSessionSortBy;
}): AgentSessionListInput {
  const sortBy = resolveSortBy(options.sortBy);
  return {
    limit: SESSIONS_PAGE_SIZE,
    orderBy: sortBy,
    includeChildren: false,
    createdOnPlatform: options.createdOnPlatform,
    gitUrl: options.gitUrl,
    organizationId: options.organizationId,
  };
}

/**
 * Pure input-builder for the `cliSessionsV2.search` tRPC query. Same
 * rationale as `buildAgentSessionListInput` — kept in this module so the
 * test suite can cover sort fallback + passthrough without the native
 * stack.
 */
type AgentSessionSearchInput = {
  search_string: string;
  limit: number;
  orderBy: AgentSessionSortBy;
  includeChildren: boolean;
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
  organizationId?: string | null;
};

export function buildAgentSessionSearchInput(options: {
  searchQuery: string;
  createdOnPlatform?: string | string[];
  gitUrl?: string | string[];
  organizationId?: string | null;
  sortBy?: AgentSessionSortBy;
}): AgentSessionSearchInput {
  const sortBy = resolveSortBy(options.sortBy);
  return {
    search_string: options.searchQuery,
    limit: SESSIONS_PAGE_SIZE,
    orderBy: sortBy,
    includeChildren: false,
    createdOnPlatform: options.createdOnPlatform,
    gitUrl: options.gitUrl,
    organizationId: options.organizationId,
  };
}

/**
 * Pure input-builder for the `activeSessions.list` tRPC query.
 *
 * An absent context collapses to `null` (personal): the tray must never show
 * organization sessions before the context has loaded, and every caller in the
 * same context must produce the *same* query key — the live-sync owner writes WS
 * payloads straight into that key, so a mismatch would silently split the cache.
 */
export function buildActiveSessionsInput(organizationId: string | null | undefined) {
  return { organizationId: organizationId ?? null };
}
