import { encodeAuditBatch } from '@kilocode/sts-contracts';
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { identityStoreOutbox } from '../audit/outbox';
import { auditStreamName, relayShard, type RelayRunResult } from '../audit/relay';
import {
  classifyRelayFailure,
  nextRelayRun,
  type NextRelayRun,
  type RelayRunOutcome,
} from '../audit/relay-schedule';
import { withIdentityStore } from '../db/client';
import { readConfig, type Env, type UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { auditShardOfObjectId } from './stubs';

/**
 * The counts of failed runs and of idle runs in a row live in storage, not memory: the runtime
 * evicts an idle object between alarms, and the cron's minute call wakes it again, so a count in
 * memory would restart its backoff after every eviction. Steady state writes nothing; a failure
 * writes its count, an idle run writes its count until it reaches the longest delay, and the first
 * run that sends rows deletes both.
 */
const FAILED_RUNS_KEY = 'failed-runs';
const IDLE_RUNS_KEY = 'idle-runs';
const FailedRunsSchema = z.number().int().nonnegative();
const IdleRunsSchema = z.number().int().nonnegative();

type Phase =
  | { status: 'relaying'; shard: number; stream: string }
  | { status: 'refused'; reason: string };

function logOutcome(stream: string, outcome: RelayRunOutcome, next: NextRelayRun): void {
  if (outcome.kind === 'ran') {
    if (outcome.result.sent === 0) return;
    console.log(
      JSON.stringify({
        event: 'uts.audit_relay.sent',
        stream,
        rows: outcome.result.sent,
        status: outcome.result.status,
      })
    );
    return;
  }
  const { failure } = outcome;
  if (failure.kind === 'superseded') {
    console.warn(JSON.stringify({ event: 'uts.audit_relay.superseded', stream }));
    return;
  }
  console.error(
    JSON.stringify({
      event: 'uts.audit_relay.failed',
      stream,
      failure: failure.kind,
      reason: failure.reason,
      failedRuns: next.failedRuns,
      retryInMs: next.delayMs,
    })
  );
}

/**
 * The relay for one audit shard, named `<environment>:audit-relay:<0-7>`, in the `eu`
 * jurisdiction like every UTS object. Its alarm is the relay loop: a run every 5 seconds while it
 * sends rows, 10 and then 20 seconds after idle runs in a row, at once again after a run that
 * stopped at its read budget, and with backoff after a failure (`src/audit/relay-schedule.ts`). One
 * object owns each shard; the watermark's compare-and-set keeps a shard correct even if two runs
 * overlap across a deploy. It stores its counts of failed runs and of idle runs in a row; the
 * watermark lives in the identity store. A run whose read finds no eligible row asks whether a
 * committed row waits behind the oldest open transaction, and while one does the object keeps the
 * 5-second interval instead of backing off. It finds its shard by its id, not its name, so an alarm
 * that starts it without a name keeps the loop going. The cron (`src/scheduled.ts`) calls
 * `ensureStarted` every minute, which arms a missing alarm.
 */
export class UtsAuditRelayDO extends DurableObject<Env> {
  readonly #config: UtsConfig;
  readonly #phase: Phase;
  #alarmRunning = false;
  /** Counts `wake()` calls, so a run that overlapped one keeps its immediate follow-up. */
  #wakeSeq = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    const id = auditShardOfObjectId(env, this.#config, ctx.id);
    if (id.status === 'refused') {
      console.error(JSON.stringify({ event: 'uts.audit_relay.refused', reason: id.reason }));
      this.#phase = id;
    } else {
      this.#phase = {
        status: 'relaying',
        shard: id.index,
        stream: auditStreamName(this.#config.environment, id.index),
      };
    }
  }

  /** Arms the relay loop unless it runs already. `false` for a refused object. */
  async ensureStarted(): Promise<boolean> {
    if (this.#phase.status === 'refused') return false;
    // While the handler is running, getAlarm() returns null until it stores the next time.
    if (!this.#alarmRunning && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now());
    }
    return true;
  }

  /**
   * Arms a run at once and drops the idle backoff, for a caller that has just added audit rows.
   * The write path has no relay binding today, so nothing calls this yet and the longest idle
   * delay bounds a new row's wait (`RELAY_IDLE_DELAYS_MS`); a wake replayed over a run that found
   * nothing only restarts the backoff. A wake that lands while a run is already reading makes that
   * run schedule the next one at once instead of on its own delay.
   */
  async wake(): Promise<void> {
    if (this.#phase.status === 'refused') return;
    this.#wakeSeq += 1;
    const storage = this.ctx.storage;
    if ((await storage.get(IDLE_RUNS_KEY)) !== undefined) await storage.delete(IDLE_RUNS_KEY);
    await storage.setAlarm(Date.now());
  }

  override async alarm(): Promise<void> {
    const phase = this.#phase;
    if (phase.status === 'refused') return;
    const binding = identityStoreBinding(this.env);
    // The cron starts no relay without a bound identity store, so this only follows an unbind.
    if (binding.kind === 'unprovisioned') return;

    this.#alarmRunning = true;
    const wakeBefore = this.#wakeSeq;
    try {
      const storage = this.ctx.storage;
      const failedBefore = FailedRunsSchema.parse((await storage.get(FAILED_RUNS_KEY)) ?? 0);
      const idleBefore = IdleRunsSchema.parse((await storage.get(IDLE_RUNS_KEY)) ?? 0);
      let outcome: RelayRunOutcome;
      try {
        outcome = { kind: 'ran', result: await this.#run(phase, binding.connectionString) };
      } catch (error) {
        outcome = { kind: 'failed', failure: classifyRelayFailure(error) };
      }
      const next = nextRelayRun(outcome, failedBefore, idleBefore);
      // A wake that arrived while this run stood treats it as work: the next run starts at once
      // with no idle delay, even when this run's read found nothing.
      const scheduled =
        this.#wakeSeq === wakeBefore
          ? next
          : { delayMs: 0, failedRuns: next.failedRuns, idleRuns: 0 };
      const at = Date.now() + scheduled.delayMs;
      if (scheduled.failedRuns !== failedBefore || scheduled.idleRuns !== idleBefore) {
        await storage.transaction(async txn => {
          if (scheduled.failedRuns !== failedBefore) {
            if (scheduled.failedRuns === 0) await txn.delete(FAILED_RUNS_KEY);
            else await txn.put(FAILED_RUNS_KEY, scheduled.failedRuns);
          }
          if (scheduled.idleRuns !== idleBefore) {
            if (scheduled.idleRuns === 0) await txn.delete(IDLE_RUNS_KEY);
            else await txn.put(IDLE_RUNS_KEY, scheduled.idleRuns);
          }
          await txn.setAlarm(at);
        });
      } else {
        await storage.setAlarm(at);
      }
      logOutcome(phase.stream, outcome, scheduled);
    } finally {
      this.#alarmRunning = false;
    }
  }

  async #run(
    phase: Extract<Phase, { status: 'relaying' }>,
    connectionString: string
  ): Promise<RelayRunResult> {
    const queue = this.env.AUDIT_QUEUE;
    return await withIdentityStore(connectionString, this.ctx, store =>
      relayShard({
        outbox: identityStoreOutbox(store),
        shard: phase.shard,
        stream: phase.stream,
        send: async batch => {
          await queue.send(await encodeAuditBatch(batch), { contentType: 'bytes' });
        },
      })
    );
  }
}
