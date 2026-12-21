import {
  ENVIRONMENT_BUILD_LOG_BATCH_MAX_BYTES,
  ENVIRONMENT_BUILD_LOG_BATCH_MAX_LINES,
  ENVIRONMENT_BUILD_LOG_LINE_MAX_CHARS,
  type EnvironmentBuildEvents,
  type EnvironmentBuildRunnerStep,
} from '../../../src/shared/environment-build-protocol.js';
import { BuilderRefusedError, type BuilderClient } from './client.js';

/**
 * Batches redacted build output and reports liveness. One flush per interval
 * sends the current step, the buffered lines and an implicit heartbeat. A failed
 * flush retains its exact batch for an idempotent replay; the buffer is bounded
 * and drops the oldest lines with one marker, so a slow endpoint cannot grow
 * the builder's memory. A `cancel` reply or refusal aborts the build.
 */

/** Unsent output retained while the endpoint is unreachable. */
const MAX_PENDING_BYTES = 1024 * 1024;
const COMPACT_MIN_DEAD_ENTRIES = 1024;
const DROPPED_MARKER = '[earlier output dropped while the build endpoint was unreachable]';

export type BuildReporter = {
  setStep(step: EnvironmentBuildRunnerStep): void;
  line(text: string): void;
  /** Send everything buffered now; resolves after the call settles. */
  flush(): Promise<void>;
  start(): void;
  stop(): void;
};

export function createBuildReporter(deps: {
  client: Pick<BuilderClient, 'events'>;
  intervalMs: number;
  onCancel: () => void;
  log: (message: string) => void;
}): BuildReporter {
  let sequence = 0;
  let step: EnvironmentBuildRunnerStep | undefined;
  let stepSent = true;
  let pending: string[] = [];
  let pendingHead = 0;
  let pendingBytes = 0;
  let dropped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let refused = false;
  let canceled = false;
  let inFlight: Promise<void> | undefined;
  let followUp: Promise<void> | undefined;
  let unconfirmed: EnvironmentBuildEvents | undefined;

  function compact(): void {
    if (pendingHead === 0) return;
    if (pendingHead >= pending.length) {
      pending = [];
      pendingHead = 0;
      return;
    }
    if (pendingHead >= COMPACT_MIN_DEAD_ENTRIES && pendingHead * 2 >= pending.length) {
      pending = pending.slice(pendingHead);
      pendingHead = 0;
    }
  }

  function take(): string[] {
    const batch: string[] = [];
    let bytes = 0;
    if (dropped) {
      batch.push(DROPPED_MARKER);
      dropped = false;
      bytes = Buffer.byteLength(DROPPED_MARKER, 'utf8');
    }
    while (pendingHead < pending.length && batch.length < ENVIRONMENT_BUILD_LOG_BATCH_MAX_LINES) {
      const next = pending[pendingHead];
      const size = Buffer.byteLength(next, 'utf8');
      if (batch.length > 0 && bytes + size > ENVIRONMENT_BUILD_LOG_BATCH_MAX_BYTES) break;
      batch.push(next);
      bytes += size;
      pending[pendingHead] = '';
      pendingHead++;
      pendingBytes -= size;
    }
    compact();
    return batch;
  }

  function stopTimer(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function cancel(): void {
    if (canceled) return;
    canceled = true;
    deps.onCancel();
  }

  function enterRefused(error: BuilderRefusedError): void {
    refused = true;
    running = false;
    stopTimer();
    pending = [];
    pendingHead = 0;
    pendingBytes = 0;
    dropped = false;
    unconfirmed = undefined;
    deps.log(`environment builder events failed: ${error.message}`);
    cancel();
  }

  async function send(): Promise<void> {
    let batch: EnvironmentBuildEvents;
    if (unconfirmed === undefined) {
      const logs = take();
      const batchStep = stepSent ? undefined : step;
      stepSent = true;
      batch = {
        sequence,
        ...(batchStep === undefined ? {} : { step: batchStep }),
        ...(logs.length === 0 ? {} : { logs }),
      };
      // Keep the exact batch until the coordinator confirms it. Replaying it
      // under its original sequence lets coordinator deduplication drop a
      // duplicate after a timeout or lost response without losing newer lines.
      unconfirmed = batch;
    } else {
      batch = unconfirmed;
    }

    let reply: Awaited<ReturnType<BuilderClient['events']>>;
    try {
      reply = await deps.client.events(batch);
    } catch (error) {
      if (error instanceof BuilderRefusedError) {
        enterRefused(error);
        return;
      }
      deps.log(
        `environment builder events failed: ${error instanceof Error ? error.message : 'unknown'}`
      );
      return;
    }

    sequence += 1;
    unconfirmed = undefined;
    if (reply.action === 'cancel') cancel();
  }

  function scheduleNext(): void {
    if (!running || refused || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!running || refused) return;
      if (inFlight !== undefined) {
        // Never queue a periodic tick behind an in-flight send; wait for it to
        // settle and then resume the interval.
        void inFlight.then(scheduleNext);
        return;
      }
      void flush().then(scheduleNext);
    }, deps.intervalMs);
  }

  function flush(): Promise<void> {
    if (refused) return Promise.resolve();
    if (inFlight === undefined) {
      const tracked = send().finally(() => {
        inFlight = undefined;
      });
      inFlight = tracked;
      return tracked;
    }
    if (followUp === undefined) {
      let queued: Promise<void>;
      queued = inFlight.then(() => {
        if (followUp === queued) followUp = undefined;
        return flush();
      });
      followUp = queued;
    }
    return followUp;
  }

  return {
    setStep(next) {
      if (refused) return;
      step = next;
      stepSent = false;
    },
    line(text) {
      if (refused) return;
      const bounded =
        text.length > ENVIRONMENT_BUILD_LOG_LINE_MAX_CHARS
          ? `${text.slice(0, ENVIRONMENT_BUILD_LOG_LINE_MAX_CHARS - 1)}…`
          : text;
      pending.push(bounded);
      pendingBytes += Buffer.byteLength(bounded, 'utf8');
      while (pendingBytes > MAX_PENDING_BYTES && pending.length - pendingHead > 1) {
        const removed = pending[pendingHead];
        pending[pendingHead] = '';
        pendingHead++;
        pendingBytes -= Buffer.byteLength(removed, 'utf8');
        dropped = true;
      }
      compact();
    },
    flush,
    start() {
      if (refused || running) return;
      running = true;
      scheduleNext();
    },
    stop() {
      running = false;
      stopTimer();
    },
  };
}
