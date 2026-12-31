import { type QueryClient } from '@tanstack/react-query';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import {
  deriveToolDetailView as deriveSharedToolDetailView,
  isTerminalToolDetailError,
  isToolDetailQueryForSession,
  shouldRetryToolDetail,
  TOOL_DETAIL_QUERY_ROOT,
  toolDetailQueryKey,
  type ToolDetailScope,
  type ToolDetailState,
  type ToolDetailView,
} from '@kilocode/cloud-agent-sdk/tool-part-detail';

import { i18n } from '@/i18n';

export {
  isTerminalToolDetailError,
  shouldRetryToolDetail,
  toolDetailQueryKey,
  type ToolDetailScope,
  type ToolDetailState,
  type ToolDetailView,
};

/**
 * Retires fetched details of a native session, as for a denied or missing
 * session. `inactive` keeps entries that mounted sheets are reading, so a
 * denial observed by one sheet does not restart the others.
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
  return deriveSharedToolDetailView(input, {
    unavailable: i18n.t('agentChat.partDetail.fullOutputUnavailable'),
    tooLarge: i18n.t('agentChat.partDetail.fullOutputTooLarge'),
    failed: i18n.t('agentChat.partDetail.fullOutputFailed'),
  });
}
