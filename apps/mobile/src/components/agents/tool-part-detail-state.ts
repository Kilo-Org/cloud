import { type QueryClient } from '@tanstack/react-query';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { readToolPartDetail } from '@kilocode/cloud-agent-sdk/tool-part-detail';
import {
  isTerminalCloudAgentAccessError,
  readCloudAgentErrorFields,
} from '@kilocode/app-shared/cloud-agent-error';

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
 * One entry per account, workspace session, native session, part, call and
 * preview revision. A newer revision is a new entry, so stale details are never
 * shown as current.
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
    part.callID,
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

type ToolDetailUnavailableReason = 'access' | 'not_found' | 'stale' | 'too_large' | 'unscoped';

export type ToolDetailState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'complete' }
  | { status: 'unavailable'; reason: ToolDetailUnavailableReason }
  | { status: 'error' };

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
  if (!input.requested) {
    return { part: preview, state: { status: 'idle' } };
  }
  if (!input.scoped) {
    return { part: preview, state: { status: 'unavailable', reason: 'unscoped' } };
  }
  if (input.query.status === 'pending') {
    return { part: preview, state: { status: 'loading' } };
  }
  if (input.query.status === 'error') {
    return {
      part: preview,
      state: isTerminalToolDetailError(input.query.error)
        ? { status: 'unavailable', reason: 'access' }
        : { status: 'error' },
    };
  }
  let detail: ReturnType<typeof readToolPartDetail> = { kind: 'not_found' };
  try {
    detail = readToolPartDetail(input.query.data, preview);
  } catch {
    return { part: preview, state: { status: 'error' } };
  }
  if (detail.kind === 'too_large') {
    return { part: preview, state: { status: 'unavailable', reason: 'too_large' } };
  }
  if (detail.kind !== 'found' || detail.revision < input.revision || detail.part.type !== 'tool') {
    return {
      part: preview,
      state: {
        status: 'unavailable',
        reason: detail.kind === 'found' ? 'stale' : 'not_found',
      },
    };
  }
  return { part: detail.part, state: { status: 'complete' } };
}
