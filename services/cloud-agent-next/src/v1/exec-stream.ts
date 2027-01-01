import { logControlDiagnostic, sanitizeDiagnosticToken } from '../sandbox-control/diagnostics.js';
import type { V1Auth } from './auth.js';
import type { V1WorkspaceControl } from './workspace-peer.js';

const CAPACITY_WAIT_TIMEOUT_MS = 30_000;
const OUTPUT_READ_TIMEOUT_MS = 30_000;
const REVALIDATION_TIMEOUT_MS = 10_000;
const CAPACITY_POLL_MIN_INTERVAL_MS = 50;
const CAPACITY_POLL_MAX_INTERVAL_MS = 500;
const IDLE_POLL_MIN_INTERVAL_MS = 250;
const IDLE_POLL_MAX_INTERVAL_MS = 2_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

function nextPollDelay(currentDelayMs: number, maxDelayMs: number): number {
  return Math.min(currentDelayMs * 2, maxDelayMs);
}

type LimitedResult<T> =
  | { kind: 'value'; value: T }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout' }
  | { kind: 'cancelled' };

class ExecStreamFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    name = 'ExecStreamError'
  ) {
    super(message);
    this.name = name;
  }
}

function boundedLogToken(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  const sanitized = sanitizeDiagnosticToken(value);
  return sanitized.length > 0 ? sanitized : fallback;
}

function failureAttribution(error: unknown): { errorName: string; errorCode: string } {
  let name: unknown;
  let code: unknown;
  if (error instanceof ExecStreamFailure) {
    name = error.name;
    code = error.code;
  } else if (error instanceof Error) {
    name = error.name;
    code = (error as Error & { code?: unknown }).code;
  } else if (typeof error === 'object' && error !== null) {
    name = 'name' in error ? (error as { name?: unknown }).name : undefined;
    code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  }
  return {
    errorName: boundedLogToken(name, 'unknown'),
    errorCode: boundedLogToken(code, 'unknown'),
  };
}

export function streamExec(
  control: Pick<V1WorkspaceControl, 'readWorkspaceProcessOutput'>,
  auth: Pick<V1Auth, 'previewCredential' | 'revalidate'>,
  pid: string,
  headers: Record<string, string> = {}
): Response {
  const encoder = new TextEncoder();
  const abort = new AbortController();
  let cancelled = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      abort.abort();
    },
    async start(controller) {
      const hasCapacity = () => {
        const desired = controller.desiredSize;
        return desired === null || desired > 0;
      };
      const send = (frame: unknown) => {
        if (!cancelled) controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
      };
      // Waits for a timer or stream cancellation; abort clears the pending timer synchronously
      // so cancelling a stream leaves no poll timer behind.
      const sleep = (ms: number) =>
        new Promise<void>(resolve => {
          if (cancelled || abort.signal.aborted) {
            resolve();
            return;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const onAbort = () => {
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
            resolve();
          };
          timer = setTimeout(() => {
            timer = undefined;
            abort.signal.removeEventListener('abort', onAbort);
            resolve();
          }, ms);
          abort.signal.addEventListener('abort', onAbort, { once: true });
        });
      // Races one backend call against a bounded deadline and stream cancellation, and keeps a
      // rejection handler attached after settling so a late rejection never goes unhandled.
      const limited = <T>(startWork: () => Promise<T>, timeoutMs: number) =>
        new Promise<LimitedResult<T>>(resolve => {
          if (cancelled || abort.signal.aborted) {
            resolve({ kind: 'cancelled' });
            return;
          }
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          function finish(result: LimitedResult<T>) {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
            abort.signal.removeEventListener('abort', onAbort);
            resolve(result);
          }
          const onAbort = () => finish({ kind: 'cancelled' });
          abort.signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
          let work: Promise<T>;
          try {
            work = startWork();
          } catch (error) {
            finish({ kind: 'error', error });
            return;
          }
          work.then(
            value => finish({ kind: 'value', value }),
            error => finish({ kind: 'error', error })
          );
        });
      let from = 0;
      let lastCheck = Date.now();
      // Do not sleep past credential expiry; if revalidation already succeeded after expiry,
      // keep the full poll delay instead of spinning on a non-positive remaining budget.
      const sleepDelay = (delayMs: number) => {
        const remainingMs = auth.previewCredential.exp * 1000 - Date.now();
        return remainingMs > 0 ? Math.min(delayMs, remainingMs) : delayMs;
      };
      const authorized = async () => {
        if (cancelled) return false;
        if (Date.now() - lastCheck >= 5_000 || Date.now() >= auth.previewCredential.exp * 1000) {
          lastCheck = Date.now();
          const result = await limited(() => auth.revalidate(), REVALIDATION_TIMEOUT_MS);
          if (cancelled || result.kind === 'cancelled') return false;
          if (result.kind !== 'value') {
            logControlDiagnostic(
              'cloud_agent_sandbox_v1_stream_terminated',
              { route: 'exec', reason: 'revalidation_unavailable' },
              'warn'
            );
            send({ type: 'exit', exitCode: null, error: 'stream_unavailable' });
            return false;
          }
          if (!result.value) {
            logControlDiagnostic(
              'cloud_agent_sandbox_v1_stream_terminated',
              { route: 'exec', reason: 'credential_revoked' },
              'warn'
            );
            send({ type: 'exit', exitCode: null, error: 'unauthorized' });
            return false;
          }
        }
        return !cancelled;
      };
      // The producer waits for the client to take a frame before paging more output, so a
      // client that stops reading cannot grow the Worker's buffer without bound.
      const waitForCapacity = async (): Promise<boolean> => {
        const startedAt = Date.now();
        let pollDelay = CAPACITY_POLL_MIN_INTERVAL_MS;
        while (!cancelled) {
          if (hasCapacity()) return true;
          if (!(await authorized())) return false;
          // The client can resume reading while revalidation is in flight, so check again
          // before treating the stream as stalled.
          if (hasCapacity()) return true;
          if (Date.now() - startedAt >= CAPACITY_WAIT_TIMEOUT_MS) {
            logControlDiagnostic(
              'cloud_agent_sandbox_v1_stream_terminated',
              { route: 'exec', reason: 'client_stalled' },
              'warn'
            );
            send({ type: 'exit', exitCode: null, error: 'stream_unavailable' });
            return false;
          }
          await sleep(sleepDelay(pollDelay));
          pollDelay = nextPollDelay(pollDelay, CAPACITY_POLL_MAX_INTERVAL_MS);
        }
        return false;
      };
      send({ type: 'start', pid });
      // A heartbeat is a liveness signal for a client that is reading; while the stream is
      // full it would only grow the same buffer the producer is holding back.
      heartbeat = setInterval(() => {
        if (!cancelled && Date.now() < auth.previewCredential.exp * 1000 && hasCapacity()) {
          send({ type: 'heartbeat' });
        }
      }, HEARTBEAT_INTERVAL_MS);
      try {
        const drain = async () => {
          if (!(await waitForCapacity())) return null;
          const now = Date.now();
          if (now >= auth.previewCredential.exp * 1000 && !(await authorized())) {
            return null;
          }
          // Re-read expiry after revalidation and sample the clock only once: an expired
          // credential that revalidates successfully was valid for this read, so a
          // non-positive remaining budget keeps the full read timeout instead of 0ms.
          const remainingMs = auth.previewCredential.exp * 1000 - now;
          const read = await limited(
            () =>
              control.readWorkspaceProcessOutput({
                processId: pid,
                fromSeq: from,
                maxBytes: 1024 * 1024,
              }),
            remainingMs > 0 ? Math.min(OUTPUT_READ_TIMEOUT_MS, remainingMs) : OUTPUT_READ_TIMEOUT_MS
          );
          if (cancelled || read.kind === 'cancelled') return null;
          if (read.kind === 'timeout' && Date.now() >= auth.previewCredential.exp * 1000) {
            if (!(await authorized())) return null;
            throw new ExecStreamFailure('read_timeout', 'Process output unavailable');
          }
          if (read.kind !== 'value') {
            if (read.kind === 'error') throw read.error;
            throw new ExecStreamFailure('read_timeout', 'Process output unavailable');
          }
          if (!(await authorized())) return null;
          const output = read.value;
          if (!output.ok) {
            throw new ExecStreamFailure(
              output.error.code,
              'Process output unavailable',
              'ControlPlaneRequestError'
            );
          }
          const previous = from;
          for (const chunk of output.chunks) {
            if (chunk.seq < from) continue;
            if (!(await waitForCapacity())) return null;
            // The wait can outlast the authorization window this page was read under, so
            // recheck it before the retained output leaves the Worker.
            if (!(await authorized())) return null;
            if (chunk.seq > from) {
              send({ type: 'gap', fromSeq: from, toSeq: chunk.seq - 1, reason: 'ring_trim' });
            }
            send({ type: 'output', ...chunk, encoding: 'base64' });
            from = chunk.seq + 1;
          }
          return { progressed: from > previous, process: output.process };
        };
        let idleDelay = IDLE_POLL_MIN_INTERVAL_MS;
        while (await authorized()) {
          const page = await drain();
          if (page === null) return;
          let record = page.process;
          if (record === null || record.status === 'lost') {
            throw new ExecStreamFailure('process_result_unavailable', 'Process result unavailable');
          }
          if (record.status === 'exited') {
            for (;;) {
              const more = await drain();
              if (more === null) return;
              record = more.process;
              if (record === null || record.status === 'lost') {
                throw new ExecStreamFailure(
                  'process_result_unavailable',
                  'Process result unavailable'
                );
              }
              if (!more.progressed) break;
            }
            if (from < record.lastSeq || record.error === 'output_drain_timeout') {
              throw new ExecStreamFailure(
                'terminal_output_incomplete',
                'Terminal output is incomplete'
              );
            }
            send({
              type: 'exit',
              exitCode: record.exitCode,
              ...(record.signal == null ? {} : { signal: record.signal }),
              timedOut: record.timedOut,
            });
            break;
          }
          if (page.progressed) {
            idleDelay = IDLE_POLL_MIN_INTERVAL_MS;
            continue;
          }
          await sleep(sleepDelay(idleDelay));
          idleDelay = nextPollDelay(idleDelay, IDLE_POLL_MAX_INTERVAL_MS);
        }
      } catch (error) {
        logControlDiagnostic(
          'cloud_agent_sandbox_v1_stream_terminated',
          { route: 'exec', reason: 'stream_unavailable', ...failureAttribution(error) },
          'warn'
        );
        send({ type: 'exit', exitCode: null, error: 'stream_unavailable' });
      } finally {
        if (heartbeat !== undefined) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        if (!cancelled) controller.close();
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', ...headers },
  });
}
