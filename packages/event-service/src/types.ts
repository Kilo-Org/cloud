import type { z } from 'zod';
import type {
  contextSubscribeMessageSchema,
  contextUnsubscribeMessageSchema,
  ackMessageSchema,
  clientMessageSchema,
  errorMessageSchema,
  eventMessageSchema,
  serverMessageSchema,
  connectTicketQuerySchema,
  connectTicketResponseSchema,
} from './schemas';

// ── Client → Server ────────────────────────────────────────────────

export type ContextSubscribeMessage = z.infer<typeof contextSubscribeMessageSchema>;
export type ContextUnsubscribeMessage = z.infer<typeof contextUnsubscribeMessageSchema>;
export type AckMessage = z.infer<typeof ackMessageSchema>;
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ── Server → Client ────────────────────────────────────────────────

export type EventMessage = z.infer<typeof eventMessageSchema>;
export type ErrorMessage = z.infer<typeof errorMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;

// ── HTTP Requests ──────────────────────────────────────────────────

export type ConnectTicketQuery = z.infer<typeof connectTicketQuerySchema>;

// ── HTTP Responses ─────────────────────────────────────────────────

export type ConnectTicketResponse = z.infer<typeof connectTicketResponseSchema>;

// ── Config ─────────────────────────────────────────────────────────

export type UnauthorizedRecoveryDecision = 'retry' | 'stop';

export type EventServiceConfig = {
  url: string;
  getToken: () => Promise<string>;
  /**
   * Called when the `POST /connect-ticket` request is rejected with 401 or 403.
   * Browsers do not expose the HTTP status of a failed WebSocket handshake, so
   * pre-open socket errors are treated as generic reconnectable failures and
   * never invoke this handler.
   *
   * Return `'retry'` (or nothing) after clearing cached token state to let the
   * client reconnect once with a fresh token, or `'stop'` to permanently stop
   * reconnecting. Recovery is one-shot per connect() cycle: if the next ticket
   * request is also rejected, the client stops reconnecting without calling
   * this handler again. The counter resets when a WebSocket opens or on a new
   * connect() call.
   *
   * Without this handler a refused connection ticket stops the client from
   * reconnecting, because the client cannot refresh the credential itself.
   */
  onUnauthorized?: () =>
    | void
    | UnauthorizedRecoveryDecision
    | Promise<void | UnauthorizedRecoveryDecision>;
};
