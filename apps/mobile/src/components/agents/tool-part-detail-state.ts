import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import {
  readToolDetailMarker,
  readToolPartDetail,
} from '@kilocode/cloud-agent-sdk/tool-part-detail';
import {
  isTerminalCloudAgentAccessError,
  readCloudAgentErrorFields,
} from '@kilocode/app-shared/cloud-agent-error';

/** One bounded retry for transient failures; known failures surface immediately. */
export function shouldRetryToolDetail(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1 || isTerminalCloudAgentAccessError(error)) {
    return false;
  }
  const status = readCloudAgentErrorFields(error).httpStatus;
  return status === undefined || status >= 500;
}

export type ToolDetailState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'complete' }
  | { status: 'too_large' }
  | { status: 'unavailable' }
  | { status: 'error' };

type ToolDetailView = { part: ToolPart; state: ToolDetailState };

/**
 * The part the sheet renders and the state of its complete details. The
 * preview stays visible until a matching complete part for the same or a newer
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
    return { part: preview, state: { status: 'unavailable' } };
  }
  if (input.query.status === 'pending') {
    return { part: preview, state: { status: 'loading' } };
  }
  if (input.query.status === 'error') {
    return {
      part: preview,
      state: isTerminalCloudAgentAccessError(input.query.error)
        ? { status: 'unavailable' }
        : { status: 'error' },
    };
  }
  const detail = (() => {
    try {
      return readToolPartDetail(input.query.data, preview);
    } catch {
      return undefined;
    }
  })();
  if (detail === undefined) {
    return { part: preview, state: { status: 'error' } };
  }
  if (detail.kind === 'too_large') {
    return { part: preview, state: { status: 'too_large' } };
  }
  if (detail.kind !== 'found') {
    return { part: preview, state: { status: 'unavailable' } };
  }
  if (
    detail.revision < input.revision ||
    detail.part.type !== 'tool' ||
    readToolDetailMarker(detail.part) !== undefined
  ) {
    return { part: preview, state: { status: 'unavailable' } };
  }
  return { part: detail.part, state: { status: 'complete' } };
}
