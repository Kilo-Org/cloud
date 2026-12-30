import type { QueryClient } from '@tanstack/react-query';
import {
  deriveToolDetailView as deriveSharedToolDetailView,
  toolDetailSessionQueryFilter,
  type ToolDetailMessages,
} from '@kilocode/cloud-agent-sdk/tool-part-detail-state';
import type { ToolPart } from './types';

export {
  TOOL_DETAIL_ROOT,
  isTerminalToolDetailError,
  shouldRetryToolDetail,
  toolDetailQueryKey,
  toolDetailSessionQueryFilter,
  type ToolDetailScope,
  type ToolDetailState,
  type ToolDetailView,
} from '@kilocode/cloud-agent-sdk/tool-part-detail-state';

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
  queryClient.removeQueries({ ...toolDetailSessionQueryFilter(kiloSessionId), type });
}

const MESSAGES: ToolDetailMessages = {
  unavailable: 'The full output is no longer available. Showing a preview.',
  tooLarge: 'The full output is too large to show here. Showing a preview.',
  failed: 'Couldn’t load the full output. Showing a preview.',
};

export function deriveToolDetailView(input: {
  preview: ToolPart;
  revision: number;
  requested: boolean;
  scoped: boolean;
  query: { status: 'pending' | 'error' | 'success'; data: unknown; error: unknown };
}) {
  return deriveSharedToolDetailView(input, MESSAGES);
}
