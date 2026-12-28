import { z } from 'zod';
import { PART_ID_PREFIX } from './rpc-contract';

/**
 * Snapshot returned by the session-ingest export endpoint.
 *
 * This is the backward-compatible superset of the web and worker declarations:
 * it validates session model metadata, preserves unknown keys, and leaves
 * message/part metadata fields optional where either consumer omitted them.
 * Malformed optional metadata is read as absent instead of rejecting the whole
 * snapshot, so consumers can still drop or ignore unreadable entries one by one.
 * A part that omits its id receives a deterministic id at this boundary, so
 * every snapshot consumer still sees a string part id.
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

const SnapshotPartSchema = z.looseObject({
  id: z.string().optional(),
  type: z.string().optional().catch(undefined),
  text: z.string().optional().catch(undefined),
});

type SnapshotPart = z.infer<typeof SnapshotPartSchema>;
type IdentifiedSnapshotPart = SnapshotPart & { id: string };

const SnapshotMessageSchema = z.looseObject({
  info: z.looseObject({
    id: z.string(),
    role: z.string().optional().catch(undefined),
  }),
  parts: z.array(SnapshotPartSchema),
});

type SnapshotMessage = z.infer<typeof SnapshotMessageSchema>;
type IdentifiedSnapshotMessage = SnapshotMessage & { parts: IdentifiedSnapshotPart[] };

function hasPartId(part: SnapshotPart): part is IdentifiedSnapshotPart {
  return part.id !== undefined;
}

/**
 * Stored parts normally carry their own id, but an import from an older or
 * damaged source can omit it. Snapshot consumers treat every part id as a
 * string (projection, React keys, share validation), so fill a deterministic
 * id here instead of handing id-less parts to them. Existing ids are never
 * rewritten, and synthetic ids never collide with them.
 */
function normalizeSnapshotPartIds(messages: SnapshotMessage[]): IdentifiedSnapshotMessage[] {
  const usedIds = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (hasPartId(part)) usedIds.add(part.id);
    }
  }
  return messages.map((message, messageIndex) => ({
    ...message,
    parts: message.parts.map((part, partIndex): IdentifiedSnapshotPart => {
      if (hasPartId(part)) return part;
      const base = `${PART_ID_PREFIX}_snapshot_${messageIndex}_${partIndex}`;
      let id = base;
      let suffix = 1;
      while (usedIds.has(id)) {
        id = `${base}_${suffix}`;
        suffix += 1;
      }
      usedIds.add(id);
      return { ...part, id };
    }),
  }));
}

export const SessionSnapshotSchema = z.object({
  info: SessionInfoSchema,
  messages: z.array(SnapshotMessageSchema).transform(normalizeSnapshotPartIds),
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
