import 'server-only';
import {
  DISCORD_RUN_STREAM_PATHS,
  discordStreamTicket,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';

export async function issueDiscordRunStreamTicket(reference: string): Promise<string> {
  const unavailable = () => new Error('Discord session stream authorization is unavailable.');
  const environment = utsDeploymentEnvironment();
  if (!environment || environment === 'staging') throw unavailable();
  const localSts = environment === 'development' ? getEnvVariable('STS_URL') : undefined;
  if (
    environment === 'development' &&
    !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(localSts ?? '')
  ) {
    throw unavailable();
  }
  const path = '/internal/discord-stream/issue';
  const request = { audience: 'uts', scope: DISCORD_RUN_STREAM_PATHS[path] } as const;
  const budget = CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const signal = AbortSignal.timeout(budget);
  try {
    const caller = await untilAborted(
      localSts ? stsServiceTokenFrom(localSts, request) : stsServiceToken('production', request),
      signal,
      unavailable
    );
    const response = await fetch(new URL(path, UTS_ENDPOINTS[environment].issuer), {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: { authorization: `Bearer ${caller}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reference }),
    });
    if (!response.ok) throw unavailable();
    const parsed = discordStreamTicket.safeParse(
      JSON.parse(await readTextWithinBudget(response, budget, budget, 2048, signal))
    );
    if (!parsed.success) throw unavailable();
    return parsed.data.ticket;
  } catch {
    throw unavailable();
  }
}
