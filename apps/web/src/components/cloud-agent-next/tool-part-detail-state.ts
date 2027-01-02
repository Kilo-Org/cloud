import type { QueryClient, QueryFilters } from '@tanstack/react-query';
import {
  TOOL_DETAIL_QUERY_ROOT,
  deriveToolDetailView as deriveSharedToolDetailView,
  isTerminalToolDetailError,
  isToolDetailQueryForSession,
  shouldRetryToolDetail,
  toolDetailQueryKey,
  type ToolDetailMessages,
  type ToolDetailScope,
  type ToolDetailState,
  type ToolDetailView,
} from '@kilocode/cloud-agent-sdk/tool-part-detail';
import type { ToolPart } from './types';

export {
  isTerminalToolDetailError,
  shouldRetryToolDetail,
  toolDetailQueryKey,
  type ToolDetailScope,
  type ToolDetailState,
  type ToolDetailView,
};

const MESSAGES: ToolDetailMessages = {
  unavailable: 'The full output is no longer available. Showing a preview.',
  tooLarge: 'The full output is too large to show here. Showing a preview.',
  failed: 'Couldn’t load the full output. Showing a preview.',
};

/** Every cached tool detail for a native session, across all user and account scopes. */
export function toolDetailSessionQueryFilter(kiloSessionId: string): QueryFilters {
  return {
    queryKey: [TOOL_DETAIL_QUERY_ROOT],
    predicate: query => isToolDetailQueryForSession(query.queryKey, kiloSessionId),
  };
}

/** Drops a deleted session's cached tool details across all scopes. */
export function removeToolDetailSessionQueries(
  queryClient: QueryClient,
  kiloSessionId: string
): void {
  queryClient.removeQueries(toolDetailSessionQueryFilter(kiloSessionId));
}

/**
 * Retires fetched details of a native session, as for a denied or missing
 * session. `inactive` keeps entries that mounted cards are reading, so a denial
 * observed by one card does not restart the others.
 */
export function removeToolDetailQueries(
  queryClient: QueryClient,
  kiloSessionId: string,
  type: 'all' | 'inactive' = 'all'
): void {
  queryClient.removeQueries({
    queryKey: [TOOL_DETAIL_QUERY_ROOT],
    type,
    predicate: query => isToolDetailQueryForSession(query.queryKey, kiloSessionId),
  });
}

export function deriveToolDetailView(input: {
  preview: ToolPart;
  revision: number;
  requested: boolean;
  scoped: boolean;
  query: { status: 'pending' | 'error' | 'success'; data: unknown; error: unknown };
}): ToolDetailView {
  return deriveSharedToolDetailView(input, MESSAGES);
}
