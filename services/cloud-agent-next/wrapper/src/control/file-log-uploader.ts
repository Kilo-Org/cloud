import {
  CONTROL_FINAL_LOG_ARCHIVE_NAME,
  controlUploadFailureStartsEpisode,
  type ControlDiagnosticProjector,
  type ControlDiagnosticReporter,
  type ControlLogUploadResult,
  type ControlUploadFailureSample,
} from '../../../src/shared/control-diagnostics.js';
import { logToFile, withTimeoutAndAbort } from '../utils.js';
import { createSecretRedactor } from '../redact-output.js';
import { collectControlFileLogArchive, defaultControlHomeRoots } from './file-log-archive.js';
import {
  createSandboxTransferClient,
  sandboxTransferArchivePath,
  sandboxTransferPath,
  type SandboxTransferClient,
} from './sandbox-transfer-client.js';

export type ControlFileLogUploader = {
  start: (intervalMs?: number) => void;
  uploadNow: () => Promise<void>;
  finalize: (timeoutMs?: number) => Promise<void>;
  finalizeNativeStop: () => Promise<void>;
  stop: () => void;
};

type Options = {
  uploadUrl?: string;
  uploadGrant?: string;
  client?: SandboxTransferClient;
  logPathPrefix?: string;
  wrapperLogPath: string;
  homeRoots?: readonly string[];
  environment?: Record<string, string | undefined>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  onDiagnostic?: ControlDiagnosticReporter;
  projector?: ControlDiagnosticProjector;
  intervalMs?: number;
  uploadTimeoutMs?: number;
};

const UPLOAD_TIMEOUT_MS = 15_000;
/**
 * The final archive is the last record of a sandbox's native logs. On a stalled
 * storage path one write can take 10-29 s, so the finalize deadline covers the
 * remainder of an in-flight attempt and, when that does not deliver, archive
 * collection plus one replacement attempt. It bounds the added teardown wait;
 * an accepted upload returns as soon as storage answers.
 */
const FINAL_UPLOAD_DEADLINE_MS = 30_000;
// The provider allows 10 seconds, including up to 1 second for its PID 1 probe.
export const NATIVE_FINAL_UPLOAD_DEADLINE_MS = 8_000;
const INTERVAL_MS = 30_000;

export function createControlFileLogUploader(options: Options): ControlFileLogUploader {
  type Upload = {
    promise: Promise<void>;
    abort: AbortController;
    delivered: boolean;
    /** Re-arms this attempt's deadline; finalize extends the attempt it adopts. */
    extendDeadline: (budgetMs: number) => void;
  };
  const explicitClient = options.client;
  const client =
    explicitClient ??
    (options.uploadUrl && options.uploadGrant
      ? createSandboxTransferClient({
          baseUrl: options.uploadUrl,
          grant: options.uploadGrant,
          fetch: options.fetch,
          attempts: 1,
          // The attempt deadline owns each bound; this request timeout is only a
          // backstop above the longest final attempt.
          timeoutMs: FINAL_UPLOAD_DEADLINE_MS,
        })
      : undefined);
  const logPathPrefix = options.logPathPrefix ?? (explicitClient ? 'logs' : '');
  const archivePath = sandboxTransferArchivePath(logPathPrefix);
  const finalArchivePath = sandboxTransferPath(logPathPrefix, CONTROL_FINAL_LOG_ARCHIVE_NAME);
  const wrapperLogPath = options.wrapperLogPath;
  const homeRoots = options.homeRoots ?? defaultControlHomeRoots();
  const redact = createSecretRedactor(
    options.environment ?? process.env,
    [{ CONTROL_LOG_UPLOAD_GRANT: options.uploadGrant }],
    ['CONTROL_LOG_UPLOAD_GRANT', 'SANDBOX_TRANSFER_GRANT']
  );
  let intervalId: ReturnType<typeof setInterval> | undefined;
  let activeUpload: Upload | undefined;
  let queuedUpload: Upload | undefined;
  let finalUpload: Promise<void> | undefined;
  let stopped = false;
  let lastFailureSample: ControlUploadFailureSample | undefined;

  function reportFailure(category: ControlLogUploadResult, statusCode?: number): void {
    try {
      const safeStatusCode =
        statusCode !== undefined && statusCode >= 100 && statusCode <= 599 ? statusCode : undefined;
      // The archive owner still buffers one R2 record per failure while the
      // uploader accepts; the native stderr line is a separate episode latch so
      // a repeated same-category failure does not repeat the line.
      options.onDiagnostic?.('control.upload', {
        phase: 'failed',
        category,
        statusCode: safeStatusCode,
      });
      const sample: ControlUploadFailureSample = {
        category,
        ...(safeStatusCode === undefined ? {} : { statusCode: safeStatusCode }),
      };
      if (
        options.projector?.enabled &&
        controlUploadFailureStartsEpisode(lastFailureSample, sample)
      ) {
        options.projector('control.upload', {
          phase: 'failed',
          category,
          statusCode: safeStatusCode,
        });
      }
      lastFailureSample = sample;
    } catch {
      return;
    }
  }

  function uploadNow(): Promise<void> {
    if (finalUpload) return finalUpload;
    return runUpload(archivePath, options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS);
  }

  function runUpload(path: string, budgetMs: number): Promise<void> {
    if (stopped) return Promise.resolve();
    if (queuedUpload) return queuedUpload.promise;
    if (!client) return Promise.resolve();

    const previousUpload = activeUpload;
    const abort = new AbortController();
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectDeadline: ((error: Error) => void) | undefined;
    const deadline = new Promise<never>((_, reject) => {
      rejectDeadline = reject;
    });
    // Re-armable so finalize can extend the attempt it adopts from the periodic
    // budget to the remaining final window.
    const extendDeadline = (nextBudgetMs: number): void => {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      deadlineTimer = setTimeout(
        () => rejectDeadline?.(new Error('Control file log upload timed out')),
        nextBudgetMs
      );
    };
    extendDeadline(budgetMs);
    const aborted = new Promise<never>((_, reject) => {
      const rejectAborted = (): void => reject(new Error('Control file log upload aborted'));
      if (abort.signal.aborted) rejectAborted();
      else abort.signal.addEventListener('abort', rejectAborted, { once: true });
    });
    const next: Upload = {
      promise: performUpload(),
      abort,
      delivered: false,
      extendDeadline,
    };
    if (previousUpload) queuedUpload = next;
    else activeUpload = next;
    return next.promise;

    async function performUpload(): Promise<void> {
      if (!client) return;
      try {
        await Promise.race([
          (async () => {
            await previousUpload?.promise;
            abort.signal.throwIfAborted();
            if (queuedUpload === next) queuedUpload = undefined;
            activeUpload = next;

            const body = await collectControlFileLogArchive({
              wrapperLogPath,
              homeRoots,
              redact,
              signal: abort.signal,
            });
            abort.signal.throwIfAborted();
            if (!body) return;

            const payload = new ArrayBuffer(body.byteLength);
            new Uint8Array(payload).set(body);
            const result = await client.put(path, {
              body: payload,
              contentLength: payload.byteLength,
              contentType: 'application/gzip',
              signal: abort.signal,
            });
            if (abort.signal.aborted) {
              return;
            }
            if (result.status === 'ok' && result.statusCode === 204) {
              // A 204 accepts the archive: the next failure starts a new episode.
              next.delivered = true;
              lastFailureSample = undefined;
            } else if (result.status === 'rejected' || result.status === 'ok') {
              logToFile(`Control file log upload failed: ${result.statusCode}`);
              reportFailure('http_rejection', result.statusCode);
            } else {
              logToFile('Control file log upload did not complete');
              reportFailure(result.reason === 'timeout' ? 'timeout' : 'network_failure');
            }
          })(),
          deadline,
          aborted,
        ]);
      } catch (error) {
        if (stopped || abort.signal.aborted) return;
        const message = error instanceof Error ? error.message : '';
        reportFailure(message.includes('timed out') ? 'timeout' : 'network_failure');
        logToFile('Control file log upload did not complete');
      } finally {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        abort.abort();
        if (activeUpload === next) activeUpload = undefined;
        if (queuedUpload === next) queuedUpload = undefined;
      }
    }
  }

  function clearUploadInterval(): void {
    if (intervalId !== undefined) {
      clearInterval(intervalId);
      intervalId = undefined;
    }
  }

  function start(intervalMs = options.intervalMs ?? INTERVAL_MS): void {
    stop();
    stopped = false;
    finalUpload = undefined;
    if (!client) return;
    void uploadNow();
    intervalId = setInterval(() => {
      if (!activeUpload && !queuedUpload) void uploadNow();
    }, intervalMs);
    intervalId.unref?.();
  }

  function finalize(timeoutMs = FINAL_UPLOAD_DEADLINE_MS): Promise<void> {
    return finish(runFinalUpload, timeoutMs);
  }

  function finalizeNativeStop(): Promise<void> {
    return finish(runNativeFinalUpload, NATIVE_FINAL_UPLOAD_DEADLINE_MS);
  }

  function finish(upload: (timeoutMs: number) => Promise<void>, timeoutMs: number): Promise<void> {
    if (finalUpload) return finalUpload;
    clearUploadInterval();
    finalUpload = upload(timeoutMs)
      .catch(() => {
        reportFailure('timeout');
        logToFile('Final control file log upload timed out');
      })
      .finally(stop);
    return finalUpload;
  }

  async function runFinalUpload(timeoutMs: number): Promise<void> {
    const deadlineAt = Date.now() + timeoutMs;
    const inFlight = activeUpload;
    if (inFlight) {
      inFlight.extendDeadline(timeoutMs);
      await withTimeoutAndAbort(inFlight.promise, {
        timeoutMs,
        timeoutMessage: 'Final control file log upload timed out',
        abortMessage: 'Final control file log upload aborted',
      }).catch(() => undefined);
      if (inFlight.delivered) return;
    }
    await uploadFreshFinalArchive(deadlineAt);
  }

  async function runNativeFinalUpload(timeoutMs: number): Promise<void> {
    const deadlineAt = Date.now() + timeoutMs;
    const inFlight = activeUpload;
    const queued = queuedUpload;
    queued?.abort.abort();
    inFlight?.abort.abort();
    await Promise.all([inFlight?.promise, queued?.promise]);
    await uploadFreshFinalArchive(deadlineAt);
  }

  async function uploadFreshFinalArchive(deadlineAt: number): Promise<void> {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('Final control file log upload timed out');
    await withTimeoutAndAbort(runUpload(finalArchivePath, remaining), {
      timeoutMs: remaining,
      timeoutMessage: 'Final control file log upload timed out',
      abortMessage: 'Final control file log upload aborted',
    });
  }

  function stop(): void {
    stopped = true;
    clearUploadInterval();
    activeUpload?.abort.abort();
    queuedUpload?.abort.abort();
  }

  return { start, uploadNow, finalize, finalizeNativeStop, stop };
}
