import { utsSocketLivenessSchema } from '@kilocode/uts-contracts';
import {
  PREVIEW_TUNNEL_WS_MESSAGE_MAX_BYTES,
  isPreviewTunnelWebSocketId,
  type PreviewTunnelFrame,
} from '../shared/preview-tunnel-protocol.js';
import {
  utsSocketLiveness,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
} from '../uts-socket-revocation.js';

/**
 * Socket tags and attachments of the `PreviewTunnel` Durable Object. They are
 * the only state that survives hibernation: the tunnel socket has the tag
 * `tunnel`, and a browser socket has `browser` and `ws:<stream id>`. Both keep
 * the sequence number of their tunnel in the attachment.
 */
export const TUNNEL_TAG = 'tunnel';
export const BROWSER_TAG = 'browser';
const STREAM_TAG_PREFIX = 'ws:';

export function streamTag(id: number): string {
  return `${STREAM_TAG_PREFIX}${id}`;
}

export function browserStreamId(tags: readonly string[]): number | null {
  const tag = tags.find(candidate => candidate.startsWith(STREAM_TAG_PREFIX));
  if (tag === undefined) return null;
  const id = Number(tag.slice(STREAM_TAG_PREFIX.length));
  return Number.isInteger(id) && isPreviewTunnelWebSocketId(id) ? id : null;
}

export type BrowserSocketAttachment = {
  tunnelSeq: number;
  expiresAtMs: number | undefined;
  uts: UtsSocketLivenessState;
};

export type BrowserAttachmentState =
  | { valid: true; attachment: BrowserSocketAttachment }
  | { valid: false; tunnelSeq: number | null };

const UTS_LIVENESS_FIELDS = [
  'utsSid',
  'utsSub',
  'utsIssuedAt',
  'utsExpiresAt',
  'utsKid',
  'utsOrg',
  'utsAuthorizedAt',
  'utsRevocationCheckedAt',
] as const;

function readBrowserUts(attachment: Record<string, unknown>): UtsSocketLivenessState | null {
  if (!UTS_LIVENESS_FIELDS.some(field => attachment[field] !== undefined)) return {};
  const parsed = utsSocketLivenessSchema.safeParse(attachment);
  if (!parsed.success) return null;
  const uts = parsed.data;
  if (uts.utsSid === undefined || uts.utsSub === undefined || uts.utsIssuedAt === undefined)
    return null;
  return uts;
}

/** Single writer for browser socket attachments; returns the persisted shape. */
export function writeBrowserAttachment(
  socket: WebSocket,
  attachment: BrowserSocketAttachment
): BrowserSocketAttachment {
  socket.serializeAttachment({
    tunnelSeq: attachment.tunnelSeq,
    expiresAtMs: attachment.expiresAtMs,
    ...attachment.uts,
  });
  return attachment;
}

export function writeTunnelSeq(
  socket: WebSocket,
  tunnelSeq: number,
  expiresAtMs?: number,
  parent: UtsSocketRecord | null = null
): BrowserSocketAttachment {
  return writeBrowserAttachment(socket, {
    tunnelSeq,
    expiresAtMs,
    uts: utsSocketLiveness(parent),
  });
}

/** Reads and validates a socket attachment once, for wake restoration and accept. */
export function readBrowserAttachmentState(socket: WebSocket): BrowserAttachmentState {
  const value: unknown = socket.deserializeAttachment();
  if (typeof value !== 'object' || value === null) return { valid: false, tunnelSeq: null };
  const attachment = value as Record<string, unknown>;
  const seq = attachment.tunnelSeq;
  if (typeof seq !== 'number' || !Number.isInteger(seq)) return { valid: false, tunnelSeq: null };
  let expiresAtMs: number | undefined;
  const rawExpiry = attachment.expiresAtMs;
  if (rawExpiry !== undefined) {
    if (typeof rawExpiry !== 'number' || !Number.isSafeInteger(rawExpiry))
      return { valid: false, tunnelSeq: seq };
    expiresAtMs = rawExpiry;
  }
  const uts = readBrowserUts(attachment);
  if (uts === null) return { valid: false, tunnelSeq: seq };
  return { valid: true, attachment: { tunnelSeq: seq, expiresAtMs, uts } };
}

export function readBrowserAttachment(socket: WebSocket): BrowserSocketAttachment | null {
  const state = readBrowserAttachmentState(socket);
  return state.valid ? state.attachment : null;
}

export function readTunnelSeq(socket: WebSocket): number | null {
  return readBrowserAttachment(socket)?.tunnelSeq ?? null;
}

function textOverBound(text: string): boolean {
  // Each UTF-16 unit is at most 3 UTF-8 bytes, so a short text needs no encode.
  if (text.length * 3 <= PREVIEW_TUNNEL_WS_MESSAGE_MAX_BYTES) return false;
  return new TextEncoder().encode(text).byteLength > PREVIEW_TUNNEL_WS_MESSAGE_MAX_BYTES;
}

/** The tunnel frame for one browser message, or null when it is over the message bound. */
export function browserMessageFrame(
  stream: number,
  message: string | ArrayBuffer
): PreviewTunnelFrame | null {
  if (typeof message === 'string') {
    return textOverBound(message) ? null : { type: 'ws_text', stream, text: message };
  }
  return message.byteLength > PREVIEW_TUNNEL_WS_MESSAGE_MAX_BYTES
    ? null
    : { type: 'ws_binary', stream, bytes: new Uint8Array(message) };
}

export function offeredProtocols(header: string | null): string[] {
  if (header === null) return [];
  return header
    .split(',')
    .map(protocol => protocol.trim())
    .filter(protocol => protocol.length > 0);
}
