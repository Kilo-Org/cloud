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

export const VIEWER_KEEPALIVE_NONCE = 'keepalive';
export const VIEWER_PING_FRAME = JSON.stringify({ type: 'ping', nonce: VIEWER_KEEPALIVE_NONCE });
export const VIEWER_PONG_FRAME = JSON.stringify({ type: 'pong', nonce: VIEWER_KEEPALIVE_NONCE });

export const LIVE_RECONNECT_BOUNDS_MS = { min: 1000, max: 60_000 } as const;

export function clampLiveReconnectAfterMs(value: number): number {
  return Math.min(LIVE_RECONNECT_BOUNDS_MS.max, Math.max(LIVE_RECONNECT_BOUNDS_MS.min, value));
}
