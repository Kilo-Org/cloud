import 'server-only';
import {
  DISCORD_RUN_STREAM_PATHS,
  discordStreamTicket,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { StsCallerConfigError, stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';

export class DiscordRunStreamError extends Error {
  /** True for network failures, timeouts, 429 and 5xx; a permanent refusal fails at once. */
  readonly retryable: boolean;

  constructor(retryable: boolean) {
    super('Discord session stream authorization is unavailable.');
    this.retryable = retryable;
  }
}

export async function issueDiscordRunStreamTicket(reference: string): Promise<string> {
  const unavailable = (retryable: boolean) => new DiscordRunStreamError(retryable);
  const environment = utsDeploymentEnvironment();
  if (environment === null) throw unavailable(false);
  const path = '/internal/discord-stream/issue';
  const request = { audience: 'uts', scope: DISCORD_RUN_STREAM_PATHS[path] } as const;
  const budget = CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const signal = AbortSignal.timeout(budget);
  try {
    const caller = await untilAborted(stsCallerToken(environment, request), signal, () =>
      unavailable(true)
    );
    const response = await fetch(new URL(path, UTS_ENDPOINTS[environment].issuer), {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: { authorization: `Bearer ${caller}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reference }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw unavailable(response.status === 429 || response.status >= 500);
    }
    const parsed = discordStreamTicket.safeParse(
      JSON.parse(await readTextWithinBudget(response, budget, budget, 2048, signal))
    );
    if (!parsed.success) throw unavailable(false);
    return parsed.data.ticket;
  } catch (error) {
    if (error instanceof DiscordRunStreamError) throw error;
    // A local run without its loopback STS is a configuration error, not a transient failure.
    if (error instanceof StsCallerConfigError) throw unavailable(false);
    // A failed fetch, timeout or unreadable body is transient; a malformed ticket is not.
    throw unavailable(true);
  }
}
