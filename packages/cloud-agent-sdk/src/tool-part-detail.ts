import { z } from 'zod';
import {
  cloudToolPartDetailWireSchema,
  kilo2MessageSchema,
  toolPartDetailRequestSchema,
} from '@kilocode/session-ingest-contracts';
import { cloudAgentSessionIdSchema, cloudMessagePartSchema } from './cloud-conversation-schemas';
import { projectKilo2Message } from './kilo2-source-messages';
import type { Part } from './types';
import { readToolDetailMarker } from './tool-detail-marker';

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
  if (detail.source.version === 'v1') {
    const parsed = cloudMessagePartSchema.safeParse(detail.part);
    part = parsed.success ? parsed.data : undefined;
  } else {
    const message = kilo2MessageSchema.safeParse(detail.message);
    // A message with no possible display keeps the preview on screen instead.
    if (message.success)
      part = projectKilo2Message(detail.source.session, message.data)?.parts.find(
        item => item.id === preview.id
      );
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
