import 'server-only';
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
} from '@kilocode/web-shared/lib/worker-connect-retry';
import {
  currentWorkerCallScope,
  WORKER_CALL_EXPIRY_TOLERANCE_MS,
  type WorkerCallBudget,
  type WorkerCallScope,
} from './worker-call-scope';

/**
 * The absolute deadline that governs one attempt: the whole-call deadline for
 * both attempts, or, when the caller has none, the replay cutoff for the
 * second attempt only. The first attempt then keeps the response wait it had.
 */
function deadlineForAttempt(budget: WorkerCallBudget, attempt: 1 | 2): number | undefined {
  if (attempt === 1) return budget.deadlineAt;
  return budget.deadlineAt ?? budget.replayDeadlineAt;
}

/**
 * The signal for one attempt. Both attempts derive from the same absolute
 * deadline, so the second never resets it. The caller's own signal is always
 * included.
 */
function attemptSignal(
  budget: WorkerCallBudget,
  attempt: 1 | 2,
  operationSignal: AbortSignal | undefined
): AbortSignal | undefined {
  const deadlineAt = deadlineForAttempt(budget, attempt);
  const signals: AbortSignal[] = [];
  if (operationSignal !== undefined) signals.push(operationSignal);
  if (budget.signal !== undefined) signals.push(budget.signal);
  if (deadlineAt !== undefined) {
    signals.push(AbortSignal.timeout(wholeMilliseconds(deadlineAt - Date.now())));
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

function logTransportFailure(scope: WorkerCallScope, error: unknown): void {
  const deadlineAt = deadlineForAttempt(scope.budget, 2);
  if (deadlineAt !== undefined && Date.now() + WORKER_CALL_EXPIRY_TOLERANCE_MS >= deadlineAt) {
    logWorkerConnectTransport({
      destination: scope.destination,
      procedure: scope.procedure,
      outcome: 'expiry',
    });
    return;
  }

  if (scope.budget.signal?.aborted === true) {
    logWorkerConnectTransport({
      destination: scope.destination,
      procedure: scope.procedure,
      outcome: 'cancellation',
    });
    return;
  }

  logWorkerConnectTransport({
    destination: scope.destination,
    procedure: scope.procedure,
    outcome: 'error',
    ...(isConnectPhaseFailure(error) ? { failureCode: connectFailureCode(error) } : {}),
  });
}

/**
 * Wrap one outbound transport so an eligible call is retried once when the
 * connection proved it delivered nothing.
 *
 * Eligibility and the budget come from {@link currentWorkerCallScope}, which
 * only an eligible client method creates. The transport itself starts no
 * clock: it derives each attempt's signal from the scope's absolute deadline,
 * so a replay can never extend or reset the caller's window. The scope's
 * `httpLink` operation signal is composed in as well.
 *
 * The retry lives at the transport, not in a router: `httpLink` hands this
 * function the URL string and the init it would have fetched, and the wrapped
 * `fetch` sees the raw rejection before `httpLink` turns it into a
 * `TRPCClientError`.
 */
export function createConnectRetryFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const scope = currentWorkerCallScope();
    if (
      scope === undefined ||
      (scope.budget.deadlineAt === undefined && scope.budget.replayDeadlineAt === undefined)
    ) {
      return fetchImpl(input, init);
    }

    const operationSignal = init?.signal ?? undefined;

    // A spent whole-call deadline must not start a fetch: `AbortSignal.timeout(0)`
    // is scheduled rather than already aborted, so the request would still be
    // written before the timer fires. The keyed mobile create uses this path.
    if (scope.budget.deadlineAt !== undefined && Date.now() >= scope.budget.deadlineAt) {
      throw new DOMException('The Worker call deadline expired', 'TimeoutError');
    }

    const attempt = async (which: 1 | 2): Promise<Response> => {
      if (which === 2) {
        scope.retryDispatched = true;
        logWorkerConnectDispatch({
          destination: scope.destination,
          procedure: scope.procedure,
        });
      }
      if (which === 1) {
        const fault = localWorkerConnectFault();
        if (fault !== undefined) throw fault;
      }
      const signal = attemptSignal(scope.budget, which, operationSignal);
      const requestInit = workerConnectRequestInit({
        ...init,
        ...(signal === undefined ? {} : { signal }),
      });
      return fetchImpl(input, requestInit);
    };

    try {
      return await attempt(1);
    } catch (error) {
      const decision = connectRetryDecision({
        error,
        deadlineAt: scope.budget.deadlineAt ?? scope.budget.replayDeadlineAt,
        signal: scope.budget.signal,
      });
      if (decision !== 'retry') throw error;

      try {
        const response = await attempt(2);
        logWorkerConnectTransport({
          destination: scope.destination,
          procedure: scope.procedure,
          outcome: 'response',
          statusClass: statusClassOf(response.status),
        });
        return response;
      } catch (retryError) {
        logTransportFailure(scope, retryError);
        throw retryError;
      }
    }
  };
}
