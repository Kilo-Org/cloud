import { type QueryClient } from '@tanstack/react-query';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import {
  deriveToolDetailView as deriveSharedToolDetailView,
  type ToolDetailMessages,
  toolDetailSessionQueryFilter,
} from '@kilocode/cloud-agent-sdk/tool-part-detail-state';

import { i18n } from '@/i18n';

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
  queryClient.removeQueries({ ...toolDetailSessionQueryFilter(kiloSessionId), type });
}

export function deriveToolDetailView(input: {
  preview: ToolPart;
  revision: number;
  requested: boolean;
  scoped: boolean;
  query: { status: 'pending' | 'error' | 'success'; data: unknown; error: unknown };
}) {
  const messages: ToolDetailMessages = {
    unavailable: i18n.t('agentChat.partDetail.fullOutputUnavailable'),
    tooLarge: i18n.t('agentChat.partDetail.fullOutputTooLarge'),
    failed: i18n.t('agentChat.partDetail.fullOutputFailed'),
  };
  return deriveSharedToolDetailView(input, messages);
}
