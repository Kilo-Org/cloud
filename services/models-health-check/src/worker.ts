import {
  createWorkerServiceTokens,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import { MODELS_HEALTH_OUTCOME_HEADER, STS_WEB_MODELS_HEALTH_READ } from '@kilocode/sts-contracts';

type Env = {
  STS: MintBinding;
  MODELS_HEALTH_CHECK_ENABLED: string;
  WEB_APP_ORIGIN: string;
};

let tokens: { binding: MintBinding; client: ServiceTokens } | undefined;

export default {
  async scheduled(_controller, env, ctx) {
    if (env.MODELS_HEALTH_CHECK_ENABLED !== 'true') return;
    let stage: 'mint' | 'fetch' = 'mint';
    let response: Response;
    try {
      if (tokens?.binding !== env.STS) {
        tokens = { binding: env.STS, client: createWorkerServiceTokens(env.STS) };
      }
      const token = await tokens.client.get(STS_WEB_MODELS_HEALTH_READ, ctx);
      stage = 'fetch';
      response = await fetch(new URL('/api/models/up', env.WEB_APP_ORIGIN), {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      console.log(JSON.stringify({ event: 'models_health_probe', outcome: 'failed', stage }));
      throw new Error(`Model health probe failed during ${stage}`);
    }
    const verdict = response.headers.get(MODELS_HEALTH_OUTCOME_HEADER);
    let outcome = 'failed';
    if (response.status === 200) outcome = verdict === 'healthy' ? 'healthy' : 'indeterminate';
    else if (response.status === 503 && verdict === 'unhealthy') outcome = 'unhealthy';
    console.log(JSON.stringify({ event: 'models_health_probe', status: response.status, outcome }));
    // The verdict comes from headers; discarding the unused body is best-effort cleanup.
    await response.body?.cancel().catch(() => {});
    if (outcome !== 'healthy') throw new Error(`Model health probe: ${outcome}`);
  },
} satisfies ExportedHandler<Env>;
