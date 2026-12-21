import { z } from 'zod';

/**
 * Snapshot returned by the session-ingest export endpoint.
 *
 * This is the backward-compatible superset of the web and worker declarations:
 * it validates session model metadata, preserves unknown keys, and leaves
 * message/part metadata fields optional where either consumer omitted them.
 */
const SessionInfoSchema = z.looseObject({
  id: z.string().optional(),
  parentID: z.string().optional(),
  model: z
    .object({
      providerID: z.string(),
      id: z.string(),
      variant: z.string().optional(),
    })
    .optional(),
});

export const SessionSnapshotSchema = z.object({
  info: SessionInfoSchema,
  messages: z.array(
    z.looseObject({
      info: z.looseObject({
        id: z.string(),
        role: z.string().optional(),
      }),
      parts: z.array(
        z.looseObject({
          id: z.string(),
          type: z.string().optional(),
          text: z.string().optional(),
        })
      ),
    })
  ),
});

/**
 * Snapshot returned by the session-ingest export endpoint.
 * Contains the final compacted state of all messages — NOT streaming deltas.
 */
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

export type SessionMessage = SessionSnapshot['messages'][number];

export function extractLastAssistantText(snapshot: SessionSnapshot): string | null {
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    const message = snapshot.messages[index];
    if (message === undefined || message.info.role !== 'assistant') {
      continue;
    }

    const text = message.parts
      .filter(part => part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('');

    if (text.length > 0) {
      return text;
    }
  }

  return null;
}
