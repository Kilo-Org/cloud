import {
  LATENCY_INGEST_DEPLOYMENTS,
  stsFeedAuthFromEnv,
  type UtsFeedBinding,
} from '@kilocode/worker-uts-auth';
import { handleLatencyIngest } from './ingest.js';
import { readLatencyIngestSecret, type LatencyIngestSecretsEnv } from './secrets.js';

export type LatencyIngestEnv = {
  LATENCY_RATE_LIMITER: RateLimit;
  MIN_APP_VERSION: string;
  UTS_FEED?: UtsFeedBinding;
} & LatencyIngestSecretsEnv;

export default {
  async fetch(request: Request, env: LatencyIngestEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json({
        status: 'ok',
        service: LATENCY_INGEST_DEPLOYMENTS.production,
        timestamp: new Date().toISOString(),
      });
    }

    return handleLatencyIngest(request, {
      rateLimiter: env.LATENCY_RATE_LIMITER,
      minAppVersion: env.MIN_APP_VERSION,
      log: line => console.log(JSON.stringify(line)),
      environment: env.WORKER_ENV,
      feed: env.UTS_FEED,
      feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, LATENCY_INGEST_DEPLOYMENTS.production),
      readNextAuthSecret: async () => {
        try {
          return await readLatencyIngestSecret(env, 'NEXTAUTH_SECRET', ctx);
        } catch {
          return undefined;
        }
      },
      waitUntil: promise => ctx.waitUntil(promise),
    });
  },
};
