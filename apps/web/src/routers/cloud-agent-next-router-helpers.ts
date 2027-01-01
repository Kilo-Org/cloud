import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { mintTerminalTicket, type EntryTicketAuth } from '@/lib/cloud-agent/uts-entry-ticket';
import { rethrowCloudAgentError } from '@/lib/cloud-agent-next/cloud-agent-client';
import {
  WORKER_CALL_REPLAY_DEADLINE_MS,
  type WorkerCallBudget,
} from '@/lib/cloud-agent-next/worker-call-scope';
import {
  controlPlaneReadBudgetMs,
  withControlPlaneReadBudget,
  type ControlPlaneReadClock,
} from '@/lib/control-plane-read-budget';
import {
  readCloudAgentErrorFields,
  WORKER_SESSION_NOT_FOUND_MESSAGE,
} from '@kilocode/app-shared/cloud-agent-error';
import { CLOUD_AGENT_READ_ERRORS, passiveSessionReadTrpcError } from '@/lib/session-trpc-errors';

export function buildTerminalUrl(params: {
  cloudAgentSessionId: string;
  ptyId: string;
  ticket: string;
}): string {
  const search = new URLSearchParams({
    cloudAgentSessionId: params.cloudAgentSessionId,
    ptyId: params.ptyId,
    ticket: params.ticket,
  });
  return `/terminal?${search.toString()}`;
}

export async function createTerminalTicket(params: {
  headers: Headers | undefined;
  userId: string;
  organizationId?: string;
  cloudAgentSessionId: string;
  ptyId: string;
  auth?: EntryTicketAuth;
}) {
  const signed = await mintTerminalTicket(params);

  return {
    wsUrl: buildTerminalUrl({
      cloudAgentSessionId: params.cloudAgentSessionId,
      ptyId: params.ptyId,
      ticket: signed.ticket,
    }),
    ticket: signed.ticket,
    expiresAt: signed.expiresAt,
  };
}

/**
 * Maps one hosted workspace Worker failure onto the tRPC answer clients
 * already retry, preserving the Worker's not-found and refusal codes.
 */
export function rethrowHostedWorkspaceError(error: unknown): never {
  if (error instanceof TRPCClientError) {
    const { code, httpStatus } = readCloudAgentErrorFields(error);
    if (code === 'SERVICE_UNAVAILABLE' || httpStatus === 503) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: CLOUD_AGENT_READ_ERRORS.hostedWorkspaceData,
        cause: error,
      });
    }
  }
  rethrowCloudAgentError(error);
}

/**
 * Reads one passive session inventory inside the control-plane read budget,
 * applying the shared deadline and passive-session error mapping.
 */
export async function readPassiveSessionInventory<TResult>(params: {
  ctx: ControlPlaneReadClock;
  ingressAt: number;
  signal: AbortSignal | undefined;
  read: (options: WorkerCallBudget) => Promise<TResult>;
  mapError?: (error: unknown) => TRPCError | undefined;
}): Promise<TResult> {
  const readBudgetMs = controlPlaneReadBudgetMs(params.ctx);
  const readStartedAt = performance.now();
  try {
    return await withControlPlaneReadBudget({
      clock: params.ctx,
      message: CLOUD_AGENT_READ_ERRORS.sessionState,
      read: () =>
        params.read({
          signal: params.signal,
          ...(readBudgetMs === null
            ? { replayDeadlineAt: params.ingressAt + WORKER_CALL_REPLAY_DEADLINE_MS }
            : { deadlineAt: Date.now() + readBudgetMs }),
        }),
    });
  } catch (error) {
    const messages = {
      notFound: WORKER_SESSION_NOT_FOUND_MESSAGE,
      unavailable: CLOUD_AGENT_READ_ERRORS.sessionState,
    };
    throw (
      params.mapError?.(error) ??
      passiveSessionReadTrpcError(error, messages, {
        path: params.ctx.trpcPath,
        startedAt: readStartedAt,
      }) ??
      error
    );
  }
}
