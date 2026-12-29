import {
  ServiceTokenError,
  workerServiceTokensFor,
  type MintBinding,
  type ServiceTokenRequest,
} from '@kilocode/service-token-client';
import {
  STS_WEB_CODE_REVIEWS_HEALTH_READ,
  STS_WEB_DISPATCH_HEALTH_READ,
  STS_WEB_UPTIME_READ,
  WEB_HEALTH_OUTCOME_HEADER,
  brokerProofFromEnv,
  type BrokerProofEnv,
  type WebHealthOutcome,
} from '@kilocode/sts-contracts';
import { isWebProductionOrigin } from '@kilocode/worker-utils/web-internal-credential';

type Env = BrokerProofEnv & {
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
  {
    name: 'code_reviews',
    path: '/api/code-reviews/up',
    token: STS_WEB_CODE_REVIEWS_HEALTH_READ,
  },
  {
    name: 'dispatch',
    path: '/api/cloud-agent/dispatch-health',
    token: STS_WEB_DISPATCH_HEALTH_READ,
  },
];

/**
 * The endpoint's own verdict, or `probe_error` when the read never reached it: a refused
 * credential or an STS key-set fault answers before the route runs, so its status and a missing
 * outcome header are not the endpoint's answer.
 */
type ProbeOutcome = WebHealthOutcome | 'probe_error';

/**
 * Why a mint failed, from the token client's closed reason. A denied token needs a policy,
 * identity or code change; waiting does not help. Never the error's message or cause.
 */
function mintFailure(error: unknown): 'sts_denied' | 'sts_unavailable' | 'sts_error' {
  if (!(error instanceof ServiceTokenError)) return 'sts_error';
  return error.reason === 'denied' ? 'sts_denied' : 'sts_unavailable';
}

/**
 * Why a fetch failed, from a closed set. Never the error's message or cause.
 */
function fetchFailure(error: unknown): 'timeout' | 'network_error' | 'fetch_error' {
  // AbortSignal.timeout() and aborted fetches reject with a DOMException, which is not an Error
  // subclass in every runtime (for example Workers). Read only the closed name field.
  const name =
    typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  return error instanceof TypeError ? 'network_error' : 'fetch_error';
}

/** Probes one endpoint and reports its own outcome; a failure never stops the other probes. */
async function probe(
  env: Env,
  ctx: ExecutionContext,
  { name, path, token }: Probe
): Promise<ProbeOutcome> {
  let stage: 'mint' | 'fetch' = 'mint';
  let response: Response;
  try {
    const bearer = await workerServiceTokensFor(env.STS, {
      brokerProof: brokerProofFromEnv(env, 'web-health-check', 'production'),
    }).get(token, ctx);
    stage = 'fetch';
    response = await fetch(new URL(path, env.WEB_APP_ORIGIN), {
      headers: { Authorization: `Bearer ${bearer}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    const fields =
      stage === 'mint'
        ? {
            event: 'web_health_probe',
            probe: name,
            outcome: 'probe_error',
            stage,
            reason: mintFailure(error),
          }
        : {
            event: 'web_health_probe',
            probe: name,
            outcome: 'probe_error',
            stage,
            reason: fetchFailure(error),
          };
    console.log(JSON.stringify(fields));
    return 'probe_error';
  }
  const verdict = response.headers.get(WEB_HEALTH_OUTCOME_HEADER);
  // The route states its verdict beside the status it has always answered with, so a 503 an earlier
  // layer produced and a 200 that completed without a verdict are never read as healthy.
  let outcome: ProbeOutcome = 'probe_error';
  if (verdict === 'healthy' && response.status === 200) outcome = 'healthy';
  else if (verdict === 'unhealthy' && response.status === 503) outcome = 'unhealthy';
  else if (verdict === 'indeterminate' && response.status === 200) outcome = 'indeterminate';
  console.log(
    JSON.stringify({ event: 'web_health_probe', probe: name, status: response.status, outcome })
  );
  // The verdict is the header; discarding the unused body is best-effort cleanup.
  await response.body?.cancel().catch(() => {});
  return outcome;
}

export default {
  async scheduled(_controller, env, ctx) {
    if (env.WEB_HEALTH_CHECK_ENABLED !== 'true') return;
    // Every token is scoped to the web app's production origin: never mint for another target.
    if (!isWebProductionOrigin(env.WEB_APP_ORIGIN)) {
      console.log(
        JSON.stringify({ event: 'web_health_probe', outcome: 'probe_error', stage: 'origin' })
      );
      throw new Error('Web health probe failed during origin');
    }
    const outcomes = await Promise.all(PROBES.map(entry => probe(env, ctx, entry)));
    // `indeterminate` is the endpoint's own fail-open verdict: reported, but not a failed run. A
    // sustained one still fails the healthy-run monitor; a single one must not page.
    const failed = PROBES.filter(
      (_, index) => outcomes[index] === 'unhealthy' || outcomes[index] === 'probe_error'
    ).map(entry => entry.name);
    if (failed.length > 0) throw new Error(`Web health probe: ${failed.join(', ')}`);
  },
} satisfies ExportedHandler<Env>;
