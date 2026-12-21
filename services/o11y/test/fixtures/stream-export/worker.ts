import { Hono } from 'hono';
import { registerApiMetricsRoutes } from '../../../src/api-metrics-routes';

type RecordShape = { kilo_user_id?: string };
type SendObservation = { users: string[]; recordCount: number; completed: boolean };
type AeObservation = { blobs: string[] | undefined };

const GATE_ORIGIN = 'http://127.0.0.1:8825';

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
      recordCount: records.length,
      completed: false,
    };
    sends.push(observation);
    const user = encodeURIComponent(observation.users.join(','));
    const response = await fetch(`${GATE_ORIGIN}/gate?user=${user}`);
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
    const url = new URL(request.url);
    if (url.pathname === '/__state') {
      return Response.json({ aeWrites, sends });
    }
    return app.fetch(request, fixtureEnv(env), ctx);
  },
};
