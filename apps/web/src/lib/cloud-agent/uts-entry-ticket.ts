import 'server-only';
import { headers } from 'next/headers';
import {
  CLOUD_AGENT_STREAM_TICKET_AUDIENCE,
  CLOUD_AGENT_TERMINAL_TICKET_AUDIENCE,
  cloudAgentEntryTicketResource,
} from '@kilocode/uts-contracts';
import { existingBrowserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { TRPCError } from '@trpc/server';

/**
 * A browser request gets its stream and terminal tickets as UTS one-use tickets minted from its
 * live `kilo-web` browser session; a bearer caller is refused and mints at UTS itself.
 */

export type EntryTicketTarget =
  | { purpose: 'stream'; cloudAgentSessionId: string }
  | { purpose: 'terminal'; cloudAgentSessionId: string; ptyId: string };

/** `status` is the HTTP status the caller answers; 410 means "mint at UTS directly". */
export class EntryTicketRefusal extends Error {
  constructor(
    readonly status: 401 | 403 | 410 | 503,
    message: string,
    readonly retryAfterSeconds: number | null = null
  ) {
    super(message);
  }
}

const AUDIENCE = {
  stream: CLOUD_AGENT_STREAM_TICKET_AUDIENCE,
  terminal: CLOUD_AGENT_TERMINAL_TICKET_AUDIENCE,
} as const;

/**
 * The request's already-read authentication, when the caller has it. Passing it lets a terminal
 * create or refresh reuse the tRPC context's read instead of resolving the session a second time.
 */
export type EntryTicketAuth = {
  user: { id: string } | null;
  scopedUtsBrowserSession?: true;
  utsBrowserSession?: { handle: string };
};

/**
 * Mints one 60-second UTS ticket for exactly `target` from the request's live browser session.
 * The caller has already checked that `userId` may open the session (and, for `organizationId`,
 * that the session belongs to that organization). The session must belong to that same account:
 * UTS then checks the session is live and, for an organization, the membership and SSO rule, and
 * the Worker redeems the ticket once for the same target.
 */
export async function mintUtsEntryTicket(params: {
  headers: Headers;
  userId: string;
  organizationId?: string;
  target: EntryTicketTarget;
  /** The request's own authentication when the caller already read it; read here otherwise. */
  auth?: EntryTicketAuth;
}): Promise<{ ticket: string; expiresAt: number }> {
  if (params.headers.get('authorization') !== null) {
    throw new EntryTicketRefusal(410, 'use_uts_direct');
  }
  const auth =
    params.auth ?? (await getUserFromAuth({ adminOnly: false, requestHeaders: params.headers }));
  if (
    auth.user === null ||
    auth.user.id !== params.userId ||
    auth.scopedUtsBrowserSession !== true ||
    auth.utsBrowserSession === undefined
  ) {
    throw new EntryTicketRefusal(401, 'A live browser session is required');
  }
  const setup = existingBrowserSessionSetup();
  if (setup === null) throw new EntryTicketRefusal(503, 'Ticket issuance is unavailable');

  const { purpose } = params.target;
  const minted = await setup.client.mintAccountTicket(auth.utsBrowserSession.handle, {
    scope: `cloud-agent-next:${purpose}`,
    purpose,
    resource: AUDIENCE[purpose],
    resource_id: cloudAgentEntryTicketResource(params.target),
    ...(params.organizationId === undefined ? {} : { org: params.organizationId }),
  });
  if (minted.kind === 'ok') {
    return {
      ticket: minted.value.ticket,
      expiresAt: Math.floor(Date.now() / 1000) + minted.value.expires_in,
    };
  }
  if (minted.kind === 'invalid_session') {
    throw new EntryTicketRefusal(401, 'A live browser session is required');
  }
  if (minted.kind === 'retryable') {
    throw new EntryTicketRefusal(503, 'Ticket issuance is unavailable', minted.retryAfterSeconds);
  }
  if (minted.httpStatus === 403) {
    throw new EntryTicketRefusal(403, 'The account cannot act in this organization');
  }
  if (minted.httpStatus === 401) {
    throw new EntryTicketRefusal(401, 'A live browser session is required');
  }
  throw new EntryTicketRefusal(503, 'Ticket issuance is unavailable');
}

const TRPC_CODE = {
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  410: 'PRECONDITION_FAILED',
  503: 'SERVICE_UNAVAILABLE',
} as const;

/**
 * The ticket for one server-issued PTY of a session the caller already authorized. Every create
 * and refresh mints a fresh ticket for the same PTY; a UTS ticket never outlives the browser
 * session it was minted from.
 */
export async function mintTerminalTicket(params: {
  /** The request's headers; the current request's when the caller has none. */
  headers: Headers | undefined;
  userId: string;
  organizationId?: string;
  cloudAgentSessionId: string;
  ptyId: string;
  /** The request's authentication, so a create or refresh does not read it again. */
  auth?: EntryTicketAuth;
}): Promise<{ ticket: string; expiresAt: number }> {
  try {
    return await mintUtsEntryTicket({
      headers: params.headers ?? new Headers(await headers()),
      userId: params.userId,
      organizationId: params.organizationId,
      ...(params.auth === undefined ? {} : { auth: params.auth }),
      target: {
        purpose: 'terminal',
        cloudAgentSessionId: params.cloudAgentSessionId,
        ptyId: params.ptyId,
      },
    });
  } catch (error) {
    if (!(error instanceof EntryTicketRefusal)) throw error;
    throw new TRPCError({ code: TRPC_CODE[error.status], message: error.message });
  }
}
