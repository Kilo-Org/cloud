import {
  AUTO_ROUTING_ADMIN_SENDER_AUTH,
  AUTO_ROUTING_BENCHMARK_ADMIN_SENDER_AUTH,
  AUTO_ROUTING_BENCHMARK_WORKER_URL,
  AUTO_ROUTING_WORKER_URL,
  WEB_ROUTING_TABLES_SENDER_AUTH,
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
  serviceSenderRefusalMessage,
  type ServiceSenderAuth,
  type VercelRuntime,
} from '@kilocode/web-shared/lib/service-sender-auth';

/**
 * The web app's auto-routing sender (`auto-routing-sender.ts` in web-shared), installed by
 * `src/instrumentation.ts`. Its switches (`packages/web-shared/src/lib/service-sender-auth.ts`),
 * set on `kilocode-app`:
 * - `AUTO_ROUTING_ADMIN_SENDER_AUTH`: auto-routing `/admin/*`, `auto-routing:admin.read` (GET) or
 *   `auto-routing:admin.write` (PUT);
 * - `AUTO_ROUTING_BENCHMARK_ADMIN_SENDER_AUTH`: the benchmark `/admin/*` routes outside the
 *   routing tables, `auto-routing-benchmark:admin.read` or `admin.write` per the Worker's
 *   `GOVERNED_ROUTES`;
 * - `WEB_ROUTING_TABLES_SENDER_AUTH`: the benchmark routing-table reads,
 *   `auto-routing-benchmark:routing-tables.read`.
 * Production pins `sts` whatever the switch says: both receivers accept only the scoped STS token
 * there, so the switches govern the other deployments. Outside production `legacy` (also when
 * unset) sends the internal secret as before, and explicit `sts` sends only an STS token of the
 * route's scope in local development (neither Worker has a staging deployment), and only to the
 * receiver's own origin: `https://auto-routing.kiloapps.io` or
 * `https://auto-routing-benchmark.kiloapps.io` in production, the local Worker on loopback in
 * development. Any other value or destination sends nothing. The web app sends no `POST /decide`,
 * so that route keeps the secret.
 */
type WebVariable =
  | 'AUTO_ROUTING_ADMIN_SENDER_AUTH'
  | 'AUTO_ROUTING_BENCHMARK_ADMIN_SENDER_AUTH'
  | 'WEB_ROUTING_TABLES_SENDER_AUTH';

const WEB_SWITCHES: Partial<Record<AutoRoutingSenderRoute, WebVariable>> = {
  adminRead: 'AUTO_ROUTING_ADMIN_SENDER_AUTH',
  adminWrite: 'AUTO_ROUTING_ADMIN_SENDER_AUTH',
  benchmarkAdminRead: 'AUTO_ROUTING_BENCHMARK_ADMIN_SENDER_AUTH',
  benchmarkAdminWrite: 'AUTO_ROUTING_BENCHMARK_ADMIN_SENDER_AUTH',
  benchmarkRoutingTablesRead: 'WEB_ROUTING_TABLES_SENDER_AUTH',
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

/** Refusals already reported: a misconfigured switch logs once per process, not per request. */
const reported = new Set<string>();

function refusedOnce(variable: WebVariable, reason: string, message: string) {
  const key = `${variable} ${reason}`;
  if (!reported.has(key)) {
    reported.add(key);
    // The switch and the reason; never a credential.
    console.error(`auto-routing sender: ${message}; requests refused`, { variable, reason });
  }
  return { kind: 'unavailable', reason: 'misconfigured' } as const;
}

/**
 * The web app's sender. Each switch is resolved once, here, against its configured Worker URL; a
 * request then checks its own destination against the receiver's origin. Under `sts` a request
 * waits for one mint at most until its own deadline (`signal`), as the code review and session
 * ingest senders do; without a token it is not sent.
 */
export function createWebAutoRoutingSender(
  runtime: VercelRuntime = process.env
): AutoRoutingSender {
  // Production pins STS; a preview or custom environment keeps its switch (and `sts` is refused
  // there by `resolveServiceSenderAuth`).
  const production =
    runtime.VERCEL_ENV === 'production' && runtime.VERCEL_TARGET_ENV === 'production';
  const resolve = (auth: string | undefined, url: string) =>
    resolveServiceSenderAuth({ auth: production ? 'sts' : auth, url, runtime });
  const senders: Record<WebVariable, ServiceSenderAuth> = {
    AUTO_ROUTING_ADMIN_SENDER_AUTH: resolve(
      AUTO_ROUTING_ADMIN_SENDER_AUTH,
      AUTO_ROUTING_WORKER_URL
    ),
    AUTO_ROUTING_BENCHMARK_ADMIN_SENDER_AUTH: resolve(
      AUTO_ROUTING_BENCHMARK_ADMIN_SENDER_AUTH,
      AUTO_ROUTING_BENCHMARK_WORKER_URL
    ),
    WEB_ROUTING_TABLES_SENDER_AUTH: resolve(
      WEB_ROUTING_TABLES_SENDER_AUTH,
      AUTO_ROUTING_BENCHMARK_WORKER_URL
    ),
  };
  return async (route, { url, signal }) => {
    const variable = WEB_SWITCHES[route];
    if (variable === undefined) return { kind: 'legacy' };
    const sender = senders[variable];
    if (sender.kind === 'legacy') return { kind: 'legacy' };
    if (sender.kind === 'refused') {
      return refusedOnce(
        variable,
        sender.reason,
        serviceSenderRefusalMessage(variable, sender.reason)
      );
    }
    // Local development reads staging STS, against the local Worker on loopback.
    const environment: AutoRoutingReceiverEnvironment =
      sender.environment === 'production' ? 'production' : 'staging';
    if (!isAutoRoutingReceiverOrigin(route, url, environment)) {
      return refusedOnce(variable, 'origin_mismatch', 'destination is not the receiver origin');
    }
    try {
      const headers = await withinAbort(
        serviceSenderHeaders({
          sender,
          variable,
          label: 'auto-routing sender',
          request: AUTO_ROUTING_SENDER_SCOPES[route],
          // Unreachable: a `legacy` switch returned above.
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
