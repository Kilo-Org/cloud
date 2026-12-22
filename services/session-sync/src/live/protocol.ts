import {
  encodeLiveEnvelope,
  LIVE_RECONNECT_BOUNDS_MS,
  LIVE_TICKET_SUBPROTOCOL_PREFIX,
  type LiveEnvelope,
  type LiveEnvelopeHeader,
} from '@kilocode/session-ingest-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';

import type { Env } from '../env';

export type { LiveEnvelope };

export const LIVE_LIMITS = {
  messageBytes: 65_536,
  ringBytes: 1_048_576,
  ringMs: 30_000,
  viewers: 100,
  mailboxDefaultMs: 15 * 60_000,
  mailboxMaxMs: 24 * 60 * 60_000,
  mailboxItems: 1000,
  mailboxBytes: 10 * 1_048_576,
  heartbeatMs: 30_000,
  staleMs: 90_000,
  rates: { runner: 6000, controller: 120, viewer: 120 },
} as const;

/** Each connection gets its own delay; clients must not reconnect before it. */
export function reconnectHint(): number {
  const { min, max } = LIVE_RECONNECT_BOUNDS_MS;
  return min + Math.floor(Math.random() * (max - min + 1));
}

/** Browser/RN authentication uses a subprotocol, never a Logpush-visible URL. */
export function socketProtocol(request: Request): string | undefined {
  const header = request.headers.get('sec-websocket-protocol');
  if (!header || header.length > 8192) return undefined;
  const protocols = header
    .split(',')
    .map(value => value.trim())
    .filter(value => value.startsWith(LIVE_TICKET_SUBPROTOCOL_PREFIX));
  if (protocols.length !== 1) return undefined;
  const selected = protocols[0];
  return selected && /^[A-Za-z0-9_.-]+$/.test(selected) ? selected : undefined;
}

/** Reject ordinary HTTP before opening or consuming any socket credential. */
export function requireWebSocketUpgrade(request: Request): Response | undefined {
  if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') return undefined;
  return Response.json(
    { error: { code: 'upgrade_required', message: 'Expected a WebSocket upgrade' } },
    { status: 426, headers: { 'cache-control': 'no-store' } }
  );
}

export function socketTicket(request: Request): string | undefined {
  if (new URL(request.url).searchParams.has('ticket')) return undefined;
  const authorization = request.headers.get('authorization');
  if (authorization !== null) return extractBearerToken(authorization) ?? undefined;
  return socketProtocol(request)?.slice(LIVE_TICKET_SUBPROTOCOL_PREFIX.length);
}

function sendText(ws: WebSocket, text: () => string): boolean {
  try {
    ws.send(text());
    return true;
  } catch {
    try {
      ws.close(1011, 'Transport unavailable');
    } catch {
      // A peer that already disconnected needs no further cleanup here.
    }
    return false;
  }
}

export function sendEnvelope(ws: WebSocket, header: LiveEnvelopeHeader, body: unknown): boolean {
  return sendText(ws, () => encodeLiveEnvelope(header, body));
}

export function send(ws: WebSocket, value: unknown): boolean {
  return sendText(ws, () => JSON.stringify(value));
}

export function liveMetric(
  env: Pick<Env, 'SESSION_SYNC_METRICS'>,
  point: {
    route: string;
    role: string;
    reason?: string;
    bytes?: number;
    fanout?: number;
    latencyMs?: number;
  }
): void {
  try {
    env.SESSION_SYNC_METRICS?.writeDataPoint({
      indexes: [point.route],
      blobs: [point.route, point.role, point.reason ?? ''],
      doubles: [point.bytes ?? 0, point.fanout ?? 0, point.latencyMs ?? 0],
    });
  } catch {
    console.error('Session sync live metrics failed');
  }
}
