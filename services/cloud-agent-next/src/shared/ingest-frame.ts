/**
 * Persistence slimming for wrapper -> Durable Object `/ingest` events.
 *
 * Durable Object SQLite has a much smaller practical limit for persisted
 * row/string/blob values than Cloudflare's WebSocket message limit, so
 * entity-upserted message events are slimmed before persist.
 */

import {
  kilo2ConversationEventSchema,
  kilo2ConversationMessageSchema,
  kilo2ConversationSourceSchema,
} from '@kilocode/session-ingest-contracts';
import {
  publicEventProperties,
  type SandboxControlSessionEventInput,
} from '../sandbox-session/sandbox-control-event.js';
import { projectSafeAssistantError } from './assistant-failure.js';

/**
 * Maximum safe persisted ingest payload size. Kept well below Cloudflare's
 * 32 MiB per-WebSocket-message receive limit because the DO may persist and
 * replay the payload, and SQLite row/string/blob limits are closer to ~2 MB.
 */
export const MAX_INGEST_EVENT_BYTES = 1 * 1024 * 1024;

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < value.length &&
      (value.charCodeAt(index + 1) & 0xfc00) === 0xdc00
    ) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * UTF-8 byte length of `JSON.stringify(value)` for a string value, including
 * the surrounding quotes.
 */
export function jsonStringByteLength(value: string): number {
  return utf8ByteLength(JSON.stringify(value));
}

/**
 * Additional serialized UTF-8 bytes contributed by appending `delta` to
 * `previous` inside a JSON string. A surrogate pair split across the boundary
 * joins into one 4-byte character instead of two escaped code units.
 */
export function jsonStringAppendByteLength(previous: string, delta: string): number {
  if (delta.length === 0) return 0;
  let bytes = jsonStringByteLength(delta) - 2;
  if (previous.length > 0) {
    const high = previous.charCodeAt(previous.length - 1);
    const low = delta.charCodeAt(0);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) bytes -= 8;
  }
  return bytes;
}

function serializedIngestByteLength(value: unknown): number | undefined {
  let serialized: string | undefined;
  if (typeof value === 'string') serialized = value;
  else {
    try {
      serialized = JSON.stringify(value);
    } catch {
      return undefined;
    }
  }
  if (serialized === undefined) return 0;
  return utf8ByteLength(serialized);
}

/** Whether a serialized or serializable ingest value fits in the persisted byte cap. */
export function isWithinIngestEventLimit(value: unknown): boolean {
  const bytes = serializedIngestByteLength(value);
  return bytes !== undefined && bytes <= MAX_INGEST_EVENT_BYTES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function kiloEventNameOf(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  const name = data.event ?? data.type;
  return typeof name === 'string' ? name : undefined;
}

function omitExpensiveMessageInfo(info: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...info };
  if (isRecord(out.summary)) {
    const { diffs: _diffs, ...summaryRest } = out.summary;
    if (Object.keys(summaryRest).length > 0) out.summary = summaryRest;
    else delete out.summary;
  }
  if (out.error !== undefined && out.error !== null) {
    const safeError = projectSafeAssistantError(out.error);
    if (safeError !== undefined) out.error = safeError;
    else delete out.error;
  }
  return out;
}

/**
 * Cheap tool-state metadata that must survive persist so stream catch-up can
 * still link a task part to its subagent. `sessionId` drives the inline
 * progress rows and the drawer; `model` is the routed model shown on the
 * drawer. Every other metadata field (diffs, patches, snapshots) can be large,
 * so it is dropped.
 */
function slimPersistedPartMetadata(metadata: unknown): Record<string, unknown> | undefined {
  if (!isRecord(metadata)) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof metadata.sessionId === 'string') out.sessionId = metadata.sessionId;
  if (isRecord(metadata.model)) {
    const { providerID, modelID } = metadata.model;
    if (typeof providerID === 'string' && typeof modelID === 'string') {
      out.model = { providerID, modelID };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function omitExpensivePart(part: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...part };
  delete out.snapshot;
  delete out.patch;
  delete out.metadata;

  if (typeof out.url === 'string' && out.url.startsWith('data:')) {
    out.url = '';
  }

  const source = out.source;
  if (isRecord(source)) {
    const nextSource: Record<string, unknown> = { ...source };
    delete nextSource.content;
    if (isRecord(nextSource.text)) {
      nextSource.text = { ...nextSource.text, value: '' };
    }
    if (Object.keys(nextSource).length > 0) out.source = nextSource;
    else delete out.source;
  }

  if (isRecord(out.state)) {
    const { metadata, ...stateRest } = out.state;
    const state: Record<string, unknown> = { ...stateRest };
    const slimMetadata = slimPersistedPartMetadata(metadata);
    if (slimMetadata !== undefined) state.metadata = slimMetadata;
    if (Array.isArray(state.attachments)) {
      state.attachments = state.attachments.map((attachment): unknown =>
        isRecord(attachment) ? omitExpensivePart(attachment) : attachment
      );
    }
    out.state = state;
  }

  return out;
}

function persistedKilocodeEnvelope(
  data: Record<string, unknown>,
  properties: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { properties };
  if (data.event !== undefined) out.event = data.event;
  if (data.type !== undefined) out.type = data.type;
  return out;
}

/**
 * Drops expensive blobs from entity-upserted message events before SQLite
 * persist. Client stream replay uses this payload, so cheap fields (model,
 * variant, time, text, tool status, task child-session linkage) stay. Live
 * broadcasts still use the unspecialized public payload. Persist keeps only
 * event, type, and sanitized properties so wrapper top-level info/part aliases
 * are not stored.
 */
export function slimPersistedKilocodeEvent(data: unknown): unknown {
  if (!isRecord(data)) return data;

  const eventName = kiloEventNameOf(data);
  if (eventName === 'message.updated') {
    const properties = data.properties;
    if (!isRecord(properties) || !isRecord(properties.info)) return data;
    return persistedKilocodeEnvelope(data, {
      ...properties,
      info: omitExpensiveMessageInfo(properties.info),
    });
  }
  if (eventName !== 'message.part.updated') return data;

  const properties = data.properties;
  if (!isRecord(properties) || !isRecord(properties.part)) return data;
  return persistedKilocodeEnvelope(data, {
    ...properties,
    part: omitExpensivePart(properties.part),
  });
}

function withIngestProperties(
  event: SandboxControlSessionEventInput,
  properties: Record<string, unknown>
): SandboxControlSessionEventInput {
  return { ...event, properties };
}

function publicIngestEvent(
  event: SandboxControlSessionEventInput
): SandboxControlSessionEventInput {
  return withIngestProperties(event, publicEventProperties(event));
}

function normalizedConversationEvent(
  event: SandboxControlSessionEventInput
): SandboxControlSessionEventInput | null {
  if (event.type === 'conversation.source') {
    const source = kilo2ConversationSourceSchema.safeParse(event.properties.source);
    if (!source.success || event.properties.sessionID !== source.data.session.id) return null;
    return withIngestProperties(event, {
      sessionID: source.data.session.id,
      source: source.data,
    });
  }
  if (event.type === 'conversation.message.updated') {
    const parsed = kilo2ConversationMessageSchema.safeParse(event.properties);
    if (!parsed.success) return null;
    return publicIngestEvent(withIngestProperties(event, parsed.data));
  }
  if (event.type === 'conversation.event') {
    const parsed = kilo2ConversationEventSchema.safeParse(event.properties);
    if (!parsed.success) return null;
    return publicIngestEvent(withIngestProperties(event, parsed.data));
  }
  return null;
}

function withinIngestEventLimit(event: SandboxControlSessionEventInput): boolean {
  return isWithinIngestEventLimit({
    type: event.type,
    event: event.type,
    properties: event.properties,
  });
}

/**
 * The event to forward within the ingest cap. An event that fits stays as it
 * is; an oversized one is reduced to the public-projected, schema-normalized,
 * or slimmed form the Session DO would store and broadcast, so a valid event
 * is not dropped and an oversized raw event never reaches the notification
 * queue. Null when no bounded form fits.
 */
export function boundIngestEvent(
  event: SandboxControlSessionEventInput
): SandboxControlSessionEventInput | null {
  if (withinIngestEventLimit(event)) return event;
  const projected = publicIngestEvent(event);
  if (event.type.startsWith('conversation.')) {
    const normalized = normalizedConversationEvent(projected);
    return normalized !== null && withinIngestEventLimit(normalized) ? normalized : null;
  }
  if (withinIngestEventLimit(projected)) return projected;
  const slimmed = slimPersistedKilocodeEvent({
    type: projected.type,
    event: projected.type,
    properties: projected.properties,
  });
  if (!isRecord(slimmed)) return null;
  const slimmedProperties = slimmed.properties;
  if (!isRecord(slimmedProperties)) return null;
  const bounded = withIngestProperties(projected, slimmedProperties);
  return withinIngestEventLimit(bounded) ? bounded : null;
}
