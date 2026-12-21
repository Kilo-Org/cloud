/**
 * Bounded readiness polling for the local acceptance check.
 *
 * `pnpm dev:start` returns once its services are launched, not once wrangler and
 * Next.js accept requests, so a check that probes once races the startup and
 * reports a healthy stack as stopped. Wait for the port, then report a distinct
 * readiness timeout if it never answers.
 */

export type WaitForHttpOptions = {
  /** Total wait before the readiness timeout. */
  timeoutMs?: number;
  /** Delay between attempts. */
  intervalMs?: number;
  /** Called once, when the first attempt found the service not ready. */
  onWait?: (message: string) => void;
  /** Treat any HTTP answer as ready; use for a server with no health route. */
  requireOk?: boolean;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

const DEFAULT_TIMEOUT_MS = 240_000;
const DEFAULT_INTERVAL_MS = 1_000;
const PROBE_TIMEOUT_MS = 5_000;

export async function waitForHttp(
  url: string,
  label: string,
  options: WaitForHttpOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;
  let waited = false;

  while (true) {
    const probeBudget = Math.max(1, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now()));
    try {
      const response = await fetchImpl(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(probeBudget),
      });
      if (options.requireOk === false || response.ok) return;
    } catch {
      // Not listening or not answering yet.
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `${label} did not become ready at ${url} within ${timeoutMs}ms. ` +
          'The local stack may still be starting: check `pnpm dev:status --json` and the service log under `dev/logs/`. ' +
          'If it is not running, start it with `KILO_PORT_OFFSET=auto pnpm dev:start --no-attach cloud-agent`.'
      );
    }
    if (!waited) {
      waited = true;
      options.onWait?.(`waiting for ${label} at ${url}...`);
    }
    await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  }
}
