import { encodePrevalidatedAuditBatchJson } from '@kilocode/sts-contracts';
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
import { isStalePastAlarm } from './alarm';
import { auditShardOfObjectId } from './stubs';

/**
 * The counts of failed runs and of idle runs in a row live in storage and are cached in memory
 * after one batched cold-start load: the runtime evicts an idle object between alarms, and the
 * cron's minute call wakes it again, so a count held only in memory would restart its backoff
 * after every eviction. Steady state writes nothing; a failure writes its count, an idle run
 * writes its count until it reaches the longest delay, and the first run that sends rows deletes
 * both.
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
  /** Cached run counts; `undefined` until the first batched cold-start load. */
  #failedRuns: number | undefined;
  #idleRuns: number | undefined;
  /** The next alarm this instance armed or confirmed; `null` when none is known. */
  #alarmAt: number | null = null;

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
    try {
      if (this.#alarmAt !== null && this.#alarmAt > Date.now()) return true;
      // While the handler is running, getAlarm() returns null until it stores the next time.
      if (!this.#alarmRunning) {
        const now = Date.now();
        const alarmAt = await this.ctx.storage.getAlarm();
        if (alarmAt === null || isStalePastAlarm(alarmAt, now)) {
          await this.ctx.storage.setAlarm(now);
          this.#alarmAt = now;
        } else {
          this.#alarmAt = alarmAt;
        }
      }
    } catch (error) {
      this.#alarmAt = null;
      throw error;
    }
    return true;
  }

  override async alarm(): Promise<void> {
    this.#alarmAt = null;
    const phase = this.#phase;
    if (phase.status === 'refused') return;
    const binding = identityStoreBinding(this.env);
    // The cron starts no relay without a bound identity store, so this only follows an unbind.
    if (binding.kind === 'unprovisioned') return;

    this.#alarmRunning = true;
    try {
      const storage = this.ctx.storage;
      let failedBefore = this.#failedRuns;
      let idleBefore = this.#idleRuns;
      if (failedBefore === undefined || idleBefore === undefined) {
        const stored = await storage.get([FAILED_RUNS_KEY, IDLE_RUNS_KEY]);
        failedBefore = FailedRunsSchema.parse(stored.get(FAILED_RUNS_KEY) ?? 0);
        idleBefore = IdleRunsSchema.parse(stored.get(IDLE_RUNS_KEY) ?? 0);
        this.#failedRuns = failedBefore;
        this.#idleRuns = idleBefore;
      }
      let outcome: RelayRunOutcome;
      try {
        outcome = { kind: 'ran', result: await this.#run(phase, binding.connectionString) };
      } catch (error) {
        outcome = { kind: 'failed', failure: classifyRelayFailure(error) };
      }
      const next = nextRelayRun(outcome, failedBefore, idleBefore);
      const at = Date.now() + next.delayMs;
      if (next.failedRuns !== failedBefore || next.idleRuns !== idleBefore) {
        await storage.transaction(async txn => {
          if (next.failedRuns !== failedBefore) {
            if (next.failedRuns === 0) await txn.delete(FAILED_RUNS_KEY);
            else await txn.put(FAILED_RUNS_KEY, next.failedRuns);
          }
          if (next.idleRuns !== idleBefore) {
            if (next.idleRuns === 0) await txn.delete(IDLE_RUNS_KEY);
            else await txn.put(IDLE_RUNS_KEY, next.idleRuns);
          }
          await txn.setAlarm(at);
        });
      } else {
        await storage.setAlarm(at);
      }
      this.#failedRuns = next.failedRuns;
      this.#idleRuns = next.idleRuns;
      this.#alarmAt = at;
      logOutcome(phase.stream, outcome, next);
    } catch (error) {
      this.#alarmAt = null;
      throw error;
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
          // The outbox read validated every event envelope once at the DB boundary, so the
          // relay encodes the prevalidated events without a second Zod pass over the batch.
          await queue.send(
            await encodePrevalidatedAuditBatchJson({
              stream: batch.stream,
              fromSeq: batch.fromSeq,
              toSeq: batch.toSeq,
              rawEventJsons: batch.events.map(event => JSON.stringify(event)),
            }),
            { contentType: 'bytes' }
          );
        },
      })
    );
  }
}
