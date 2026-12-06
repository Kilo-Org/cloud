import { TRPCError } from '@trpc/server';
import { WRAPPER_SOCKET_LOSS_ERROR_CODE } from '@kilocode/app-shared/cloud-agent-error';
import type { ZodType } from 'zod';
import {
  classifyWrapperSocketLoss,
  WRAPPER_REQUEST_TIMED_OUT,
} from '../../control-plane/sandbox/wrapper-control-errors.js';
import { logger } from '../../logger.js';
import { getSandboxSessionStub, type SessionStub } from '../../sandbox-session/session-stub.js';
import type {
  ControlPlaneControlResult,
  ControlPlaneRequestError,
} from '../../shared/control-plane-protocol.js';
import type { TRPCContext } from '../../types.js';
import { withDORetry } from '../../utils/do-retry.js';

const operations = {
  getAgentBoard: 'session.board',
  getBackgroundActivity: 'session.background',
} as const;
type Procedure = keyof typeof operations;
const PASSIVE_READ_REPLAY_DELAY_MS = 300;

function failureClass(error: ControlPlaneRequestError) {
  switch (error.code) {
    case 'not_ready':
      return error.message === WRAPPER_REQUEST_TIMED_OUT ? 'wrapper_timeout' : 'not_ready';
    case 'busy':
    case 'native_failed':
    case 'timeout':
    case 'too_large':
    case 'unsupported':
      return error.code;
    default:
      return 'other';
  }
}

export async function readPassiveSession<T>(
  ctx: TRPCContext,
  sessionId: string,
  procedure: Procedure,
  schema: ZodType<T>,
  messages: { unavailable: string; temporarilyUnavailable: string }
): Promise<T | null> {
  const request = () =>
    withDORetry<SessionStub, ControlPlaneControlResult>(
      () => getSandboxSessionStub(ctx.env, ctx.userId, sessionId),
      stub => stub.kiloRequest({ name: operations[procedure] }),
      procedure
    );
  let lossClass: ReturnType<typeof classifyWrapperSocketLoss>;
  function logRetry(
    outcome: 'recovered' | 'offline' | 'unsupported' | 'socket_loss' | 'failed' | 'rpc_error'
  ) {
    if (lossClass !== undefined) {
      logger.withFields({ procedure, lossClass, outcome }).info('passive_read_transport_retry');
    }
  }

  let result: ControlPlaneControlResult;
  try {
    result = await request();
    lossClass = result.ok ? undefined : classifyWrapperSocketLoss(result.error);
    if (lossClass !== undefined) {
      await new Promise<void>(resolve => setTimeout(resolve, PASSIVE_READ_REPLAY_DELAY_MS));
      result = await request();
    }
  } catch {
    logRetry('rpc_error');
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: messages.temporarilyUnavailable });
  }

  let reason: ReturnType<typeof failureClass> | 'invalid_data';
  if (result.ok) {
    const parsed = schema.safeParse(result.result);
    if (parsed.success) {
      logRetry('recovered');
      return parsed.data;
    }
    reason = 'invalid_data';
  } else {
    if (classifyWrapperSocketLoss(result.error) !== undefined) {
      logRetry('socket_loss');
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: messages.temporarilyUnavailable,
        // Name the one expected retryable outcome on the wire, so the web Sentry
        // initializer can drop it without hiding a thrown DO RPC failure, which
        // keeps the same code and message but has no cause.
        cause: { error: WRAPPER_SOCKET_LOSS_ERROR_CODE, retryable: true },
      });
    }
    if (result.error.code === 'runtime_offline') {
      logRetry('offline');
      return null;
    }
    // The caller is already authorized, so `not_found` means this Session DO
    // has no registration (deleted or never registered): there is no runtime
    // to read. Answer an empty read like an offline runtime instead of an
    // error the user cannot act on.
    if (result.error.code === 'not_found') {
      logger.withFields({ procedure, code: 'not_found' }).info('passive_read_session_absent');
      return null;
    }
    if (procedure === 'getAgentBoard' && result.error.code === 'unsupported') {
      logRetry('unsupported');
      return null;
    }
    reason = failureClass(result.error);
  }

  logRetry('failed');
  logger.withFields({ procedure, failureClass: reason }).warn('passive_read_precondition_failed');
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message: messages.unavailable });
}
