import { withDORetry } from '@kilocode/worker-utils';
import { checkpointHour, checkpointKey, createHourlyCheckpoint } from './checkpoint';
import {
  getVerifierDOStub,
  type CheckpointPage,
  type StartPassResult,
  type VerifierDO,
  type VerifyPassKind,
} from './dos/VerifierDO';
import type { Env } from './env';
import { NEXT_STEP_CHECKPOINT, pageOperator } from './page';
import { errorName } from './relay/error-name';
import { CRONS } from './schedule';

export async function handleScheduled(controller: ScheduledController, env: Env): Promise<void> {
  switch (controller.cron) {
    case CRONS.hourlyCheckpoint: {
      // The hour key is immutable: a failed hour stays missing, and a retry in the same hour can
      // only write that key if its content is unchanged. Nothing backfills a missed hour.
      const hourKey = checkpointKey(checkpointHour(new Date(controller.scheduledTime)));
      try {
        const result = await createHourlyCheckpoint(env, controller.scheduledTime);
        console.log(JSON.stringify({ event: 'audit_relay.checkpoint', ...result }));
        // A fresh checkpoint re-arms the failure episode so a later new miss pages again. A stale
        // success is ignored by the verifier's outcome order, so this never clears newer state.
        try {
          await withDORetry<DurableObjectStub<VerifierDO>, void>(
            () => getVerifierDOStub(env),
            stub => stub.noteCheckpointSuccess(controller.scheduledTime),
            'noteCheckpointSuccess'
          );
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'audit_relay.checkpoint_episode_failed',
              error: errorName(error),
            })
          );
        }
      } catch (error) {
        // A checkpoint that silently stops is the failure verification cannot see on its own. The
        // verifier admits the run: the first miss pages with the next step, repeats stay quiet.
        console.error(
          JSON.stringify({ event: 'audit_relay.checkpoint_failed', error: errorName(error) })
        );
        try {
          // The verifier claims the run's one page before any external I/O; the post happens here,
          // and only the matching token may record its result, so a newer success always wins over
          // a late answer.
          const admission = await withDORetry<
            DurableObjectStub<VerifierDO>,
            { page: CheckpointPage | null }
          >(
            () => getVerifierDOStub(env),
            stub =>
              stub.noteCheckpointFailure({
                hourKey,
                error: errorName(error),
                at: controller.scheduledTime,
              }),
            'noteCheckpointFailure'
          );
          const page = admission.page;
          let paged = false;
          if (page !== null) {
            paged = await pageOperator(env, page.message, NEXT_STEP_CHECKPOINT, {
              anchor: 'on-call-runbook-verification',
            });
            try {
              await withDORetry<DurableObjectStub<VerifierDO>, void>(
                () => getVerifierDOStub(env),
                stub => stub.finalizeCheckpointPage({ token: page.token, delivered: paged }),
                'finalizeCheckpointPage'
              );
            } catch (finalizeError) {
              console.error(
                JSON.stringify({
                  event: 'audit_relay.checkpoint_episode_failed',
                  error: errorName(finalizeError),
                })
              );
            }
          }
          console.log(
            JSON.stringify({
              event: 'audit_relay.checkpoint_failure_admitted',
              hourKey,
              paged,
            })
          );
        } catch (episodeError) {
          console.error(
            JSON.stringify({
              event: 'audit_relay.checkpoint_episode_failed',
              error: errorName(episodeError),
            })
          );
        }
        throw error;
      }
      return;
    }
    case CRONS.dailyVerification:
      await startVerification(env, 'daily');
      return;
    case CRONS.monthlyVerification:
      await startVerification(env, 'full');
      return;
    default:
      console.error(JSON.stringify({ event: 'audit_relay.unknown_cron', cron: controller.cron }));
  }
}

/** Starts a pass; the verifier then walks it in alarm-driven slices and pages on a failure. */
async function startVerification(env: Env, kind: VerifyPassKind): Promise<void> {
  const result = await withDORetry<DurableObjectStub<VerifierDO>, StartPassResult>(
    () => getVerifierDOStub(env),
    stub => stub.startPass(kind),
    'startPass'
  );
  console.log(JSON.stringify({ event: 'audit_relay.verification_start', ...result }));
}
