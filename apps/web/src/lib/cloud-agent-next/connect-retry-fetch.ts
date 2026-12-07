import 'server-only';
import { CONTROL_PLANE_DEADLINE_MS } from '@kilocode/event-service';
import {
  connectFailureCode,
  connectRetryDecision,
  isConnectPhaseFailure,
  localWorkerConnectFault,
  logWorkerConnectRetry,
  workerConnectRequestInit,
} from '@kilocode/web-shared/lib/worker-connect-retry';

const DESTINATION = 'cloud-agent-next' as const;

/** Read-only procedures whose replay cannot create or change Worker state. */
const RETRYABLE_READ_PROCEDURES: Record<string, true> = {
  getWakeup: true,
  getAgentBoard: true,
  getBackgroundActivity: true,
};

/**
 * The tRPC procedure path of one `httpLink` URL. `httpLink` builds
 * `<base>/trpc/<procedure>` (the input of a query rides in the query string),
 * so the path is the only part this module needs; the URL is never logged.
 */
function procedureOf(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const marker = '/trpc/';
    const at = pathname.indexOf(marker);
    if (at === -1) return '';
    return pathname.slice(at + marker.length).replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/**
 * `prepareSession` is a mutation, but it is replay-safe only under the Worker's
 * ledger rule (`session-prepare.ts`): the request must carry `autoInitiate:
 * true` and a stable `operationKey`. Without both, a second request could
 * create a second session, so the call stays single-attempt. The body is the
 * plain JSON `httpLink` sends; it is inspected, never logged.
 */
function prepareSessionIsReplaySafe(init: RequestInit | undefined): boolean {
  if (typeof init?.body !== 'string') return false;
  try {
    const input = JSON.parse(init.body) as { autoInitiate?: unknown; operationKey?: unknown };
    return (
      input.autoInitiate === true &&
      typeof input.operationKey === 'string' &&
      input.operationKey.length > 0
    );
  } catch {
    return false;
  }
}

function retryableProcedure(url: string, init: RequestInit | undefined): string | undefined {
  const procedure = procedureOf(url);
  if (RETRYABLE_READ_PROCEDURES[procedure] === true) return procedure;
  if (procedure === 'prepareSession' && prepareSessionIsReplaySafe(init)) return procedure;
  return undefined;
}

/**
 * Wrap one outbound transport so an eligible call is retried once when the
 * connection proved it delivered nothing.
 *
 * The retry lives at the transport, not in a router: `httpLink` hands this
 * function the URL string and the init it would have fetched, and the wrapped
 * `fetch` sees the raw rejection before `httpLink` turns it into a
 * `TRPCClientError`.
 *
 * Both attempts live inside the control plane's 15-second deadline, which is
 * the only deadline this client has. The first attempt's connect is bounded by
 * the shared connect limit, so the retry starts early; the deadline check only
 * refuses a retry that could not be useful. An abort on the caller's signal
 * refuses it too.
 */
export function createConnectRetryFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : undefined;
    // `httpLink` passes a URL string and a replayable string body. A `Request`
    // input could carry a consumed stream, so it stays single-attempt.
    const procedure = url === undefined ? undefined : retryableProcedure(url, init);
    if (procedure === undefined) return fetchImpl(input, init);

    const deadlineAt = Date.now() + CONTROL_PLANE_DEADLINE_MS;
    const requestInit = workerConnectRequestInit(init ?? {});

    const attempt = async (which: 1 | 2): Promise<Response> => {
      if (which === 1) {
        const fault = localWorkerConnectFault();
        if (fault !== undefined) throw fault;
      }
      return fetchImpl(input, requestInit);
    };

    try {
      return await attempt(1);
    } catch (error) {
      const decision = connectRetryDecision({
        error,
        deadlineAt,
        signal: requestInit.signal ?? undefined,
      });
      if (decision !== 'retry') {
        if (decision === 'cancelled' || decision === 'deadline') {
          logWorkerConnectRetry({
            destination: DESTINATION,
            procedure,
            attempts: 1,
            outcome: 'skipped',
            skippedReason: decision,
            failureCode: connectFailureCode(error),
          });
        }
        throw error;
      }

      try {
        const response = await attempt(2);
        logWorkerConnectRetry({
          destination: DESTINATION,
          procedure,
          attempts: 2,
          outcome: 'recovered',
        });
        return response;
      } catch (retryError) {
        logWorkerConnectRetry({
          destination: DESTINATION,
          procedure,
          attempts: 2,
          outcome: 'failed',
          ...(isConnectPhaseFailure(retryError)
            ? { failureCode: connectFailureCode(retryError) }
            : {}),
        });
        throw retryError;
      }
    }
  };
}
