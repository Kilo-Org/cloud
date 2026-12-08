import { ServiceFetchTimeoutError } from '@kilocode/web-shared/lib/service-fetch-timeout';
import {
  connectFailureCode,
  connectRetryDecision,
  isConnectPhaseFailure,
  localWorkerConnectFault,
  logWorkerConnectDispatch,
  logWorkerConnectTransport,
  statusClassOf,
  wholeMilliseconds,
  workerConnectRequestInit,
  type WorkerConnectRetryCall,
} from '@kilocode/web-shared/lib/worker-connect-retry';

export { ServiceFetchTimeoutError };

/**
 * Time budget for one internal-service (control-plane upstream) fetch.
 *
 * Strictly under the mobile control plane's `CONTROL_PLANE_DEADLINE_MS =
 * 15_000` (`packages/event-service/src/deadline.ts:17`): an upstream that never
 * answers must fail inside the app's window so the client renders its existing
 * retryable error state, instead of the call hanging until the app's deadline
 * fires (or the gateway answers 504). This is a missing bound being added, not
 * a timeout being widened.
 */
export const CONTROL_PLANE_UPSTREAM_BUDGET_MS = 8_000;

/**
 * `work` if it settles within `budgetMs`, else a `ServiceFetchTimeoutError`
 * naming the whole budget: a cold STS mint counts against the same upstream
 * budget as the fetch it precedes.
 */
export async function withinBudget<T>(
  work: Promise<T>,
  budgetMs: number,
  stage: 'operation' | 'credential' = 'operation'
): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => expired.reject(new ServiceFetchTimeoutError(budgetMs, budgetMs, stage)),
    wholeMilliseconds(budgetMs)
  );
  // A work that rejects after the deadline won must not surface as an unhandled rejection.
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  reason: () => unknown = () => signal.reason
): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(reason());
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  // A work that rejects after the abort won must not surface as an unhandled rejection.
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export type FetchWithinBudgetDeps = {
  /** Injectable for tests; defaults to the ambient `fetch`. */
  fetch?: typeof fetch;
  /**
   * Tightens {@link CONTROL_PLANE_UPSTREAM_BUDGET_MS} for a caller that shares
   * one answer's budget between several phases, so this fetch cannot spend all
   * of it. Tests also use it to shorten the budget.
   */
  budgetMs?: number;
  /**
   * Opt in to one retry of a connection that proved it delivered nothing.
   *
   * The first attempt's connect phase is bounded by the shared 2.5-second
   * connect limit, so a stalled connect ends early enough for a second attempt
   * to fit inside this budget; both attempts share the one timer armed here.
   * Only a connect-phase failure is replayed (`fetch` never sent a request
   * byte), so an idempotent read and a mutation the Worker dedupes by a stable
   * key are both safe. Callers pass this only for those procedures: a
   * response-header timeout, a redirect and a post-send socket failure stay
   * single-attempt.
   *
   * The caller creates the handle with `createWorkerConnectRetryCall`, then
   * reads `dispatched` after the response body has been consumed and logs the
   * procedure outcome only when a replay actually happened.
   */
  connectRetry?: WorkerConnectRetryCall;
};

/**
 * `fetch` an internal service under a time budget.
 *
 * Composes `init.signal` with a private `AbortController` armed for the budget,
 * so an upstream that never answers aborts and rejects with
 * {@link ServiceFetchTimeoutError} rather than holding the caller open. A
 * caller abort wins: when `init.signal` aborts first the rejection is the
 * caller's `reason`, never a timeout.
 *
 * The upstream `Response` is returned untouched. Nothing here logs or attaches
 * the URL's query string, the `Authorization` header, or the internal-service
 * token.
 */
export async function fetchWithinBudget(
  url: string,
  init: RequestInit = {},
  deps: FetchWithinBudgetDeps = {}
): Promise<Response> {
  const fetchImpl = deps.fetch ?? fetch;
  const budgetMs = deps.budgetMs ?? CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const callerSignal = init.signal ?? undefined;
  const connectRetry = deps.connectRetry;
  const deadlineAt = Date.now() + budgetMs;

  const controller = new AbortController();
  let settled = false;
  let timer!: ReturnType<typeof setTimeout>;
  let onCallerAbort: (() => void) | undefined;

  return new Promise<Response>((resolve, reject) => {
    const attemptInit: RequestInit = connectRetry
      ? workerConnectRequestInit({ ...init, signal: controller.signal })
      : { ...init, signal: controller.signal };

    const runAttempt = async (attempt: 1 | 2): Promise<void> => {
      try {
        if (connectRetry !== undefined && attempt === 2) {
          connectRetry.dispatched = true;
          logWorkerConnectDispatch({
            destination: connectRetry.destination,
            procedure: connectRetry.procedure,
          });
        }
        if (connectRetry !== undefined && attempt === 1) {
          const fault = localWorkerConnectFault();
          if (fault !== undefined) throw fault;
        }
        const response = await fetchImpl(url, attemptInit);
        if (connectRetry !== undefined && attempt === 2) {
          logWorkerConnectTransport({
            destination: connectRetry.destination,
            procedure: connectRetry.procedure,
            outcome: 'response',
            statusClass: statusClassOf(response.status),
          });
        }
        if (!settled) {
          settled = true;
          resolve(response);
        }
      } catch (error) {
        if (connectRetry === undefined) {
          if (!settled) {
            settled = true;
            reject(error);
          }
          return;
        }
        if (attempt === 2) {
          if (callerSignal?.aborted === true) {
            logWorkerConnectTransport({
              destination: connectRetry.destination,
              procedure: connectRetry.procedure,
              outcome: 'cancellation',
            });
          } else if (Date.now() >= deadlineAt) {
            logWorkerConnectTransport({
              destination: connectRetry.destination,
              procedure: connectRetry.procedure,
              outcome: 'expiry',
            });
          } else {
            logWorkerConnectTransport({
              destination: connectRetry.destination,
              procedure: connectRetry.procedure,
              outcome: 'error',
              ...(isConnectPhaseFailure(error) ? { failureCode: connectFailureCode(error) } : {}),
            });
          }
          if (!settled) {
            settled = true;
            reject(error);
          }
          return;
        }
        // Only the first attempt may be replayed, and only when the transport
        // confirmed that no request byte was written. The budget timer and the
        // caller's signal race the whole loop through `settled` and the shared
        // controller, so the retry never extends or resets either deadline.
        const decision = connectRetryDecision({ error, deadlineAt, signal: callerSignal });
        if (decision === 'retry') {
          void runAttempt(2);
          return;
        }
        if (!settled) {
          settled = true;
          reject(error);
        }
      }
    };

    timer = setTimeout(() => {
      // Settle the outer promise first, then abort the inner controller: this
      // preserves the timeout error even when a fetch implementation discards
      // `signal.reason` on abort.
      if (!settled) {
        settled = true;
        reject(new ServiceFetchTimeoutError(budgetMs, budgetMs, 'fetch_headers'));
      }
      controller.abort();
    }, wholeMilliseconds(budgetMs));

    onCallerAbort = () => {
      if (!settled) {
        settled = true;
        reject(callerSignal?.reason);
      }
      controller.abort(callerSignal?.reason);
    };

    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        settled = true;
        controller.abort(callerSignal.reason);
        reject(callerSignal.reason);
        return;
      }
      callerSignal.addEventListener('abort', onCallerAbort);
    }

    void runAttempt(1);
  }).finally(() => {
    clearTimeout(timer);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  });
}

/**
 * Read a bounded fetch's JSON body inside the budget the fetch already spent
 * part of.
 *
 * {@link fetchWithinBudget} settles as soon as the upstream answers with its
 * headers and then disarms its timer, so an upstream that accepts the
 * connection and stalls the body would hold the caller open with no bound at
 * all. The body is therefore read under what is left of the budget and the read
 * is abandoned when that runs out, rejecting with the same
 * {@link ServiceFetchTimeoutError} the fetch raises so one caller handles both.
 *
 * The read goes through a reader this function owns rather than
 * `response.json()`. `json()` locks the body stream for the whole read, and a
 * locked stream cannot be cancelled, so an expired read of a real `Response`
 * would leave the abandoned body being buffered for as long as the upstream
 * kept trickling it. Cancelling a reader we hold tears the stream down and ends
 * the transfer.
 *
 * `remainingBudgetMs` is what the headers left; `totalBudgetMs` is the budget
 * this read was configured with.
 *
 * The reader, the timer and the cancellation are shared with
 * {@link readTextWithinBudget} through {@link readBodyWithinBudget}, which
 * only looks at the parse and at how an untakeable body is read. A body that
 * arrived but is not JSON rejects with `SyntaxError` while every transport
 * failure keeps rejecting with {@link ServiceFetchTimeoutError} or the
 * underlying stream error.
 *
 * A body this function cannot take over — one without a stream, or one a
 * reader already holds — is read with `response.json()`, which is what the
 * callers of a JSON reader hand in.
 *
 * `signal` is the caller's own: when it aborts, the read rejects with the
 * caller's `reason` instead of the budget error and the reader this function
 * owns is cancelled.
 */
export async function readJsonWithinBudget<T = unknown>(
  response: Response,
  remainingBudgetMs: number,
  totalBudgetMs: number = remainingBudgetMs,
  signal?: AbortSignal
): Promise<T> {
  return readBodyWithinBudget(
    response,
    remainingBudgetMs,
    totalBudgetMs,
    body => body.json() as Promise<T>,
    text => JSON.parse(text) as T,
    undefined,
    signal
  );
}

/**
 * Read a bounded fetch's body to its end as text, under the same budget rule as
 * {@link readJsonWithinBudget}.
 *
 * {@link fetchWithinBudget} settles as soon as the upstream answers with its
 * headers and then disarms its timer, so an upstream that accepts the
 * connection and stalls the body would hold the caller open with no bound at
 * all. The body is therefore read under what is left of the budget and the read
 * is abandoned when that runs out, rejecting with the same
 * {@link ServiceFetchTimeoutError} the fetch raises so one caller handles both.
 *
 * The read goes through a reader this function owns rather than
 * `response.text()`. `text()` locks the body stream for the whole read, and a
 * locked stream cannot be cancelled, so an expired read of a real `Response`
 * would leave the abandoned body being buffered for as long as the upstream
 * kept trickling it. Cancelling a reader we hold tears the stream down and ends
 * the transfer.
 *
 * `remainingBudgetMs` is what the headers left; `totalBudgetMs` is the budget
 * this read was configured with.
 *
 * `maxChars` caps the result: with it set, a body the reader owns is collected
 * only up to that many characters and the reader is then cancelled, so a long
 * upstream error page is neither buffered to its end nor kept streaming after
 * the caller has all it will use; a body that cannot be taken over is read in
 * full and sliced. Without it the whole body is returned, exactly as before.
 *
 * `signal` is the caller's own: when it aborts, the read rejects with the
 * caller's `reason` instead of the budget error and the reader this function
 * owns is cancelled.
 */
export async function readTextWithinBudget(
  response: Response,
  remainingBudgetMs: number,
  totalBudgetMs: number = remainingBudgetMs,
  maxChars?: number,
  signal?: AbortSignal
): Promise<string> {
  return readBodyWithinBudget(
    response,
    remainingBudgetMs,
    totalBudgetMs,
    async body => {
      const text = await body.text();
      // A body this function cannot take over is read by the platform, so the
      // cap can only be applied to what it already returned.
      return maxChars !== undefined && text.length > maxChars ? text.slice(0, maxChars) : text;
    },
    text => text,
    maxChars,
    signal
  );
}

/**
 * Read a bounded fetch's body inside what is left of a budget, sharing the
 * reader/timer/cancel machinery between {@link readJsonWithinBudget} and
 * {@link readTextWithinBudget}.
 *
 * The reader is taken only when the body is one this function can own: a body
 * another reader already holds, or a `Response` without a stream, cannot be
 * taken over, so the wait is still bounded there but the cancellation is out of
 * reach. `readFallback` is how each public reader reads such a body, and
 * `parseText` turns what an owned reader collected into that reader's result,
 * so the parse stays on the reader's side of the race and cannot be reported as
 * a timeout.
 *
 * `remainingBudgetMs` is what the headers left; `totalBudgetMs` is the budget
 * this read was configured with.
 *
 * `maxChars` is forwarded to {@link readAllText} so an owned reader stops
 * collecting at the cap instead of buffering a body the caller will slice away.
 *
 * `signal` is the caller's abort: it settles the wait with the caller's
 * `reason` and cancels the reader this function owns, so a caller that gives up
 * is neither held to the budget nor left transferring.
 */
async function readBodyWithinBudget<T>(
  response: Response,
  remainingBudgetMs: number,
  totalBudgetMs: number,
  readFallback: (response: Response) => Promise<T>,
  parseText: (text: string) => T,
  maxChars?: number,
  signal?: AbortSignal
): Promise<T> {
  const budgetError = new ServiceFetchTimeoutError(
    remainingBudgetMs,
    totalBudgetMs,
    'response_body'
  );
  const expired = Promise.withResolvers<never>();
  // A caller can abort when no read is in flight to race the rejection, so it
  // is handled here instead of being left to whoever races it.
  const callerAbort = signal ? Promise.withResolvers<never>() : undefined;
  void callerAbort?.promise.catch(() => undefined);
  // A body another reader already holds cannot be taken over; the wait is
  // still bounded, only the cancellation is out of reach.
  const body = response.body;
  const reader = body && !body.locked && !response.bodyUsed ? body.getReader() : undefined;
  const timer = setTimeout(() => {
    if (reader) {
      void reader.cancel().catch(() => undefined);
    }
    expired.reject(budgetError);
  }, wholeMilliseconds(remainingBudgetMs));

  if (signal?.aborted) {
    clearTimeout(timer);
    if (reader) {
      void reader.cancel().catch(() => undefined);
    }
    throw signal.reason;
  }

  const cancelForCaller = () => {
    if (reader) {
      void reader.cancel().catch(() => undefined);
    }
    callerAbort?.reject(signal?.reason);
  };
  signal?.addEventListener('abort', cancelForCaller);

  try {
    const callerAbortRace = callerAbort ? [callerAbort.promise] : [];
    if (!reader) {
      return await Promise.race([readFallback(response), expired.promise, ...callerAbortRace]);
    }
    return parseText(
      await Promise.race([readAllText(reader, maxChars), expired.promise, ...callerAbortRace])
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancelForCaller);
  }
}

/**
 * Read a streamed body as text, optionally stopping at `maxChars` characters.
 *
 * Cancellation belongs to the caller when the read runs to its end: the reader
 * it passed in is the only thing that can end a stalled transfer. With a cap,
 * the loop stops as soon as the decoded text reaches it and cancels the reader
 * itself — this function owns that reader — so a long body is neither buffered
 * to its end nor left transferring after the caller has its excerpt.
 *
 * The cap counts decoded characters, so a multi-byte sequence split across
 * chunks is decoded before it is measured and never counted as fragments.
 */
async function readAllText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxChars?: number
): Promise<string> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      chunks.push(decoder.decode());
      return chunks.join('');
    }
    const chunk = decoder.decode(value, { stream: true });
    chunks.push(chunk);
    length += chunk.length;
    if (maxChars !== undefined && length >= maxChars) {
      void reader.cancel().catch(() => undefined);
      return chunks.join('').slice(0, maxChars);
    }
  }
}
