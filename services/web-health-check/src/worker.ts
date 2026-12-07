import {
  workerServiceTokensFor,
  type MintBinding,
  type ServiceTokenRequest,
} from '@kilocode/service-token-client';
import {
  STS_WEB_CODE_REVIEWS_HEALTH_READ,
  STS_WEB_DISPATCH_HEALTH_READ,
  STS_WEB_UPTIME_READ,
} from '@kilocode/sts-contracts';
import { isWebProductionOrigin } from '@kilocode/worker-utils/web-internal-credential';

type Env = {
  STS: MintBinding;
  WEB_HEALTH_CHECK_ENABLED: string;
  WEB_APP_ORIGIN: string;
};

/** One endpoint this Worker probes, the path it reads and the STS scope that admits the read. */
type Probe = { readonly name: string; readonly path: string; readonly token: ServiceTokenRequest };

/**
 * The three web app health endpoints whose external uptime monitors each held a static bearer
 * secret. Each read mints its own scoped token: no scope admits another probe.
 */
const PROBES: readonly Probe[] = [
  { name: 'uptime', path: '/api/up', token: STS_WEB_UPTIME_READ },
  { name: 'code_reviews', path: '/api/code-reviews/up', token: STS_WEB_CODE_REVIEWS_HEALTH_READ },
  {
    name: 'dispatch',
    path: '/api/cloud-agent/dispatch-health',
    token: STS_WEB_DISPATCH_HEALTH_READ,
  },
];

/** Probes one endpoint and reports its own outcome; a failure never stops the other probes. */
async function probe(
  env: Env,
  ctx: ExecutionContext,
  { name, path, token }: Probe
): Promise<boolean> {
  let stage: 'mint' | 'fetch' = 'mint';
  let response: Response;
  try {
    const bearer = await workerServiceTokensFor(env.STS).get(token, ctx);
    stage = 'fetch';
    response = await fetch(new URL(path, env.WEB_APP_ORIGIN), {
      headers: { Authorization: `Bearer ${bearer}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    console.log(
      JSON.stringify({ event: 'web_health_probe', probe: name, outcome: 'failed', stage })
    );
    return false;
  }
  // Each endpoint answers 200 when healthy and 503 with its own unhealthy verdict; any other
  // status is a failed read, such as a refused credential or a deployment error.
  const outcome =
    response.status === 200 ? 'healthy' : response.status === 503 ? 'unhealthy' : 'failed';
  console.log(
    JSON.stringify({ event: 'web_health_probe', probe: name, status: response.status, outcome })
  );
  // The verdict is the status; discarding the unused body is best-effort cleanup.
  await response.body?.cancel().catch(() => {});
  return outcome === 'healthy';
}

export default {
  async scheduled(_controller, env, ctx) {
    if (env.WEB_HEALTH_CHECK_ENABLED !== 'true') return;
    // Every token is scoped to the web app's production origin: never mint for another target.
    if (!isWebProductionOrigin(env.WEB_APP_ORIGIN)) {
      console.log(
        JSON.stringify({ event: 'web_health_probe', outcome: 'failed', stage: 'origin' })
      );
      throw new Error('Web health probe failed during origin');
    }
    const healthy = await Promise.all(PROBES.map(entry => probe(env, ctx, entry)));
    const failed = PROBES.filter((_, index) => !healthy[index]).map(entry => entry.name);
    if (failed.length > 0) throw new Error(`Web health probe: ${failed.join(', ')}`);
  },
} satisfies ExportedHandler<Env>;
