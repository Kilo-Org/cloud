import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { Hono } from 'hono';
import { registerApiMetricsRoutes } from '../../../src/api-metrics-routes';

type RecordShape = { kilo_user_id?: string; mode?: string };
type SendObservation = {
  users: string[];
  labels: string[];
  recordCount: number;
  completed: boolean;
};
type AeObservation = { blobs: string[] | undefined };

let gateOrigin = '';
const originalFetch = globalThis.fetch.bind(globalThis);

globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (gateOrigin.length > 0 && rawUrl === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`) {
    return originalFetch(`${gateOrigin}/.well-known/jwks.json`, init);
  }
  return originalFetch(input, init);
};

const aeWrites: AeObservation[] = [];
const sends: SendObservation[] = [];

const apiMetrics = {
  writeDataPoint(point: { blobs?: string[] }): void {
    aeWrites.push({ blobs: point.blobs ? [...point.blobs] : undefined });
  },
};

const sessionMetrics = {
  writeDataPoint(): void {},
};

const apiPipeline = {
  async send(records: RecordShape[]): Promise<void> {
    const observation: SendObservation = {
      users: records.map(record => record.kilo_user_id ?? ''),
      labels: records.map(record => record.mode ?? ''),
      recordCount: records.length,
      completed: false,
    };
    sends.push(observation);
    const label = encodeURIComponent(observation.labels.join(','));
    const response = await fetch(`${gateOrigin}/gate?label=${label}`);
    await response.text();
    observation.completed = true;
  },
};

const sessionPipeline = {
  async send(): Promise<void> {},
};

const app = new Hono<{ Bindings: Env }>();
registerApiMetricsRoutes(app);

function fixtureEnv(env: Record<string, unknown>): Env {
  return {
    ...env,
    O11Y_API_METRICS: apiMetrics,
    O11Y_SESSION_METRICS: sessionMetrics,
    API_METRICS_STREAM: apiPipeline,
    SESSION_METRICS_STREAM: sessionPipeline,
  } as unknown as Env;
}

export default {
  async fetch(
    request: Request,
    env: Record<string, unknown>,
    ctx: ExecutionContext
  ): Promise<Response> {
    if (typeof env.GATE_ORIGIN === 'string' && env.GATE_ORIGIN.length > 0) {
      gateOrigin = env.GATE_ORIGIN;
    }
    const url = new URL(request.url);
    if (url.pathname === '/__state') {
      return Response.json({ aeWrites, sends });
    }
    return app.fetch(request, fixtureEnv(env), ctx);
  },
};
