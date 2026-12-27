import { workerServiceTokensFor, type MintBinding } from '@kilocode/service-token-client';
import {
  MODELS_HEALTH_OUTCOME_HEADER,
  STS_WEB_MODELS_HEALTH_READ,
  brokerProofFromEnv,
  classifyWebHealthResponse,
  type BrokerProofEnv,
  type WebHealthOutcome,
} from '@kilocode/sts-contracts';
import { sanitizedExceptionName } from '@kilocode/worker-utils/scheduled-job-observability';
import { isWebProductionOrigin } from '@kilocode/worker-utils/web-internal-credential';

type Env = BrokerProofEnv & {
  STS: MintBinding;
  MODELS_HEALTH_CHECK_ENABLED: string;
  WEB_APP_ORIGIN: string;
};

export default {
  async scheduled(_controller, env, ctx) {
    if (env.MODELS_HEALTH_CHECK_ENABLED !== 'true') return;
    // The token is scoped to the web app's production origin: never mint it for another target.
    if (!isWebProductionOrigin(env.WEB_APP_ORIGIN)) {
      console.log(
        JSON.stringify({ event: 'models_health_probe', outcome: 'failed', stage: 'origin' })
      );
      throw new Error('Model health probe failed during origin');
    }
    let stage: 'mint' | 'fetch' = 'mint';
    let response: Response;
    try {
      const token = await workerServiceTokensFor(env.STS, {
        brokerProof: brokerProofFromEnv(env, 'models-health-check', 'production'),
      }).get(STS_WEB_MODELS_HEALTH_READ, ctx);
      stage = 'fetch';
      response = await fetch(new URL('/api/models/up', env.WEB_APP_ORIGIN), {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      console.log(
        JSON.stringify({
          event: 'models_health_probe',
          outcome: 'failed',
          stage,
          exception_name: sanitizedExceptionName(error),
        })
      );
      throw new Error(`Model health probe failed during ${stage}`, { cause: error });
    }
    const outcome: WebHealthOutcome | 'failed' =
      classifyWebHealthResponse(
        response.status,
        response.headers.get(MODELS_HEALTH_OUTCOME_HEADER)
      ) ?? 'failed';
    console.log(JSON.stringify({ event: 'models_health_probe', status: response.status, outcome }));
    // The verdict comes from headers; discarding the unused body is best-effort cleanup.
    await response.body?.cancel().catch(() => {});
    if (outcome !== 'healthy') throw new Error(`Model health probe: ${outcome}`);
  },
} satisfies ExportedHandler<Env>;
