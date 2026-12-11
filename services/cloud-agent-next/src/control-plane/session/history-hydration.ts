import { and, asc, eq, or, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { MAX_INGEST_EVENT_BYTES, slimPersistedKilocodeEvent } from '../../shared/ingest-frame.js';
import type { StoredEvent } from '../../websocket/types.js';
import type { Env } from '../../types.js';
import { readSessionIngestExport } from '../../session-ingest-read.js';
import type { SessionEventQueries } from './event-queries.js';
import { persistSessionEvent, readNativeEventPayload } from './native-events.js';
import type { PartTextBuffer } from './part-text-buffer.js';
import { events, historyImport } from './sqlite-schema.js';

/** How long a reader waits for hydration; a slower one keeps running for the next read. */
export const HISTORY_HYDRATION_WAIT_MS = 20_000;
const HYDRATION_KEY = 'client_history_hydration';
const encoder = new TextEncoder();

const hydrationStateSchema = z.discriminatedUnion('phase', [
  // Staged rows are being applied. A failure leaves this marker, so the next read resumes the
  // import instead of trusting a truncated transcript.
  z.object({ phase: z.literal('applying') }),
  z.object({ phase: z.literal('complete'), omittedItemCount: z.number().int().nonnegative() }),
]);

function hydrationKey(kiloSessionId?: string) {
  return kiloSessionId === undefined ? HYDRATION_KEY : `${HYDRATION_KEY}/${kiloSessionId}`;
}

export function markHistoryHydrated(storage: DurableObjectStorage, kiloSessionId?: string) {
  storage.kv.put(hydrationKey(kiloSessionId), { phase: 'complete', omittedItemCount: 0 });
}

export function readHistoryHydration(storage: DurableObjectStorage, kiloSessionId?: string) {
  const parsed = hydrationStateSchema.safeParse(storage.kv.get(hydrationKey(kiloSessionId)));
  return parsed.success ? parsed.data : undefined;
}

/** A native message the destination accepts: the SDK shape persisted by the session events. */
const historyMessageSchema = z
  .object({
    info: z
      .object({
        id: z.string().min(1).max(256),
        sessionID: z.string().min(1),
        time: z.object({ created: z.number().finite() }).passthrough(),
      })
      .passthrough(),
    parts: z.array(
      z
        .object({
          id: z.string().min(1).max(256),
          messageID: z.string(),
          sessionID: z.string().min(1),
          type: z.string(),
        })
        .passthrough()
    ),
  })
  .passthrough();

const exportSnapshotSchema = z.object({
  info: z
    .object({
      // The authorized empty export carries `{}`: the session is accessible but holds no stored
      // legacy transcript.
      id: z.string().min(1).optional(),
      time: z.object({ updated: z.number().finite() }).passthrough().optional(),
    })
    .passthrough(),
  messages: z.array(historyMessageSchema),
  sessionDiff: z.array(z.unknown()).optional(),
});

type StagingInput = {
  db: DrizzleSqliteDODatabase;
  storage: DurableObjectStorage;
  queries: SessionEventQueries;
  partText: PartTextBuffer;
  sessionId: string;
  kiloSessionId: string;
  isCurrent: () => boolean;
  broadcast: (event: StoredEvent) => void;
};

function stageRows(
  input: StagingInput,
  onOversized: () => void
): {
  stage: (entityId: string, event: string, properties: Record<string, unknown>, ts: number) => void;
  stageMessage: (value: unknown) => void;
} {
  const stage = (
    entityId: string,
    event: string,
    properties: Record<string, unknown>,
    timestamp: number
  ) => {
    const payload = JSON.stringify(slimPersistedKilocodeEvent({ type: event, event, properties }));
    if (encoder.encode(payload).byteLength > MAX_INGEST_EVENT_BYTES) {
      onOversized();
      return;
    }
    input.db
      .insert(historyImport)
      .values({ entity_id: entityId, kilo_session_id: input.kiloSessionId, payload, timestamp })
      .onConflictDoNothing()
      .run();
  };
  const stageMessage = (value: unknown) => {
    const parsed = historyMessageSchema.parse(value);
    for (const part of parsed.parts)
      if (part.messageID !== parsed.info.id) throw new Error('Hydrated part identity mismatch');
    stage(
      `message/${parsed.info.id}`,
      'message.updated',
      { info: parsed.info },
      parsed.info.time.created
    );
    for (const part of parsed.parts)
      stage(
        `part/${parsed.info.id}/${part.id}`,
        'message.part.updated',
        { part },
        parsed.info.time.created
      );
  };
  return { stage, stageMessage };
}

/** Applies every staged row as a native event, in the order the source reported it. */
function applyStagedRows(input: StagingInput, hasInfo: () => boolean): void {
  const removals = input.db
    .select({
      event: sql<string>`json_extract(${events.payload}, '$.event')`,
      messageId: sql<string>`json_extract(${events.payload}, '$.properties.messageID')`,
      partId: sql<string | null>`json_extract(${events.payload}, '$.properties.partID')`,
    })
    .from(events)
    .where(
      and(
        eq(events.session_id, input.sessionId),
        eq(events.stream_event_type, 'kilocode'),
        eq(
          sql<string>`json_extract(${events.payload}, '$.properties.sessionID')`,
          input.kiloSessionId
        ),
        or(
          eq(sql<string>`json_extract(${events.payload}, '$.event')`, 'message.removed'),
          eq(sql<string>`json_extract(${events.payload}, '$.event')`, 'message.part.removed')
        )
      )
    )
    .all();
  const removedMessages = new Set<string>();
  const removedParts = new Map<string, Set<string>>();
  for (const removal of removals) {
    if (typeof removal.messageId !== 'string') continue;
    if (removal.event === 'message.removed') removedMessages.add(removal.messageId);
    else if (typeof removal.partId === 'string') {
      const parts = removedParts.get(removal.messageId) ?? new Set<string>();
      parts.add(removal.partId);
      removedParts.set(removal.messageId, parts);
    }
  }
  for (;;) {
    const rows = input.db
      .select()
      .from(historyImport)
      .where(eq(historyImport.kilo_session_id, input.kiloSessionId))
      .orderBy(asc(historyImport.timestamp), asc(historyImport.entity_id))
      .limit(20)
      .all();
    if (rows.length === 0) break;
    for (const row of rows) {
      const event = readNativeEventPayload(row.payload);
      if (event === undefined) throw new Error('Invalid staged session history');
      const message = z.object({ id: z.string() }).safeParse(event.properties.info);
      const part = z
        .object({ id: z.string(), messageID: z.string() })
        .safeParse(event.properties.part);
      const isRemoved =
        message.success && event.event === 'message.updated'
          ? removedMessages.has(message.data.id)
          : part.success &&
            (removedMessages.has(part.data.messageID) ||
              removedParts.get(part.data.messageID)?.has(part.data.id));
      if (!isRemoved && !(event.event === 'session.updated' && hasInfo())) {
        const stored = persistSessionEvent({
          sessionId: input.sessionId,
          event: {
            type: event.event,
            properties: event.properties,
            timestamp: new Date(row.timestamp).toISOString(),
          },
          queries: input.queries,
          partText: input.partText,
          seed: true,
        });
        if (stored !== null) input.broadcast(stored);
      }
      input.db.delete(historyImport).where(eq(historyImport.entity_id, row.entity_id)).run();
    }
  }
}

/**
 * Hydrates a historical (v1) transcript from Session Ingest's authorized export into this
 * session's native events. A denial or an outage throws, so a reader never renders an empty
 * history. A 404 is a session with no stored transcript.
 */
export async function hydrateSessionHistory(
  input: StagingInput & {
    env: Env;
    ctx: SecretsExecutionContext | undefined;
    userId: string;
    organizationId: string | null;
    rootKiloSessionId?: string;
  }
): Promise<void> {
  const isRoot =
    input.rootKiloSessionId === undefined || input.kiloSessionId === input.rootKiloSessionId;
  if (
    readHistoryHydration(input.storage, isRoot ? undefined : input.kiloSessionId)?.phase ===
    'complete'
  ) {
    return;
  }
  const checkCurrent = () => {
    if (!input.isCurrent()) throw new Error('Session history hydration was retired');
  };
  const hasInfo = () => {
    const row = input.queries.findByEntityId(`session/${input.kiloSessionId}`);
    return (
      row !== null &&
      z
        .object({ id: z.literal(input.kiloSessionId) })
        .safeParse(readNativeEventPayload(row.payload)?.properties.info).success
    );
  };
  let omitted = 0;
  const { stage, stageMessage } = stageRows(input, () => {
    omitted += 1;
  });
  // A retried hydration restarts from the source; staged rows from a failed attempt are dropped.
  input.db
    .delete(historyImport)
    .where(eq(historyImport.kilo_session_id, input.kiloSessionId))
    .run();

  const exportResult = await readSessionIngestExport(input.env, input.ctx, {
    kiloUserId: input.userId,
    organizationId: input.organizationId,
    kiloSessionId: input.kiloSessionId,
    signal: AbortSignal.timeout(HISTORY_HYDRATION_WAIT_MS),
  });
  if (exportResult.kind === 'missing') {
    markHistoryHydrated(input.storage, isRoot ? undefined : input.kiloSessionId);
    return;
  }
  if (exportResult.kind !== 'ok') {
    throw new Error(
      exportResult.kind === 'denied'
        ? 'Session history export was denied'
        : 'Session history export is unavailable'
    );
  }
  checkCurrent();
  const parsed = exportSnapshotSchema.safeParse(
    await exportResult.response.json().catch(() => null)
  );
  if (!parsed.success) throw new Error('Session history export identity mismatch');
  if (parsed.data.info.id === undefined) {
    const empty =
      parsed.data.messages.length === 0 &&
      (parsed.data.sessionDiff === undefined || parsed.data.sessionDiff.length === 0);
    if (!empty) throw new Error('Session history export identity mismatch');
    // The authorized empty export is "no stored transcript", not an error.
    markHistoryHydrated(input.storage, isRoot ? undefined : input.kiloSessionId);
    return;
  }
  if (parsed.data.info.id !== input.kiloSessionId) {
    throw new Error('Session history export identity mismatch');
  }
  stage(
    `session/${input.kiloSessionId}`,
    'session.updated',
    { info: parsed.data.info },
    parsed.data.info.time?.updated ?? 0
  );
  for (const message of parsed.data.messages) {
    checkCurrent();
    stageMessage(message);
  }
  input.storage.kv.put(hydrationKey(isRoot ? undefined : input.kiloSessionId), {
    phase: 'applying',
  });
  applyStagedRows(input, hasInfo);
  input.storage.kv.put(hydrationKey(isRoot ? undefined : input.kiloSessionId), {
    phase: 'complete',
    omittedItemCount: omitted,
  });
}
