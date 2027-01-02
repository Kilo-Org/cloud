import { z } from 'zod';

/** Characters of a session-sync principal or entity ID. */
export const SESSION_SYNC_ID_MAX_CHARS = 256;

export const sessionSyncUserIDSchema = z.string().min(1).max(SESSION_SYNC_ID_MAX_CHARS);

export const sessionSyncTenantSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('user'), id: sessionSyncUserIDSchema }),
  z.strictObject({ type: z.literal('organization'), id: z.uuid() }),
]);
export type SessionSyncTenant = z.infer<typeof sessionSyncTenantSchema>;

export const LIVE_ENVELOPE_VERSION = 1 as const;

export const LIVE_ENVELOPE_CHANNELS = ['events', 'commands', 'control'] as const;
export type LiveEnvelopeChannel = (typeof LIVE_ENVELOPE_CHANNELS)[number];

export const liveEnvelopeSchema = z.object({
  v: z.literal(LIVE_ENVELOPE_VERSION),
  channel: z.enum(LIVE_ENVELOPE_CHANNELS),
  seq: z.number().int().nonnegative(),
  from: z.string(),
  at: z.number(),
  type: z.string(),
  body: z.unknown(),
});
export type LiveEnvelope = z.infer<typeof liveEnvelopeSchema>;

export type LiveEnvelopeHeader = {
  channel: LiveEnvelopeChannel;
  seq: number;
  from: string;
  at: number;
  type: string;
};

/**
 * Canonical wire encoding of a live envelope. Field order and version are defined
 * only here so every server producer matches the client `liveEnvelopeSchema` parser.
 */
function encodeLiveEnvelopePrefix(header: LiveEnvelopeHeader): string {
  return (
    `{"v":${LIVE_ENVELOPE_VERSION},"channel":${JSON.stringify(header.channel)},"seq":${JSON.stringify(header.seq)},` +
    `"from":${JSON.stringify(header.from)},"at":${JSON.stringify(header.at)},` +
    `"type":${JSON.stringify(header.type)}`
  );
}

export function encodeLiveEnvelopeWithBody(header: LiveEnvelopeHeader, bodyJSON: string): string {
  return `${encodeLiveEnvelopePrefix(header)},"body":${bodyJSON}}`;
}

export function encodeLiveEnvelope(header: LiveEnvelopeHeader, body: unknown): string {
  const bodyJSON = JSON.stringify(body);
  // Match JSON.stringify's object behavior: omit `body` when it has no JSON representation.
  return bodyJSON === undefined
    ? `${encodeLiveEnvelopePrefix(header)}}`
    : encodeLiveEnvelopeWithBody(header, bodyJSON);
}

export const LIVE_TICKET_SUBPROTOCOL_PREFIX = 'kilo-session-ticket.';

/** Browser/RN authentication uses a subprotocol, never a Logpush-visible URL. */
export function liveTicketSubprotocol(ticket: string): string {
  return `${LIVE_TICKET_SUBPROTOCOL_PREFIX}${ticket}`;
}

/**
 * Delivered error string the session-ingest relay sends when a command has no
 * target CLI socket (the instance disconnected). Shared by the producer and
 * consumers that classify this exact wire string.
 */
export const SESSION_OWNER_NOT_FOUND_ERROR = 'Session owner not found';

/**
 * Bare delivered string the session-ingest relay sends when a pending command's
 * target CLI socket has disconnected. Kept as a bare string for wire
 * compatibility; shared so the producer and client classifiers cannot drift.
 */
export const CLI_DISCONNECTED_ERROR = 'CLI disconnected';

/** Structured relay lifecycle error codes, shared across producer and clients. */
export const RELAY_ERROR_CODES = {
  SESSION_OWNER_CHANGED: 'SESSION_OWNER_CHANGED',
  COMMAND_EXPIRED: 'COMMAND_EXPIRED',
  CATALOG_REQUEST_PENDING: 'CATALOG_REQUEST_PENDING',
  PENDING_COMMAND_LIMIT: 'PENDING_COMMAND_LIMIT',
} as const;

/** Structured relay lifecycle error messages, shared across producer and clients. */
export const RELAY_ERROR_MESSAGES = {
  SESSION_OWNER_CHANGED: 'Session owner changed',
  COMMAND_EXPIRED: 'Command expired',
  CATALOG_REQUEST_PENDING: 'Model catalog request already pending',
  PENDING_COMMAND_LIMIT: 'Too many pending commands',
} as const;

/** Structured relay lifecycle error envelopes emitted by the relay. */
export const SESSION_OWNER_CHANGED_ERROR = {
  source: 'relay',
  code: RELAY_ERROR_CODES.SESSION_OWNER_CHANGED,
  message: RELAY_ERROR_MESSAGES.SESSION_OWNER_CHANGED,
} as const;

export const COMMAND_EXPIRED_ERROR = {
  source: 'relay',
  code: RELAY_ERROR_CODES.COMMAND_EXPIRED,
  message: RELAY_ERROR_MESSAGES.COMMAND_EXPIRED,
} as const;

export const CATALOG_REQUEST_PENDING_ERROR = {
  source: 'relay',
  code: RELAY_ERROR_CODES.CATALOG_REQUEST_PENDING,
  message: RELAY_ERROR_MESSAGES.CATALOG_REQUEST_PENDING,
} as const;

export const PENDING_COMMAND_LIMIT_ERROR = {
  source: 'relay',
  code: RELAY_ERROR_CODES.PENDING_COMMAND_LIMIT,
  message: RELAY_ERROR_MESSAGES.PENDING_COMMAND_LIMIT,
} as const;

export const VIEWER_KEEPALIVE_NONCE = 'keepalive';
export const VIEWER_PING_FRAME = JSON.stringify({ type: 'ping', nonce: VIEWER_KEEPALIVE_NONCE });
export const VIEWER_PONG_FRAME = JSON.stringify({ type: 'pong', nonce: VIEWER_KEEPALIVE_NONCE });

export const LIVE_RECONNECT_BOUNDS_MS = { min: 1000, max: 60_000 } as const;

export function clampLiveReconnectAfterMs(value: number): number {
  return Math.min(LIVE_RECONNECT_BOUNDS_MS.max, Math.max(LIVE_RECONNECT_BOUNDS_MS.min, value));
}

/** Maximum time a presence command waits before resolving unknown. */
export const PRESENCE_COMMAND_TIMEOUT_MS = 10_000;

/** Relay command lifecycle statuses shared by storage and clients. */
export const RELAY_COMMAND_STATUSES = ['queued', 'delivered', 'expired'] as const;
export type RelayCommandStatus = (typeof RELAY_COMMAND_STATUSES)[number];

/** Canonical session-sync error codes mapped to their HTTP status codes. */
export const SESSION_SYNC_ERROR_STATUS = {
  invalid_request: 400,
  blob_hash_mismatch: 400,
  creator_mismatch: 403,
  organization_access_denied: 403,
  not_found: 404,
  session_not_found: 404,
  blob_not_found: 404,
  source_conflict: 409,
  epoch_conflict: 409,
  producer_fenced: 409,
  session_type_conflict: 409,
  batch_conflict: 409,
  batch_superseded: 409,
  position_conflict: 409,
  blob_missing: 409,
  revision_changed: 409,
  upload_timeout: 408,
  request_timeout: 408,
  upload_in_progress: 409,
  session_deleted: 410,
  length_required: 411,
  request_too_large: 413,
  json_budget_exceeded: 413,
  storage_budget_exceeded: 413,
  tenant_budget_exceeded: 413,
  rate_limited: 429,
  tenant_unavailable: 503,
  service_overloaded: 503,
  internal_error: 500,
} as const;
export type SessionSyncErrorCode = keyof typeof SESSION_SYNC_ERROR_STATUS;
