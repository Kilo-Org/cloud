import 'server-only';

import { after, NextResponse } from 'next/server';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import {
  coverageReport,
  scanLogFields,
  scanRequest,
  type EnkryptGuardrailScanResult,
  type EnkryptGuardrailVerdict,
  type EnkryptScanContext,
  type EnkryptScanCoverage,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detect';
import {
  guardrailSettings,
  type EnkryptOutputGuardrailReport,
  type EnkryptOutputScanReport,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import {
  readEnkryptApiKey,
  recordEnkryptUsageRecords,
  type EnkryptApiKeyRead,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/input-guardrail';
import {
  extractResponseText,
  type ResponseBodyFormat,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/response-text';
import { enkryptOutputGuardrailRejectionResponse } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/responses';
import {
  resolveEnkryptOutputGuardrail,
  splitEnkryptInputGuardrail,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/settings';
import type {
  EnkryptGuardrailCall,
  EnkryptUsageRecord,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getOutputHeaders } from '@kilocode/web-shared/lib/ai-gateway/llm-proxy-helpers';
import { KEEP_ALIVE_COMMENT } from '@kilocode/web-shared/lib/ai-gateway/rewriteModelResponse.shared';
import {
  countEnkryptCalls,
  enkryptCallRateLimiter,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/call-counter';
import { getRuntimeEnkryptLimits } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/limits';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { EnkryptRequestLog } from '@kilocode/web-shared/lib/r2/api-request-log';

/** The request a response scan belongs to. The scanned text is the response. */
export type EnkryptOutputScan = EnkryptScanContext;

/** The response scan of an organization member's request, or null without an output guardrail. */
export function resolveEnkryptOutputScan(
  request: Omit<EnkryptOutputScan, 'config'>,
  settings: OrganizationSettings | undefined
): EnkryptOutputScan | null {
  const config = resolveEnkryptOutputGuardrail(request.organizationId, settings);
  return config && { ...request, config };
}

/**
 * A held-back response is kept in memory until it is scanned. Model output is far smaller than
 * this; stream framing repeats ids and metadata in every event, so the cap is well above the scan
 * limit in characters.
 */
export const MAX_HELD_OUTPUT_BYTES = 64 * 1024 * 1024;

const SHORTER_RESPONSE_ADVICE =
  'Ask for a shorter response, for example by lowering the maximum output tokens, then retry.';

const HELD_OUTPUT_TOO_LARGE_MESSAGE = `Your organization's Enkrypt AI guardrail cannot hold back more than ${MAX_HELD_OUTPUT_BYTES / 1024 / 1024} MB of model response at once, so this response was withheld. ${SHORTER_RESPONSE_ADVICE}`;

export function responseTooLargeMessage(maxScanCharacters: number): string {
  return `Your organization's Enkrypt AI guardrail cannot scan more than ${maxScanCharacters.toLocaleString('en-US')} characters of model output at once, so this response was withheld. ${SHORTER_RESPONSE_ADVICE}`;
}

type OutputScanResult = Omit<EnkryptGuardrailScanResult, 'report'>;

function outputTooLarge(maxScanCharacters: number): OutputScanResult {
  return {
    verdict: {
      action: 'block',
      message: responseTooLargeMessage(maxScanCharacters),
    },
    usageRecords: [],
  };
}

/**
 * Clients and proxies time out a response that sends nothing for minutes, while generation alone
 * can take that long.
 */
export const OUTPUT_KEEP_ALIVE_INTERVAL_MS = 15_000;

type BufferedBody = {
  chunks: Uint8Array[];
  readError: { cause: unknown } | null;
  overLimit: boolean;
};

type OutputDecision =
  | { action: 'release'; response: Response }
  | { action: 'reject'; response: NextResponse; verdict: EnkryptGuardrailVerdict };

const notScanned: OutputScanResult = {
  verdict: { action: 'skip' },
  usageRecords: [],
};

/** A response is scanned whole; output scans never use the verdict cache. */
function wholeResponseCoverage(text: string): EnkryptScanCoverage {
  return {
    part: 'response',
    cache: 'off',
    totalCharacters: text.length,
    totalSegments: text.length > 0 ? 1 : 0,
    cachedCharacters: 0,
    cachedSegments: 0,
    totalUnits: text.length > 0 ? 1 : 0,
    cachedUnits: 0,
    omittedAttachments: 0,
  };
}

async function readBody(body: ReadableStream<Uint8Array>): Promise<BufferedBody> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { chunks, readError: null, overLimit: false };
      bytes += value.byteLength;
      if (bytes > MAX_HELD_OUTPUT_BYTES) {
        await reader.cancel().catch(() => {});
        return { chunks, readError: null, overLimit: true };
      }
      chunks.push(value);
    }
  } catch (cause) {
    return { chunks, readError: { cause }, overLimit: false };
  }
}

function bodyText({ chunks }: BufferedBody): string {
  const decoder = new TextDecoder();
  return chunks.map(chunk => decoder.decode(chunk, { stream: true })).join('') + decoder.decode();
}

function bufferedBytes({ chunks }: BufferedBody): number {
  return chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
}

/**
 * The upstream response with its scanned body. A body that failed while it was read fails again
 * after the same chunks, so the response rewrite reports the upstream failure as it would without
 * the guardrail.
 */
function replayedResponse(response: Response, body: BufferedBody): Response {
  const chunks = body.chunks.values();
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.next();
      if (!next.done) controller.enqueue(next.value);
      else if (body.readError) controller.error(body.readError.cause);
      else controller.close();
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Matches how the response rewrite reads the body. */
function bodyFormat(response: Response): ResponseBodyFormat {
  return response.headers.get('content-type')?.includes('application/json') ? 'json' : 'sse';
}

function outputUsageRecords(calls: EnkryptGuardrailCall[]): EnkryptUsageRecord[] {
  return calls.map(call => ({ ...call, guardrail: 'output' }));
}

function recordOutputUsageRecords(usageRecords: EnkryptUsageRecord[]): Promise<void> {
  return recordEnkryptUsageRecords(usageRecords, { guardrail: 'output' });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const TIMED_OUT = Symbol('timed out');

async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>(resolve => {
    timer = setTimeout(resolve, ms, TIMED_OUT);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Commits a streamed request to a stream before its response is known, sending keep-alive
 * comments until the response is released or rejected, then that response's events. Headers are
 * sent first, so they are the upstream ones the response rewrite keeps; a rejection's retry headers
 * do not apply to an error event inside a stream.
 */
function streamOnceDecided(upstream: Response, response: Promise<Response>): NextResponse {
  const encoder = new TextEncoder();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(KEEP_ALIVE_COMMENT));
    },
    async pull(controller) {
      if (!reader) {
        const decided = await within(response, OUTPUT_KEEP_ALIVE_INTERVAL_MS);
        if (decided === TIMED_OUT) {
          controller.enqueue(encoder.encode(KEEP_ALIVE_COMMENT));
          return;
        }
        if (!decided.body) {
          controller.close();
          return;
        }
        reader = decided.body.getReader();
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      await reader?.cancel(reason);
    },
  });
  const headers = getOutputHeaders(upstream);
  headers.set('content-type', 'text/event-stream');
  return new NextResponse(stream, { status: 200, headers });
}

type GuardEnkryptOutputParams = {
  /** The upstream response, with its body not yet read. */
  response: Response;
  /** Null when the organization has no output guardrail. */
  scan: EnkryptOutputScan | null;
  kind: GatewayChatApiKind;
  /** Whether the client asked for a stream, which decides the shape of a rejection. */
  stream: boolean;
  signal: AbortSignal;
  /** Turns the upstream response, or its scanned replay, into the client's response. */
  release: (response: Response) => Promise<NextResponse>;
  /** Called before a rejection replaces the response. */
  onReject: (rejection: NextResponse, verdict: EnkryptGuardrailVerdict) => Promise<void>;
  /** Receives the guardrail's report, to read after the response like `after()` work. */
  captureReport?: (report: () => Promise<EnkryptOutputGuardrailReport>) => void;
  captureRequestLogs?: (logs: (captureResponse?: boolean) => Promise<EnkryptRequestLog[]>) => void;
};

/**
 * Applies the organization's output guardrail to a successful upstream response and returns the
 * client's response.
 *
 * With a blocking detector, the whole upstream response is read before any of it reaches the
 * client, so a streamed response arrives at once after generation and the scan; the stream itself
 * starts at once with keep-alive comments. The response is released when the blocking scan allows
 * it, or when Enkrypt fails and the scan fails open (see `failureVerdict` in `detect.ts`). A block,
 * or a failure of Kilo's own, such as an invalid configuration, replaces it with a rejection.
 *
 * Log-only detectors never delay the response: they scan a copy of the body after it ends, and
 * only log. Usage records are written in `after()`.
 *
 * The caller accounts for upstream usage from its own copy of the response, so a rejected
 * response is still billed.
 */
export async function guardEnkryptOutput({
  response,
  scan,
  kind,
  stream,
  signal,
  release,
  onReject,
  captureReport,
  captureRequestLogs,
}: GuardEnkryptOutputParams): Promise<NextResponse> {
  // Upstream error bodies are not model output.
  if (!scan || !response.ok || !response.body) return release(response);
  const { body } = response;
  const { blocking, logOnly } = splitEnkryptInputGuardrail(scan.config);
  const format = bodyFormat(response);
  const requestLogs: Promise<EnkryptRequestLog>[] = [];
  const captureResponse = Promise.withResolvers<boolean>();
  const calls = countEnkryptCalls();
  // Awaited only once the body is read, so a refresh of the cached limits never delays a response
  // that log-only detectors do not hold back.
  const limits = getRuntimeEnkryptLimits();
  /**
   * A response is scanned in one call, so one longer than a call can hold is blocked without a
   * scan. Checking it here, rather than leaving it to `scanRequest`, words the block for the
   * response and records why the output was not scanned.
   */
  const isTooLargeToScan = (text: string, maxScanCharacters: number) =>
    text.length > maxScanCharacters;
  const deps = {
    fetch: calls.fetch,
    signal,
    requestLog: captureRequestLogs && {
      guardrail: 'output' as const,
      capture: (entry: Promise<EnkryptRequestLog>) => {
        requestLogs.push(entry);
      },
      captureResponse: captureResponse.promise,
    },
  };
  const logFields = { guardrail: 'output', ...scanLogFields(scan) };
  const report: EnkryptOutputGuardrailReport = {
    settings: guardrailSettings(scan.config),
    held_back: blocking !== null,
    held_bytes: null,
    held_ms: null,
    upstream_read_failed: false,
    output_characters: null,
    not_scanned_reason: null,
    verdict: 'skip',
    unavailable_reason: null,
    added_latency_ms: null,
    scans: [],
  };
  type KeyState = {
    key: EnkryptApiKeyRead;
    deadline: AbortSignal;
  };
  let keyRead: Promise<KeyState> | undefined;
  const readKey = (): Promise<KeyState> =>
    (keyRead ??= limits.then(({ timeout_ms }) => {
      const deadline = AbortSignal.timeout(timeout_ms);
      return readEnkryptApiKey(AbortSignal.any([signal, deadline])).then(key => ({
        key,
        deadline,
      }));
    }));
  const scanOutput = async (
    config: EnkryptOutputScan['config'],
    text: string
  ): Promise<OutputScanResult> => {
    const [{ timeout_ms, max_scan_characters, calls_per_minute }, { key, deadline }] =
      await Promise.all([limits, readKey()]);
    if (key.kind === 'failed') throw new Error('key_read_failed');
    const coverage = wholeResponseCoverage(text);
    if (key.kind === 'aborted' && text.length > 0) {
      const error = signal.aborted ? 'client_aborted' : 'key_read_timeout';
      const fields = coverageReport(config, coverage);
      const logOnly = fields.scan === 'log_only';
      const outcome: EnkryptOutputScanReport = {
        ...fields,
        part: 'response',
        decision: signal.aborted
          ? 'client_aborted'
          : logOnly
            ? 'error_logged'
            : 'error_fail_closed',
        error,
        scanned_characters: 0,
        detectors_fired: [],
        attempts: 0,
        credits_cost: null,
        latency_ms: 0,
      };
      report.scans.push(outcome);
      if (signal.aborted)
        console.debug('[enkrypt-guardrail] decision', { ...logFields, ...outcome });
      else warnExceptInTest('[enkrypt-guardrail] decision', { ...logFields, ...outcome });
      return {
        verdict: logOnly ? { action: 'allow' } : { action: 'unavailable', reason: 'failed' },
        usageRecords: [],
      };
    }
    const result = await scanRequest(
      { ...scan, config, text, coverage },
      {
        ...deps,
        apiKey: key.kind === 'ready' ? key.value : undefined,
        deadline,
        timeoutMs: timeout_ms,
        maxScanCharacters: max_scan_characters,
        admitCall: () => enkryptCallRateLimiter.tryAcquire(calls_per_minute),
      }
    );
    report.scans.push({ ...result.report, part: 'response' });
    return result;
  };
  const finish = async (decision: OutputDecision): Promise<NextResponse> => {
    if (decision.action === 'release') return release(decision.response);
    await onReject(decision.response, decision.verdict);
    return decision.response;
  };
  const decide = (verdict: EnkryptGuardrailVerdict, allowed: Response): OutputDecision => {
    report.verdict = verdict.action;
    report.unavailable_reason = verdict.action === 'unavailable' ? verdict.reason : null;
    if (verdict.action === 'allow' || verdict.action === 'skip' || verdict.action === 'fail_open') {
      return { action: 'release', response: allowed };
    }
    warnExceptInTest('[enkrypt-guardrail] output withheld', {
      ...logFields,
      verdict: verdict.action,
      reason: report.unavailable_reason ?? report.not_scanned_reason ?? undefined,
    });
    return {
      action: 'reject',
      response: enkryptOutputGuardrailRejectionResponse(kind, verdict, stream),
      verdict,
    };
  };
  const finalReport = (): EnkryptOutputGuardrailReport => ({
    ...report,
    scans: report.scans.toSorted(
      (a, b) => Number(a.scan !== 'blocking') - Number(b.scan !== 'blocking')
    ),
  });
  const notScannedBecause = (reason: EnkryptOutputGuardrailReport['not_scanned_reason']) => {
    report.not_scanned_reason = reason;
    warnExceptInTest('[enkrypt-guardrail] output not scanned', { ...logFields, reason });
  };

  if (!blocking) {
    const copy = logOnly && response.clone().body;
    if (logOnly && copy) {
      const scanned = (async () => {
        try {
          const copied = await readBody(copy);
          // Where a blocking scan would start to hold the response back.
          const waitStartedAt = performance.now();
          report.upstream_read_failed = copied.readError !== null;
          if (copied.overLimit) return notScannedBecause('held_output_too_large');
          const text = extractResponseText(kind, format, bodyText(copied));
          report.output_characters = text.length;
          const { max_scan_characters } = await limits;
          if (isTooLargeToScan(text, max_scan_characters)) {
            return notScannedBecause('output_too_large');
          }
          const result = await scanOutput(logOnly, text);
          // A guardrail that only logs adds no latency, so it reports its log-only scan time.
          report.added_latency_ms = Math.round(performance.now() - waitStartedAt);
          return outputUsageRecords(result.usageRecords);
        } catch (error) {
          console.error('[enkrypt-guardrail] log-only output scan failed unexpectedly', {
            ...logFields,
            error: errorMessage(error),
          });
        }
      })();
      // The call counts are written as soon as the scan finishes, rather than after the usage
      // records, so a slow usage write never hides the calls from the rate limit.
      after(scanned.then(calls.flush));
      const logged = scanned.then(records => recordOutputUsageRecords(records ?? []));
      after(logged);
      captureRequestLogs?.(async (shouldCaptureResponse = true) => {
        captureResponse.resolve(shouldCaptureResponse);
        await scanned;
        return Promise.all(requestLogs);
      });
      captureReport?.(async () => {
        await logged;
        return finalReport();
      });
    }
    return release(response);
  }

  if (scan.config.status === 'invalid') {
    void body.cancel().catch(() => {});
    report.held_back = false;
    notScannedBecause('invalid_config');
    captureReport?.(async () => finalReport());
    return finish(decide({ action: 'unavailable', reason: 'failed' }, response));
  }

  const scanned = (async () => {
    const bufferStartedAt = performance.now();
    const buffered = await readBody(body);
    report.held_ms = Math.round(performance.now() - bufferStartedAt);
    report.held_bytes = bufferedBytes(buffered);
    report.upstream_read_failed = buffered.readError !== null;
    console.debug('[enkrypt-guardrail] output held back', {
      ...logFields,
      held_ms: report.held_ms,
      held_bytes: report.held_bytes,
      read_failed: report.upstream_read_failed,
      over_limit: buffered.overLimit,
    });
    const { max_scan_characters: maxScanCharacters } = await limits;
    if (buffered.overLimit) {
      notScannedBecause('held_output_too_large');
      return {
        decision: decide({ action: 'block', message: HELD_OUTPUT_TOO_LARGE_MESSAGE }, response),
        usageRecords: Promise.resolve([]),
      };
    }

    const text = Promise.resolve().then(() => {
      const extracted = extractResponseText(kind, format, bodyText(buffered));
      report.output_characters = extracted.length;
      if (isTooLargeToScan(extracted, maxScanCharacters)) notScannedBecause('output_too_large');
      return extracted;
    });
    const blockingResult = text
      .then(scannedText =>
        isTooLargeToScan(scannedText, maxScanCharacters)
          ? outputTooLarge(maxScanCharacters)
          : scanOutput(blocking, scannedText)
      )
      .catch((error: unknown): OutputScanResult => {
        console.error('[enkrypt-guardrail] output scan failed unexpectedly; response withheld', {
          ...logFields,
          error: errorMessage(error),
        });
        return {
          verdict: { action: 'unavailable', reason: 'failed' },
          usageRecords: [],
        };
      });
    const logOnlyResult = text
      .then(scannedText =>
        logOnly && !isTooLargeToScan(scannedText, maxScanCharacters)
          ? scanOutput(logOnly, scannedText)
          : notScanned
      )
      .catch((error: unknown): OutputScanResult => {
        console.error('[enkrypt-guardrail] log-only output scan failed unexpectedly', {
          ...logFields,
          error: errorMessage(error),
        });
        return notScanned;
      });

    const waitStartedAt = performance.now();
    const { verdict, usageRecords } = await blockingResult;
    report.added_latency_ms = Math.round(performance.now() - waitStartedAt);
    return {
      decision: decide(verdict, replayedResponse(response, buffered)),
      usageRecords: logOnlyResult.then(logOnlyScan =>
        outputUsageRecords([...usageRecords, ...logOnlyScan.usageRecords])
      ),
    };
  })();
  const scansFinished = scanned.then(({ usageRecords }) => usageRecords);
  after(scansFinished.then(calls.flush, calls.flush));
  const recorded = scansFinished.then(recordOutputUsageRecords);
  after(recorded);
  captureRequestLogs?.(async (shouldCaptureResponse = true) => {
    captureResponse.resolve(shouldCaptureResponse);
    const { usageRecords } = await scanned;
    await usageRecords;
    return Promise.all(requestLogs);
  });
  captureReport?.(async () => {
    await recorded;
    return finalReport();
  });

  const released = scanned.then(({ decision }) => finish(decision));
  if (!stream || format !== 'sse') return released;
  void released.catch(() => {});
  return streamOnceDecided(response, released);
}
