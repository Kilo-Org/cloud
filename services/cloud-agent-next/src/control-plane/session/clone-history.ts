import {
  kilo2MessageSchema,
  kilo2SessionSchema,
  tokenUsageSchema,
  type Kilo2Message,
  type Kilo2Session,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import type { StoredEvent } from '../../websocket/types.js';
import type { SessionEventQueries } from './event-queries.js';
import { persistSessionEvent } from './native-events.js';
import type { PartTextBuffer } from './part-text-buffer.js';

/**
 * Seeds a clone destination with the source transcript before the destination registers.
 *
 * The destination is a native Kilo v2 session, so its rows use the native conversation shape
 * the runtime restores from (`conversation.source` plus `conversation.message.updated`). A
 * native source keeps its messages as stored. A legacy (v1) source is translated from its
 * display messages, because the export carries no native rows. A repeated call for the same
 * destination is a no-op, and a missing cut or an empty source fails the copy.
 */

export type CloneHistorySource =
  | { kind: 'native'; session: Kilo2Session; messages: unknown[] }
  | { kind: 'display'; sessionInfo: unknown; messages: unknown[] };

export type CloneHistoryInput = {
  db: DrizzleSqliteDODatabase;
  storage: DurableObjectStorage;
  queries: SessionEventQueries;
  partText: PartTextBuffer;
  sessionId: string;
  broadcast: (event: StoredEvent) => void;
  destinationKiloSessionId: string;
  directory: string;
  source: CloneHistorySource;
  upToMessageId?: string;
};

const nativeItemSchema = z.object({
  message: kilo2MessageSchema,
  parentID: z.string().optional(),
});
type NativeItem = z.infer<typeof nativeItemSchema>;

const displayInfoSchema = z
  .object({
    id: z.string().min(1).max(256),
    role: z.enum(['user', 'assistant']),
    time: z
      .object({ created: z.number().finite(), completed: z.number().finite().optional() })
      .passthrough(),
    parentID: z.string().optional(),
    agent: z.string().optional(),
    modelID: z.string().optional(),
    providerID: z.string().optional(),
    variant: z.string().optional(),
    cost: z.number().optional(),
    tokens: tokenUsageSchema.optional(),
    finish: z.string().optional(),
    summary: z.boolean().optional(),
    error: z.unknown().optional(),
  })
  .passthrough();

const displayPartSchema = z
  .object({
    id: z.string().min(1),
    messageID: z.string(),
    type: z.string(),
    text: z.string().optional(),
    synthetic: z.boolean().optional(),
    url: z.string().optional(),
    mime: z.string().optional(),
    filename: z.string().optional(),
    callID: z.string().optional(),
    tool: z.string().optional(),
    state: z.unknown().optional(),
    time: z
      .object({ start: z.number().finite(), end: z.number().finite().optional() })
      .passthrough()
      .optional(),
    auto: z.boolean().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const displayMessageSchema = z.object({
  info: displayInfoSchema,
  parts: z.array(displayPartSchema),
});

const displayToolStateSchema = z
  .object({
    status: z.enum(['pending', 'running', 'completed', 'error']),
    input: z.unknown().optional(),
    raw: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    output: z.string().optional(),
    error: z.string().optional(),
    time: z
      .object({ start: z.number().finite(), end: z.number().finite().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const displaySourceInfoSchema = z
  .object({
    title: z.string().optional(),
    time: z.object({ updated: z.number().finite() }).passthrough().optional(),
  })
  .passthrough();

type DisplayMessage = z.infer<typeof displayMessageSchema>;
type DisplayPart = z.infer<typeof displayPartSchema>;

function nativeToolName(tool: string): string {
  return tool === 'bash' ? 'shell' : tool === 'task' ? 'subagent' : tool;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type NativeToolState = NonNullable<NonNullable<Kilo2Message['content']>[number]['state']>;

function nativeToolState(part: DisplayPart): NativeToolState | undefined {
  const state = displayToolStateSchema.safeParse(part.state);
  if (!state.success) return undefined;
  const time = part.time ?? state.data.time;
  const input =
    typeof state.data.raw === 'string' && state.data.raw.length > 0
      ? state.data.raw
      : isRecord(state.data.input)
        ? state.data.input
        : {};
  const metadata = state.data.metadata ?? {};
  const created = time?.start ?? part.time?.start ?? 0;
  if (state.data.status === 'pending') return { status: 'streaming', input };
  if (state.data.status === 'running')
    return { status: 'running', input, metadata, time: { created } };
  if (state.data.status === 'completed')
    return {
      status: 'completed',
      input,
      metadata,
      time: { created, completed: time?.end ?? created },
      content: state.data.output === undefined ? [] : [{ type: 'text', text: state.data.output }],
    };
  return {
    status: 'error',
    input,
    metadata,
    error: { type: 'unknown', message: state.data.error ?? 'Tool failed' },
    time: { created, completed: time?.end ?? created },
  };
}

type NativeFile = NonNullable<Kilo2Message['files']>[number];

/** A display file can become a native file only when it carries inline bytes. */
function nativeFile(part: DisplayPart): NativeFile | undefined {
  if (part.mime === undefined || part.url === undefined) return undefined;
  if (!part.url.startsWith('data:')) return undefined;
  const separator = part.url.indexOf(',');
  if (separator < 0) return undefined;
  const header = part.url.slice(5, separator);
  if (!header.endsWith(';base64')) return undefined;
  return {
    mime: part.mime,
    ...(part.filename === undefined ? {} : { name: part.filename }),
    source: { type: 'inline' },
    data: part.url.slice(separator + 1),
  };
}

function nativeError(info: DisplayMessage['info']): Kilo2Message['error'] | undefined {
  const error = z
    .object({ name: z.string(), data: z.object({ message: z.string() }).passthrough() })
    .passthrough()
    .safeParse(info.error);
  if (!error.success) return undefined;
  return {
    type: error.data.name === 'MessageAbortedError' ? 'aborted' : 'unknown',
    message: error.data.data.message,
  };
}

function userNativeMessage(info: DisplayMessage['info'], parts: DisplayPart[]): Kilo2Message {
  const text = parts
    .filter(part => part.type === 'text')
    .flatMap(part => (part.text === undefined ? [] : [part.text]))
    .join('\n');
  const files = parts.flatMap(part => {
    if (part.type !== 'file') return [];
    const file = nativeFile(part);
    return file === undefined ? [] : [file];
  });
  const synthetic = parts.some(part => part.synthetic === true);
  return {
    id: info.id,
    type: synthetic ? 'synthetic' : 'user',
    time: info.time,
    ...(text.length === 0 ? {} : { text }),
    ...(files.length === 0 ? {} : { files }),
    ...(info.agent === undefined ? {} : { agent: info.agent }),
    ...(info.modelID === undefined
      ? {}
      : {
          model: {
            id: info.modelID,
            providerID: info.providerID ?? 'kilo',
            ...(info.variant === undefined ? {} : { variant: info.variant }),
          },
        }),
  };
}

function assistantNativeMessage(info: DisplayMessage['info'], parts: DisplayPart[]): Kilo2Message {
  const compaction = info.summary === true;
  const summary = parts.find(part => part.metadata?.['compactionSummary'] === true);
  const auto = parts.find(part => part.type === 'compaction')?.auto;
  const content = parts.flatMap((part): NonNullable<Kilo2Message['content']> => {
    const start = part.time?.start ?? info.time.created;
    const end = part.time?.end;
    if (part.type === 'text' && part.metadata?.['compactionSummary'] !== true)
      return [{ type: 'text', text: part.text ?? '' }];
    if (part.type === 'reasoning')
      return [
        {
          type: 'reasoning',
          text: part.text ?? '',
          time: { created: start, ...(end === undefined ? {} : { completed: end }) },
        },
      ];
    if (part.type !== 'tool' || part.callID === undefined || part.tool === undefined) return [];
    const state = nativeToolState(part);
    if (state === undefined) return [];
    return [
      {
        type: 'tool',
        id: part.callID,
        name: nativeToolName(part.tool),
        state,
        time: { created: start, ...(end === undefined ? {} : { completed: end }) },
      },
    ];
  });
  const error = nativeError(info);
  return {
    id: info.id,
    type: compaction ? 'compaction' : 'assistant',
    time: info.time,
    ...(info.agent === undefined ? {} : { agent: info.agent }),
    ...(info.modelID === undefined
      ? {}
      : {
          model: {
            id: info.modelID,
            providerID: info.providerID ?? 'kilo',
            ...(info.variant === undefined ? {} : { variant: info.variant }),
          },
        }),
    ...(info.cost === undefined ? {} : { cost: info.cost }),
    ...(info.tokens === undefined ? {} : { tokens: info.tokens }),
    ...(info.finish === undefined ? {} : { finish: info.finish }),
    ...(error === undefined ? {} : { error }),
    ...(compaction
      ? {
          status: info.time.completed === undefined ? 'running' : 'completed',
          ...(summary?.text === undefined || summary.text.trim().length === 0
            ? {}
            : { summary: summary.text }),
          ...(auto === undefined ? {} : { reason: auto ? 'auto' : 'user' }),
        }
      : {}),
    ...(content.length === 0 ? {} : { content }),
  };
}

/** Translates one stored v1 display message into the native message the runtime restores. */
export function displayMessageToNative(value: unknown): NativeItem {
  const message = displayMessageSchema.parse(value);
  return {
    message:
      message.info.role === 'user'
        ? userNativeMessage(message.info, message.parts)
        : assistantNativeMessage(message.info, message.parts),
    ...(message.info.role === 'assistant' && message.info.parentID !== undefined
      ? { parentID: message.info.parentID }
      : {}),
  };
}

type CloneItem = NativeItem & { sourceId: string };

/**
 * A native message id starts with `msg_`. Session Ingest stored older ids with the shared `msg`
 * stem only (for example `msg-1`), so a legacy copy translates them deterministically before any
 * write. The map covers every source message, so a `parentID` reference moves with its message
 * even when the cut removes it from the copied set.
 */
function nativeMessageIdMap(sourceIds: string[]): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>();
  for (const id of sourceIds) {
    if (!id.startsWith('msg_')) continue;
    map.set(id, id);
    used.add(id);
  }
  for (const id of sourceIds.filter(value => !value.startsWith('msg_')).sort()) {
    const stem = (id.startsWith('msg') ? id.slice(3) : id).replace(/[^0-9A-Za-z_]/g, '_');
    const base = `msg_${stem}`;
    let candidate = base;
    let suffix = 1;
    while (used.has(candidate)) candidate = `${base}_${suffix++}`;
    used.add(candidate);
    map.set(id, candidate);
  }
  return map;
}

function readCloneItems(source: CloneHistorySource): CloneItem[] {
  const items: CloneItem[] =
    source.kind === 'native'
      ? source.messages.map(raw => {
          const item = nativeItemSchema.parse(raw);
          return { sourceId: item.message.id, ...item };
        })
      : source.messages.map(raw => {
          const item = displayMessageToNative(raw);
          return { sourceId: item.message.id, ...item };
        });
  const sorted = items
    .slice()
    .sort(
      (left, right) =>
        left.message.time.created - right.message.time.created ||
        left.sourceId.localeCompare(right.sourceId)
    );
  const seen = new Set<string>();
  for (const item of sorted) {
    if (seen.has(item.sourceId)) throw new Error('session_clone_invalid_source');
    seen.add(item.sourceId);
  }
  // Validate every translated message before the first write: a row that cannot persist must
  // fail the copy, never be skipped while the seed still reports success.
  const ids = nativeMessageIdMap(sorted.map(item => item.sourceId));
  return sorted.map(item => {
    const id = ids.get(item.sourceId);
    if (id === undefined) throw new Error('session_clone_invalid_source');
    const parentID = item.parentID === undefined ? undefined : ids.get(item.parentID);
    return {
      sourceId: item.sourceId,
      message: kilo2MessageSchema.parse({ ...item.message, id }),
      ...(parentID === undefined ? {} : { parentID }),
    };
  });
}

function clonedSession(
  source: CloneHistorySource,
  destination: string,
  directory: string,
  messages: CloneItem[]
): Kilo2Session {
  if (source.kind === 'native') {
    return kilo2SessionSchema.parse({
      ...source.session,
      id: destination,
      parentID: undefined,
      location: { directory },
    });
  }
  const info = displaySourceInfoSchema.safeParse(source.sessionInfo);
  const first = messages[0];
  const last = messages[messages.length - 1];
  if (first === undefined || last === undefined) throw new Error('clone_source_empty');
  return kilo2SessionSchema.parse({
    id: destination,
    location: { directory },
    time: {
      created: first.message.time.created,
      updated:
        info.success && info.data.time !== undefined
          ? info.data.time.updated
          : (last.message.time.completed ?? last.message.time.created),
    },
    ...(info.success && info.data.title !== undefined && info.data.title.length > 0
      ? { title: info.data.title }
      : {}),
  });
}

function cloneHistoryKey(destinationKiloSessionId: string): string {
  return `clone_history/${destinationKiloSessionId}`;
}

/** True when this destination already holds a completed clone seed. */
export function isCloneHistorySeeded(
  storage: DurableObjectStorage,
  destinationKiloSessionId: string
): boolean {
  return storage.kv.get(cloneHistoryKey(destinationKiloSessionId)) !== undefined;
}

export function importClonedHistory(input: CloneHistoryInput): void {
  const destination = input.destinationKiloSessionId;
  if (isCloneHistorySeeded(input.storage, destination)) return;
  const messages = readCloneItems(input.source);
  if (messages.length === 0) throw new Error('clone_source_empty');
  let included = messages;
  if (input.upToMessageId !== undefined) {
    const cut = messages.findIndex(item => item.sourceId === input.upToMessageId);
    if (cut < 0) throw new Error('clone_cut_not_found');
    included = messages.slice(0, cut + 1);
  }
  const source = {
    version: 'v2' as const,
    session: clonedSession(input.source, destination, input.directory, messages),
  };
  const sourceEvent = persistSessionEvent({
    sessionId: input.sessionId,
    event: {
      type: 'conversation.source',
      properties: { sessionID: destination, source },
    },
    queries: input.queries,
    partText: input.partText,
  });
  // A store rejection is a failed copy: never continue and mark the seed complete.
  if (sourceEvent === null) throw new Error('session_clone_failed');
  input.broadcast(sourceEvent);
  for (const item of included) {
    const stored = persistSessionEvent({
      sessionId: input.sessionId,
      event: {
        type: 'conversation.message.updated',
        properties: {
          sessionID: destination,
          source,
          message: item.message,
          ...(item.parentID === undefined ? {} : { parentID: item.parentID }),
        },
        timestamp: new Date(item.message.time.created).toISOString(),
      },
      queries: input.queries,
      partText: input.partText,
    });
    if (stored === null) throw new Error('session_clone_failed');
    input.broadcast(stored);
  }
  input.storage.kv.put(cloneHistoryKey(destination), { phase: 'complete' });
}
