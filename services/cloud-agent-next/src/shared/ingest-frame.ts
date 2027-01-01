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
import { jsonStringBytes, jsonValueBytesIn } from './json-bytes.js';

/**
 * Maximum safe persisted ingest payload size. Kept well below Cloudflare's
 * 32 MiB per-WebSocket-message receive limit because the DO may persist and
 * replay the payload, and SQLite row/string/blob limits are closer to ~2 MB.
 */
export const MAX_INGEST_EVENT_BYTES = 1 * 1024 * 1024;

const JSON_KEY_TYPE = jsonStringBytes('type');
const JSON_KEY_EVENT = jsonStringBytes('event');
const JSON_KEY_PROPERTIES = jsonStringBytes('properties');

function utf8ByteLength(value: string): number {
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

/** Whether a serialized or serializable ingest value fits in the persisted byte cap. */
export function isWithinIngestEventLimit(value: unknown): boolean {
  let serialized: string | undefined;
  if (typeof value === 'string') serialized = value;
  else {
    try {
      serialized = JSON.stringify(value);
    } catch {
      return false;
    }
  }
  if (serialized === undefined) return true;
  return utf8ByteLength(serialized) <= MAX_INGEST_EVENT_BYTES;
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

function measureIngestEvent(
  event: SandboxControlSessionEventInput
): { eventBytes: number; envelopeBytes: number } | null {
  const ancestors = new Set<object>();
  try {
    ancestors.add(event);
    let eventBytes = 2;
    let eventProperties = 0;
    let sawType = false;
    let sawProperties = false;
    let typeBytes: number | undefined;
    let propertiesBytes: number | undefined;
    for (const key in event) {
      if (!Object.prototype.hasOwnProperty.call(event, key)) continue;
      const item = (event as unknown as Record<string, unknown>)[key];
      const bytes = jsonValueBytesIn(item, ancestors);
      if (key === 'type') {
        sawType = true;
        typeBytes = bytes;
      } else if (key === 'properties') {
        sawProperties = true;
        propertiesBytes = bytes;
      }
      if (bytes === undefined) continue;
      if (eventProperties > 0) eventBytes += 1;
      eventBytes += jsonStringBytes(key) + 1 + bytes;
      eventProperties++;
    }
    if (!sawType) typeBytes = jsonValueBytesIn(event.type, ancestors);
    if (!sawProperties) propertiesBytes = jsonValueBytesIn(event.properties, ancestors);
    let envelopeBytes = 2;
    let envelopeProperties = 0;
    if (typeBytes !== undefined) {
      envelopeBytes += JSON_KEY_TYPE + 1 + typeBytes;
      envelopeProperties++;
    }
    if (typeBytes !== undefined) {
      if (envelopeProperties > 0) envelopeBytes += 1;
      envelopeBytes += JSON_KEY_EVENT + 1 + typeBytes;
      envelopeProperties++;
    }
    if (propertiesBytes !== undefined) {
      if (envelopeProperties > 0) envelopeBytes += 1;
      envelopeBytes += JSON_KEY_PROPERTIES + 1 + propertiesBytes;
      envelopeProperties++;
    }
    return { eventBytes, envelopeBytes };
  } catch {
    return null;
  } finally {
    ancestors.delete(event);
  }
}

function measureWithinIngestEventLimit(event: SandboxControlSessionEventInput): number | null {
  const measured = measureIngestEvent(event);
  if (measured === null || measured.envelopeBytes > MAX_INGEST_EVENT_BYTES) return null;
  return measured.eventBytes;
}

/**
 * The event to forward within the ingest cap, together with its exact queued
 * JSON UTF-8 byte length. An event that fits stays as it is; an oversized one
 * is reduced to the public-projected, schema-normalized, or slimmed form the
 * Session DO would store and broadcast, so a valid event is not dropped and an
 * oversized raw event never reaches the notification queue. Null when no
 * bounded form fits.
 */
export function boundIngestEventWithBytes(
  event: SandboxControlSessionEventInput
): { event: SandboxControlSessionEventInput; bytes: number } | null {
  const originalBytes = measureWithinIngestEventLimit(event);
  if (originalBytes !== null) return { event, bytes: originalBytes };
  const projected = publicIngestEvent(event);
  if (event.type.startsWith('conversation.')) {
    const normalized = normalizedConversationEvent(projected);
    if (normalized === null) return null;
    const bytes = measureWithinIngestEventLimit(normalized);
    return bytes === null ? null : { event: normalized, bytes };
  }
  const projectedBytes = measureWithinIngestEventLimit(projected);
  if (projectedBytes !== null) return { event: projected, bytes: projectedBytes };
  const slimmed = slimPersistedKilocodeEvent({
    type: projected.type,
    event: projected.type,
    properties: projected.properties,
  });
  if (!isRecord(slimmed)) return null;
  const slimmedProperties = slimmed.properties;
  if (!isRecord(slimmedProperties)) return null;
  const bounded = withIngestProperties(projected, slimmedProperties);
  const boundedBytes = measureWithinIngestEventLimit(bounded);
  return boundedBytes === null ? null : { event: bounded, bytes: boundedBytes };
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
  return boundIngestEventWithBytes(event)?.event ?? null;
}
