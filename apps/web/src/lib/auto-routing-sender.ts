import {
  AUTO_ROUTING_BENCHMARK_WORKER_URL,
  AUTO_ROUTING_WORKER_URL,
} from '@kilocode/web-shared/lib/config.server';
import {
  isAutoRoutingReceiverOrigin,
  type AutoRoutingReceiverEnvironment,
  type AutoRoutingSender,
  type AutoRoutingSenderRoute,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-sender';
import { AUTO_ROUTING_SENDER_SCOPES } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-sender-scopes';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
  type ServiceSenderAuth,
  type VercelRuntime,
} from '@kilocode/web-shared/lib/service-sender-auth';

/**
 * The web app's auto-routing sender (`auto-routing-sender.ts` in web-shared), installed by
 * `src/instrumentation.ts`. Both receivers admit only the scoped STS token in every environment,
 * so every route here sends one: production mints from production STS for the receiver's own
 * origin (`https://auto-routing.kiloapps.io` or `https://auto-routing-benchmark.kiloapps.io`), and
 * a local development run from the loopback STS to the local Worker on loopback (neither Worker
 * has a staging deployment). Any other destination sends nothing. The web app sends no
 * `POST /decide`, so that route is not sent.
 */
type WebReceiver = 'auto-routing' | 'auto-routing-benchmark';

const WEB_ROUTES: Partial<Record<AutoRoutingSenderRoute, WebReceiver>> = {
  adminRead: 'auto-routing',
  adminWrite: 'auto-routing',
  benchmarkAdminRead: 'auto-routing-benchmark',
  benchmarkAdminWrite: 'auto-routing-benchmark',
  benchmarkRoutingTablesRead: 'auto-routing-benchmark',
};

const RECEIVER_URLS: Record<WebReceiver, string> = {
  'auto-routing': AUTO_ROUTING_WORKER_URL,
  'auto-routing-benchmark': AUTO_ROUTING_BENCHMARK_WORKER_URL,
};

/** `work`, or `'aborted'` when `signal` aborts first; always removes its listener. */
async function withinAbort<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T | 'aborted'> {
  if (signal === undefined) return work;
  const ended = Promise.withResolvers<'aborted'>();
  const onAbort = () => ended.resolve('aborted');
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  // A work that rejects after the abort won must not surface as an unhandled rejection.
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, ended.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Refusals already reported: a refused receiver logs once per process, not per request. */
const reported = new Set<string>();

function refusedOnce(receiver: WebReceiver, reason: string, message: string) {
  const key = `${receiver} ${reason}`;
  if (!reported.has(key)) {
    reported.add(key);
    // The receiver and the reason; never a credential.
    console.error(`auto-routing sender: ${message}; requests refused`, { receiver, reason });
  }
  return { kind: 'unavailable', reason: 'misconfigured' } as const;
}

/**
 * The web app's sender. Each receiver's sender is resolved once, here, against its configured
 * Worker URL; a request then checks its own destination against the receiver's origin. A request
 * waits for one mint at most until its own deadline (`signal`), as the code review and session
 * ingest senders do; without a token it is not sent.
 */
export function createWebAutoRoutingSender(
  runtime: VercelRuntime = process.env
): AutoRoutingSender {
  const senders: Record<WebReceiver, ServiceSenderAuth> = {
    'auto-routing': resolveServiceSenderAuth({
      auth: 'sts',
      url: RECEIVER_URLS['auto-routing'],
      runtime,
    }),
    'auto-routing-benchmark': resolveServiceSenderAuth({
      auth: 'sts',
      url: RECEIVER_URLS['auto-routing-benchmark'],
      runtime,
    }),
  };
  return async (route, { url, signal }) => {
    const receiver = WEB_ROUTES[route];
    if (receiver === undefined) return { kind: 'unavailable', reason: 'misconfigured' };
    const sender = senders[receiver];
    if (sender.kind !== 'sts') {
      return refusedOnce(
        receiver,
        sender.kind === 'refused' ? sender.reason : 'invalid_auth',
        `the ${receiver} receiver refuses the sender`
      );
    }
    // Local development reads staging STS, against the local Worker on loopback.
    const environment: AutoRoutingReceiverEnvironment =
      sender.environment === 'production' ? 'production' : 'staging';
    if (!isAutoRoutingReceiverOrigin(route, url, environment)) {
      return refusedOnce(receiver, 'origin_mismatch', 'destination is not the receiver origin');
    }
    try {
      const headers = await withinAbort(
        serviceSenderHeaders({
          sender,
          variable: receiver,
          label: 'auto-routing sender',
          request: AUTO_ROUTING_SENDER_SCOPES[route],
          // Unreachable: both receivers admit only STS and have no legacy arm.
          legacyHeaders: async () => ({}),
        }),
        signal
      );
      return headers === 'aborted' || headers.Authorization === undefined
        ? { kind: 'unavailable', reason: 'token_unavailable' }
        : { kind: 'sts', authorization: headers.Authorization };
    } catch {
      // `serviceSenderHeaders` logged the token failure.
      return { kind: 'unavailable', reason: 'token_unavailable' };
    }
  };
}
