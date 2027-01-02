/**
 * Persistence slimming for wrapper -> Durable Object `/ingest` events.
 *
 * Durable Object SQLite has a much smaller practical limit for persisted
 * row/string/blob values than Cloudflare's WebSocket message limit, so
 * entity-upserted message events are slimmed before persist.
 */

import {
  jsonStringUtf8ByteLength,
  jsonUtf8ByteLength,
  utf8ByteLength,
  utf8ByteLengthExceeds,
} from '@kilocode/app-shared/cloud-agent';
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

/**
 * Additional serialized UTF-8 bytes contributed by appending `delta` to
 * `previous` inside a JSON string. A surrogate pair split across the boundary
 * joins into one 4-byte character instead of two escaped code units.
 */
export function jsonStringAppendByteLength(previous: string, delta: string): number {
  if (delta.length === 0) return 0;
  let bytes = jsonStringUtf8ByteLength(delta) - 2;
  if (previous.length > 0) {
    const high = previous.charCodeAt(previous.length - 1);
    const low = delta.charCodeAt(0);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) bytes -= 8;
  }
  return bytes;
}

function serializedIngestExceedsLimit(value: unknown): boolean {
  let serialized: string | undefined;
  if (typeof value === 'string') serialized = value;
  else {
    try {
      serialized = JSON.stringify(value);
    } catch {
      return true;
    }
  }
  if (serialized === undefined) return false;
  // Every UTF-16 code unit encodes to at least one UTF-8 byte, so a string longer
  // than the byte cap is over the limit without scanning it.
  if (serialized.length > MAX_INGEST_EVENT_BYTES) return true;
  return utf8ByteLengthExceeds(serialized, MAX_INGEST_EVENT_BYTES);
}

/** Whether a serialized or serializable ingest value fits in the persisted byte cap. */
export function isWithinIngestEventLimit(value: unknown): boolean {
  return !serializedIngestExceedsLimit(value);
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

type BoundIngestEventMeasurement = { bytes: number };
type MeasuredIngestEvent = { envelopeBytes: number; contentBytes: number };

const INGEST_ENVELOPE_FIXED_BYTES = 32;

function eventContentBytes(
  event: SandboxControlSessionEventInput,
  premeasuredPropertiesBytes?: number
): number {
  let bytes = 2;
  let properties = 0;
  const record = event as unknown as Record<string, unknown>;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    let valueBytes: number;
    if (key === 'properties' && premeasuredPropertiesBytes !== undefined) {
      valueBytes = premeasuredPropertiesBytes;
    } else {
      const value = record[key];
      const type = typeof value;
      if (value === undefined || type === 'function' || type === 'symbol') continue;
      valueBytes = jsonUtf8ByteLength(value);
    }
    if (properties > 0) bytes += 1;
    bytes += jsonStringUtf8ByteLength(key) + 1 + valueBytes;
    properties++;
  }
  return bytes;
}

function measureIngestEvent(event: SandboxControlSessionEventInput): MeasuredIngestEvent | null {
  const type = event.type;
  const properties = event.properties;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify({ type, event: type, properties });
  } catch {
    return null;
  }
  if (serialized === undefined) return { envelopeBytes: 0, contentBytes: 0 };
  // Every UTF-16 code unit encodes to at least one UTF-8 byte, so an envelope
  // longer than the byte cap is already over the limit without scanning it.
  if (serialized.length > MAX_INGEST_EVENT_BYTES) {
    return { envelopeBytes: MAX_INGEST_EVENT_BYTES + 1, contentBytes: 0 };
  }
  const envelopeBytes = utf8ByteLength(serialized);
  const propertiesIncluded =
    properties !== undefined && typeof properties !== 'function' && typeof properties !== 'symbol';
  const contentBytes =
    propertiesIncluded && typeof type === 'string'
      ? eventContentBytes(
          event,
          envelopeBytes - INGEST_ENVELOPE_FIXED_BYTES - 2 * jsonStringUtf8ByteLength(type)
        )
      : eventContentBytes(event);
  return { envelopeBytes, contentBytes };
}

function boundedWithinLimit(
  event: SandboxControlSessionEventInput,
  measurement?: BoundIngestEventMeasurement
): SandboxControlSessionEventInput | null {
  const measured = measureIngestEvent(event);
  if (measured === null || measured.envelopeBytes > MAX_INGEST_EVENT_BYTES) return null;
  if (measurement !== undefined) measurement.bytes = measured.contentBytes;
  return event;
}

/**
 * The event to forward within the ingest cap. An event that fits stays as it
 * is; an oversized one is reduced to the public-projected, schema-normalized,
 * or slimmed form the Session DO would store and broadcast, so a valid event
 * is not dropped and an oversized raw event never reaches the notification
 * queue. Null when no bounded form fits. When provided, `measurement.bytes`
 * records the returned event's serialized UTF-8 JSON byte length, measured
 * during the same payload traversal as the envelope limit check.
 */
export function boundIngestEvent(
  event: SandboxControlSessionEventInput,
  measurement?: BoundIngestEventMeasurement
): SandboxControlSessionEventInput | null {
  const initial = boundedWithinLimit(event, measurement);
  if (initial !== null) return initial;
  const projected = publicIngestEvent(event);
  if (event.type.startsWith('conversation.')) {
    const normalized = normalizedConversationEvent(projected);
    return normalized === null ? null : boundedWithinLimit(normalized, measurement);
  }
  const projectionChanged = projected.properties !== event.properties;
  if (projectionChanged) {
    const boundedProjection = boundedWithinLimit(projected, measurement);
    if (boundedProjection !== null) return boundedProjection;
  }
  const slimmed = slimPersistedKilocodeEvent({
    type: projected.type,
    event: projected.type,
    properties: projected.properties,
  });
  if (!isRecord(slimmed)) return null;
  const slimmedProperties = slimmed.properties;
  if (!isRecord(slimmedProperties)) return null;
  if (slimmedProperties === projected.properties) return null;
  const bounded = withIngestProperties(projected, slimmedProperties);
  return boundedWithinLimit(bounded, measurement);
}
