import { type QueryClient } from '@tanstack/react-query';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { readToolPartDetail } from '@kilocode/cloud-agent-sdk/tool-part-detail';
import {
  isTerminalCloudAgentAccessError,
  readCloudAgentErrorFields,
} from '@kilocode/app-shared/cloud-agent-error';

import { i18n } from '@/i18n';

/** Denied or missing sessions and rows are terminal; retrying cannot reveal them. */
export const isTerminalToolDetailError = isTerminalCloudAgentAccessError;

/** One bounded retry for transient failures; known failures surface immediately. */
export function shouldRetryToolDetail(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1 || isTerminalToolDetailError(error)) {
    return false;
  }
  const status = readCloudAgentErrorFields(error).httpStatus;
  return status === undefined || status >= 500;
}

const TOOL_DETAIL_ROOT = 'cloud-agent-tool-detail';

/** The signed-in user, account, and workspace session a transcript is read in. */
export type ToolDetailScope = {
  userId: string;
  organizationId: string | null;
  cloudAgentSessionId: string;
};

/**
 * One entry per account, workspace session, native session, part, and preview
 * revision. A newer revision is a new entry, so stale details are never shown
 * as current.
 */
export function toolDetailQueryKey(scope: ToolDetailScope, part: ToolPart, revision: number) {
  return [
    TOOL_DETAIL_ROOT,
    scope.userId,
    scope.organizationId ?? 'personal',
    scope.cloudAgentSessionId,
    part.sessionID,
    part.messageID,
    part.id,
    revision,
  ] as const;
}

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
    queryKey: [TOOL_DETAIL_ROOT],
    type,
    predicate: query => query.queryKey[4] === kiloSessionId,
  });
}

export type ToolDetailState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'complete' }
  | { status: 'unavailable'; message: string }
  | { status: 'error'; message: string };

type ToolDetailView = { part: ToolPart; state: ToolDetailState };

/**
 * The part a sheet renders and the state of its complete details. The preview
 * stays visible until a matching complete part for the same or a newer
 * revision arrives. Absence is reported as unavailable, never as empty output.
 */
export function deriveToolDetailView(input: {
  preview: ToolPart;
  revision: number;
  requested: boolean;
  scoped: boolean;
  query: { status: 'pending' | 'error' | 'success'; data: unknown; error: unknown };
}): ToolDetailView {
  const { preview } = input;
  const unavailable = {
    status: 'unavailable' as const,
    message: i18n.t('agentChat.partDetail.fullOutputUnavailable'),
  };
  if (!input.requested) {
    return { part: preview, state: { status: 'idle' } };
  }
  if (!input.scoped) {
    return { part: preview, state: unavailable };
  }
  if (input.query.status === 'pending') {
    return { part: preview, state: { status: 'loading' } };
  }
  if (input.query.status === 'error') {
    return {
      part: preview,
      state: isTerminalToolDetailError(input.query.error)
        ? unavailable
        : { status: 'error', message: i18n.t('agentChat.partDetail.fullOutputFailed') },
    };
  }
  const detail = (() => {
    try {
      return readToolPartDetail(input.query.data, preview);
    } catch {
      return null;
    }
  })();
  if (detail === null) {
    return {
      part: preview,
      state: { status: 'error', message: i18n.t('agentChat.partDetail.fullOutputFailed') },
    };
  }
  if (detail.kind === 'too_large') {
    return {
      part: preview,
      state: {
        status: 'unavailable',
        message: i18n.t('agentChat.partDetail.fullOutputTooLarge'),
      },
    };
  }
  if (detail.kind !== 'found' || detail.revision < input.revision) {
    return { part: preview, state: unavailable };
  }
  const part = detail.part;
  if (part.type !== 'tool') {
    return { part: preview, state: unavailable };
  }
  return { part, state: { status: 'complete' } };
}
