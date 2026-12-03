import { TRPCError } from '@trpc/server';
import { UNCONFIRMED_INITIAL_ADMISSION_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import type { SandboxSessionV2 } from '../control-plane/session/session-do.js';
import { logger } from '../logger.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import { withDORetry } from '../utils/do-retry.js';

const ADDED_WAIT_BUDGET_MS = 500;
const TIMER_DISPATCH_RESERVE_MS = 25;
type AdmissionStub = Pick<SandboxSessionV2, 'createSessionWithInitialAdmission'>;
type AdmissionInput = Parameters<AdmissionStub['createSessionWithInitialAdmission']>[0];

function unconfirmedAdmission(cause: unknown): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: UNCONFIRMED_INITIAL_ADMISSION_MESSAGE,
    cause: { error: 'SERVICE_UNAVAILABLE', retryable: false, cause },
  });
}

/** One admission call; a UTS prepare grant and a sidebar admission ride beside the grouped input. */
function admitOnce(
  stub: AdmissionStub,
  input: AdmissionInput,
  utsPrepareBearer?: string,
  sidebarAdmission?: string
) {
  return utsPrepareBearer === undefined && sidebarAdmission === undefined
    ? stub.createSessionWithInitialAdmission(input)
    : stub.createSessionWithInitialAdmission(input, utsPrepareBearer, sidebarAdmission);
}

export async function createWithInitialAdmissionReplay(
  getStub: () => AdmissionStub,
  input: AdmissionInput,
  signal?: AbortSignal,
  utsPrepareBearer?: string,
  sidebarAdmission?: string
) {
  try {
    return await admitOnce(getStub(), input, utsPrepareBearer, sidebarAdmission);
  } catch (firstError) {
    const rejectedAt = Date.now();
    const cfKind = confirmedTransientCloudflareErrorKind(firstError);
    const fields = { event: 'initial_admission_rpc', cfKind };
    if (cfKind === undefined || signal?.aborted) {
      logger
        .withFields({ ...fields, outcome: 'not_replayed' })
        .warn('Initial admission unconfirmed');
      throw unconfirmedAdmission(firstError);
    }

    const deadlineAt = rejectedAt + ADDED_WAIT_BUDGET_MS - TIMER_DISPATCH_RESERVE_MS;
    let replay: Awaited<ReturnType<AdmissionStub['createSessionWithInitialAdmission']>>;
    try {
      replay = await withDORetry(
        getStub,
        async stub => {
          await new Promise(resolve => setTimeout(resolve, 25 + Math.random() * 75));
          signal?.throwIfAborted();
          if (Date.now() >= deadlineAt)
            throw new Error('Initial admission replay deadline exceeded');
          try {
            return await admitOnce(stub, input, utsPrepareBearer, sidebarAdmission);
          } catch (cause) {
            throw new Error('Initial admission replay RPC failed', { cause });
          }
        },
        'createSessionWithInitialAdmission replay',
        { maxAttempts: 1, baseBackoffMs: 0, maxBackoffMs: 0, scope: { deadlineAt, signal } }
      );
    } catch (cause) {
      const outcome = signal?.aborted
        ? 'cancelled'
        : Date.now() >= deadlineAt
          ? 'timed_out'
          : 'failed';
      logger
        .withFields({ ...fields, outcome, addedWaitMs: Date.now() - rejectedAt })
        .warn('Initial admission replay unconfirmed');
      throw unconfirmedAdmission(cause);
    }

    const replayFields = { ...fields, addedWaitMs: Date.now() - rejectedAt };
    if (replay.success) {
      logger
        .withFields({ ...replayFields, outcome: 'recovered' })
        .info('Initial admission replay confirmed');
      return replay;
    }
    // A replay rejection does not prove that the first attempt did not commit.
    logger
      .withFields({ ...replayFields, outcome: 'rejected', resultCode: replay.code })
      .warn('Initial admission replay unconfirmed');
    throw unconfirmedAdmission(firstError);
  }
}
