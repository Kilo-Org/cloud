import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import { handleLatencyIngest } from './ingest.js';

/** The Secrets Store binding: `get()` resolves the secret value or rejects. */
type SecretsStoreSecret = { get(): Promise<string> };

type LatencyIngestEnv = {
  LATENCY_RATE_LIMITER: RateLimit;
  MIN_APP_VERSION: string;
  WORKER_ENV?: string;
  UTS_FEED?: UtsFeedBinding;
  NEXTAUTH_SECRET?: SecretsStoreSecret;
};

export default {
  async fetch(
    request: Request,
    env: LatencyIngestEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json({
        status: 'ok',
        service: 'latency-ingest',
        timestamp: new Date().toISOString(),
      });
    }

    return handleLatencyIngest(request, {
      rateLimiter: env.LATENCY_RATE_LIMITER,
      minAppVersion: env.MIN_APP_VERSION,
      log: line => console.log(JSON.stringify(line)),
      environment: env.WORKER_ENV,
      feed: env.UTS_FEED,
      readNextAuthSecret: async () => {
        try {
          return await env.NEXTAUTH_SECRET?.get();
        } catch {
          return undefined;
        }
      },
      waitUntil: promise => ctx.waitUntil(promise),
    });
  },
};
