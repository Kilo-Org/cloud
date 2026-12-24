import { TRPCError } from '@trpc/server';
import { UNCONFIRMED_INITIAL_ADMISSION_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { isDurableObjectRetryDeadline, withCallScope } from '@kilocode/worker-utils';
import type { SandboxSessionV2 } from '../control-plane/session/session-do.js';
import { logger } from '../logger.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';

export const INITIAL_ADMISSION_RPC_TIMEOUT_MS = 30_000;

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
  sidebarAdmission?: string,
  timeoutMs: number = INITIAL_ADMISSION_RPC_TIMEOUT_MS
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(Date.now() + timeoutMs)) {
    throw new RangeError('Initial admission RPC timeoutMs must be a positive finite number');
  }
  const deadlineAt = Date.now() + timeoutMs;
  const admit = () => admitOnce(getStub(), input, utsPrepareBearer, sidebarAdmission);
  try {
    if (signal?.aborted) signal.throwIfAborted();
    return await withCallScope({ deadlineAt, ...(signal === undefined ? {} : { signal }) }, admit);
  } catch (firstError) {
    const rejectedAt = Date.now();
    const cfKind = confirmedTransientCloudflareErrorKind(firstError);
    const fields = { event: 'initial_admission_rpc', cfKind };
    const cancelled = signal?.aborted === true;
    const timedOut = isDurableObjectRetryDeadline(firstError);
    if (cfKind === undefined || cancelled || timedOut) {
      const outcome = cancelled ? 'cancelled' : timedOut ? 'timed_out' : 'not_replayed';
      logger.withFields({ ...fields, outcome }).warn('Initial admission unconfirmed');
      throw unconfirmedAdmission(firstError);
    }

    const replay = await createDOReplayBudget(signal, deadlineAt).replay(admit, rejectedAt);
    const replayFields = { ...fields, addedWaitMs: replay.addedWaitMs };
    if (replay.outcome !== 'recovered') {
      logger
        .withFields({ ...replayFields, outcome: replay.outcome })
        .warn('Initial admission replay unconfirmed');
      throw unconfirmedAdmission(replay.cause ?? firstError);
    }

    if (replay.value.success) {
      logger
        .withFields({ ...replayFields, outcome: 'recovered' })
        .info('Initial admission replay confirmed');
      return replay.value;
    }
    // A replay rejection does not prove that the first attempt did not commit.
    logger
      .withFields({ ...replayFields, outcome: 'rejected', resultCode: replay.value.code })
      .warn('Initial admission replay unconfirmed');
    throw unconfirmedAdmission(firstError);
  }
}
