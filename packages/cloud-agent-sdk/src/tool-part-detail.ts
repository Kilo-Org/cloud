import { z } from 'zod';
import {
  cloudAgentSessionIdSchema,
  cloudToolPartDetailWireSchema,
  kilo2MessageSchema,
  toolPartDetailRequestSchema,
  type Kilo2Message,
} from '@kilocode/session-ingest-contracts';
import { cloudMessagePartSchema } from './cloud-conversation-schemas';
import {
  kilo2PartPosition,
  nativeContentOffset,
  projectKilo2Message,
} from './kilo2-source-messages';
import type { Part, ToolPart } from './types';
import { readToolDetailMarker } from './tool-detail-marker';
import {
  isTerminalCloudAgentAccessError,
  readCloudAgentErrorFields,
} from '@kilocode/app-shared/cloud-agent-error';

export {
  isPreviewOfStoredTool,
  readToolDetailMarker,
  TOOL_DETAIL_MARKER_FIELD,
  toolDetailMarkerSchema,
  type ToolDetailMarker,
  type ToolDisplayMode,
} from './tool-detail-marker';
export {
  cloudToolPartDetailWireSchema,
  type CloudToolPartDetailWire,
} from '@kilocode/session-ingest-contracts';

const kilo2EnvelopeSchema = z
  .object({
    id: kilo2MessageSchema.shape.id,
    type: z.string(),
    time: kilo2MessageSchema.shape.time,
    content: z.custom<readonly unknown[]>(Array.isArray),
    files: kilo2MessageSchema.shape.files,
  })
  .passthrough();
const kilo2ContentEntrySchema = kilo2MessageSchema.shape.content.unwrap().element;

export const cloudToolPartDetailInputSchema = z.object({
  sessionId: z.string().pipe(cloudAgentSessionIdSchema),
  ...toolPartDetailRequestSchema.shape,
});
export type CloudToolPartDetailInput = z.infer<typeof cloudToolPartDetailInputSchema>;

/** Detail request for a preview part, or `undefined` when the part is complete. */
export function toolPartDetailRequest(
  part: Part
): Omit<CloudToolPartDetailInput, 'sessionId' | 'kiloSessionId'> | undefined {
  if (part.type !== 'tool' || readToolDetailMarker(part) === undefined) return undefined;
  return { messageId: part.messageID, partId: part.id, callId: part.callID };
}

export type ToolPartDetailResult =
  | { kind: 'found'; revision: number; part: Part }
  | { kind: 'not_found' }
  | { kind: 'too_large'; bytes: number };

export const TOOL_DETAIL_QUERY_ROOT = 'cloud-agent-tool-detail';

export const UNSCOPED_TOOL_DETAIL_QUERY_KEY = [TOOL_DETAIL_QUERY_ROOT, 'unscoped'] as const;

/** Denied or missing sessions and rows are terminal; retrying cannot reveal them. */
export const isTerminalToolDetailError = isTerminalCloudAgentAccessError;

/** One bounded retry for transient failures; known failures surface immediately. */
export function shouldRetryToolDetail(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1 || isTerminalToolDetailError(error)) return false;
  const status = readCloudAgentErrorFields(error).httpStatus;
  return status === undefined || status >= 500;
}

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
export function toolDetailQueryKey(scope: ToolDetailScope, part: Part, revision: number) {
  return [
    TOOL_DETAIL_QUERY_ROOT,
    scope.userId,
    scope.organizationId ?? 'personal',
    scope.cloudAgentSessionId,
    part.sessionID,
    part.messageID,
    part.id,
    revision,
  ] as const;
}

/** Whether a cached query key belongs to the given native session. */
export function isToolDetailQueryForSession(
  queryKey: readonly unknown[],
  kiloSessionId: string
): boolean {
  return queryKey[0] === TOOL_DETAIL_QUERY_ROOT && queryKey[4] === kiloSessionId;
}

export type ToolDetailState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'complete' }
  | { status: 'unavailable'; message: string }
  | { status: 'error'; message: string };

export type ToolDetailView = { part: ToolPart; state: ToolDetailState };

export type ToolDetailMessages = {
  unavailable: string;
  tooLarge: string;
  failed: string;
};

/**
 * The part a card renders and the state of its complete details. The preview
 * stays visible until a matching complete part for the same or a newer
 * revision arrives. Absence is reported as unavailable, never as empty output.
 */
export function deriveToolDetailView(
  input: {
    preview: ToolPart;
    revision: number;
    requested: boolean;
    scoped: boolean;
    query: { status: 'pending' | 'error' | 'success'; data: unknown; error: unknown };
  },
  messages: ToolDetailMessages
): ToolDetailView {
  const { preview } = input;
  if (!input.requested) return { part: preview, state: { status: 'idle' } };
  if (!input.scoped)
    return { part: preview, state: { status: 'unavailable', message: messages.unavailable } };
  if (input.query.status === 'pending') return { part: preview, state: { status: 'loading' } };
  if (input.query.status === 'error') {
    return {
      part: preview,
      state: isTerminalToolDetailError(input.query.error)
        ? { status: 'unavailable', message: messages.unavailable }
        : { status: 'error', message: messages.failed },
    };
  }
  let detail: ReturnType<typeof readToolPartDetail>;
  try {
    detail = readToolPartDetail(input.query.data, preview);
  } catch {
    return { part: preview, state: { status: 'error', message: messages.failed } };
  }
  if (detail.kind === 'too_large')
    return { part: preview, state: { status: 'unavailable', message: messages.tooLarge } };
  if (detail.kind !== 'found' || detail.revision < input.revision)
    return { part: preview, state: { status: 'unavailable', message: messages.unavailable } };
  const complete = detail.part;
  if (complete.type !== 'tool')
    return { part: preview, state: { status: 'unavailable', message: messages.unavailable } };
  return { part: complete, state: { status: 'complete' } };
}

/**
 * Converts a detail response into the complete display part for `preview`.
 * Native v2 details are projected with the same conversion as history pages,
 * so the complete part keeps the preview's identity. A response for a
 * different part is treated as absent.
 */
export function readToolPartDetail(wire: unknown, preview: Part): ToolPartDetailResult {
  const detail = cloudToolPartDetailWireSchema.parse(wire);
  if (detail.kind !== 'found') return detail;
  let part: Part | undefined;
  if ('part' in detail) {
    const parsed = cloudMessagePartSchema.safeParse(detail.part);
    part = parsed.success ? parsed.data : undefined;
  } else {
    const envelope = kilo2EnvelopeSchema.safeParse(detail.message);
    if (envelope.success) {
      const offset = nativeContentOffset({ type: envelope.data.type } as Kilo2Message);
      const position = kilo2PartPosition(envelope.data.id, preview.id);
      const { content } = envelope.data;
      const index = position === undefined ? undefined : position - offset;
      const entry =
        index === undefined || index < 0 || index >= content.length
          ? undefined
          : kilo2ContentEntrySchema.safeParse(content[index]);
      if (entry?.success) {
        const message = { ...envelope.data, content: [entry.data] } as Kilo2Message;
        // A message with no possible display keeps the preview on screen instead.
        const projected = projectKilo2Message(detail.source.session, message)?.parts.find(
          item => item.type === 'tool'
        );
        if (projected !== undefined) part = { ...projected, id: preview.id };
      }
    }
  }
  if (
    part === undefined ||
    part.type !== 'tool' ||
    part.id !== preview.id ||
    part.messageID !== preview.messageID ||
    part.sessionID !== preview.sessionID ||
    readToolDetailMarker(part) !== undefined
  )
    return { kind: 'not_found' };
  return { kind: 'found', revision: detail.revision, part };
}
