import { TRPCError } from '@trpc/server';
import { UNCONFIRMED_INITIAL_ADMISSION_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { withCallScope } from '@kilocode/worker-utils';
import type { SandboxSessionV2 } from '../control-plane/session/session-do.js';
import { logger } from '../logger.js';
import { confirmedTransientCloudflareErrorKind } from '../shared/sentry.js';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';
import { currentCallbackTraceContext } from '../trace.js';

// The first call is the only mutating attempt a caller may make before it has
// an answer. Bound both the wait and the abort race so a stalled object cannot
// hold the caller forever while a late commit stays reconcilable.
const INITIAL_ADMISSION_CALL_DEADLINE_MS = 30_000;
// Full session creation persists the registration and admits the initial turn,
// so its replay needs a wider bounded window than fast reads and sends.
const INITIAL_ADMISSION_REPLAY_BUDGET_MS = 2_000;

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
  prepareGrant?: string,
  sidebarAdmission?: string
) {
  const traceContext = currentCallbackTraceContext();
  return prepareGrant === undefined && sidebarAdmission === undefined && traceContext === undefined
    ? stub.createSessionWithInitialAdmission(input)
    : stub.createSessionWithInitialAdmission(input, prepareGrant, sidebarAdmission, traceContext);
}

export async function createWithInitialAdmissionReplay(
  getStub: () => AdmissionStub,
  input: AdmissionInput,
  signal?: AbortSignal,
  utsPrepareBearer?: string,
  sidebarAdmission?: string
) {
  const admit = () => admitOnce(getStub(), input, utsPrepareBearer, sidebarAdmission);
  try {
    return await withCallScope(
      {
        deadlineAt: Date.now() + INITIAL_ADMISSION_CALL_DEADLINE_MS,
        ...(signal === undefined ? {} : { signal }),
      },
      () => admit()
    );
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

    const replay = await createDOReplayBudget(
      signal,
      Infinity,
      INITIAL_ADMISSION_REPLAY_BUDGET_MS
    ).replay(admit, rejectedAt);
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
