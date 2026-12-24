import { TRPCError } from '@trpc/server';
import { UNCONFIRMED_INITIAL_ADMISSION_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { withCallScope } from '@kilocode/worker-utils';
import type { SandboxSessionV2 } from '../control-plane/session/session-do.js';
import { logger } from '../logger.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';

type AdmissionStub = Pick<SandboxSessionV2, 'createSessionWithInitialAdmission'>;
type AdmissionInput = Parameters<AdmissionStub['createSessionWithInitialAdmission']>[0];

export const INITIAL_ADMISSION_RPC_TIMEOUT_MS = 30_000;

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
  timeoutMs = INITIAL_ADMISSION_RPC_TIMEOUT_MS
) {
  const deadlineAt = Date.now() + timeoutMs;
  const admit = () => admitOnce(getStub(), input, utsPrepareBearer, sidebarAdmission);
  try {
    return await withCallScope({ deadlineAt, ...(signal === undefined ? {} : { signal }) }, () =>
      admit()
    );
  } catch (firstError) {
    const rejectedAt = Date.now();
    if (signal?.aborted || rejectedAt >= deadlineAt) {
      const outcome = signal?.aborted ? 'cancelled' : 'timed_out';
      logger
        .withFields({ event: 'initial_admission_rpc', cfKind: undefined, outcome })
        .warn('Initial admission unconfirmed');
      throw unconfirmedAdmission(firstError);
    }
    const cfKind = confirmedTransientCloudflareErrorKind(firstError);
    const fields = { event: 'initial_admission_rpc', cfKind };
    if (cfKind === undefined) {
      logger
        .withFields({ ...fields, outcome: 'not_replayed' })
        .warn('Initial admission unconfirmed');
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
