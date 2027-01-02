import type { Hono } from 'hono';
import type { z } from 'zod';
import {
  ALERTING_BASELINE_PATH,
  ALERTING_CONFIG_PATH,
  TTFB_ALERTING_BASELINE_PATH,
  TTFB_ALERTING_CONFIG_PATH,
  USAGE_QUEUE_DEPTH_PATH,
  USAGE_WRITER_COUNTS_PATH,
  type AlertingBaselineResponse,
  type TtfbBaselineResponse,
} from '@kilocode/app-shared/observability';
import { readO11ySecret } from '../secrets';
import { createAxiomClient } from '../signals/axiom';
import { queryUsageQueueBacklog } from './usage-queue-backlog-query';
import { readUsageWriterCounts } from './usage-writer-counts';
import { zodJsonValidator } from '@kilocode/worker-utils';
import { requireAdmin } from '../admin-middleware';
import {
  AlertingConfigInputSchema,
  deleteAlertingConfig,
  listAlertingConfigs,
  upsertAlertingConfig,
} from './config-store';
import {
  TtfbAlertingConfigInputSchema,
  deleteTtfbAlertingConfig,
  listTtfbAlertingConfigs,
  upsertTtfbAlertingConfig,
} from './ttfb-config-store';
import { ModelIdSchema, queryErrorRateBaseline, queryTtfbBaseline } from './query';

function errorRate(errors: number, total: number): number {
  if (total <= 0) return 0;
  return errors / total;
}

/** Parses the `model` query parameter, or null when it is missing or invalid. */
function queryModelParam(c: { req: { query(name: string): string | undefined } }): string | null {
  const parsed = ModelIdSchema.safeParse(c.req.query('model') ?? '');
  return parsed.success ? parsed.data : null;
}

type ConfigCrudRouteOptions<TInput extends { model: string }> = {
  path: string;
  inputSchema: z.ZodType<TInput>;
  list: (env: Env) => Promise<Array<TInput & { updatedAt: string }>>;
  upsert: (env: Env, config: TInput & { updatedAt: string }) => Promise<void>;
  remove: (env: Env, model: string) => Promise<void>;
};

function registerConfigCrudRoutes<TInput extends { model: string }>(
  app: Hono<{ Bindings: Env }>,
  { path, inputSchema, list, upsert, remove }: ConfigCrudRouteOptions<TInput>
): void {
  app.get(path, requireAdmin('alertingRead'), async c => {
    const configs = await list(c.env);
    return c.json({ success: true, configs });
  });

  app.put(path, requireAdmin('alertingWrite'), zodJsonValidator(inputSchema), async c => {
    const input = c.req.valid('json') as TInput;
    const updatedAt = new Date().toISOString();
    const config: TInput & { updatedAt: string } = {
      ...input,
      model: input.model.trim(),
      updatedAt,
    };
    await upsert(c.env, config);

    return c.json({ success: true, config });
  });

  app.delete(path, requireAdmin('alertingWrite'), async c => {
    const model = c.req.query('model')?.trim();
    if (!model || model.length === 0) {
      return c.json({ success: false, error: 'model is required' }, 400);
    }

    await remove(c.env, model);
    return c.json({ success: true });
  });
}

export function registerAlertingConfigRoutes(app: Hono<{ Bindings: Env }>): void {
  app.get(USAGE_QUEUE_DEPTH_PATH, requireAdmin('alertingRead'), async c => {
    c.header('Cache-Control', 'no-store');
    const observedAtMs = Date.now();
    const metrics = await queryUsageQueueBacklog(c.env, c.executionCtx);
    return c.json({ observedAtMs, backlog: metrics.backlogCount });
  });

  app.get(USAGE_WRITER_COUNTS_PATH, requireAdmin('alertingRead'), async c => {
    c.header('Cache-Control', 'no-store');
    const token = await readO11ySecret(c.env, 'O11Y_AXIOM_QUERY_TOKEN', c.executionCtx);
    const observedAtMs = Date.now();
    const writer = await readUsageWriterCounts(createAxiomClient(fetch, token), observedAtMs);
    return writer
      ? c.json({ observedAtMs, writer })
      : c.json({ error: 'Writer counts unavailable' }, 503);
  });

  registerConfigCrudRoutes(app, {
    path: ALERTING_CONFIG_PATH,
    inputSchema: AlertingConfigInputSchema,
    list: listAlertingConfigs,
    upsert: upsertAlertingConfig,
    remove: deleteAlertingConfig,
  });

  app.get(ALERTING_BASELINE_PATH, requireAdmin('alertingRead'), async c => {
    const model = queryModelParam(c);
    if (!model) {
      return c.json({ success: false, error: 'model is required' }, 400);
    }

    const baseline = await queryErrorRateBaseline(model, c.env, c.executionCtx);
    if (!baseline) {
      return c.json({ success: true, baseline: null } satisfies AlertingBaselineResponse);
    }

    const total1d = Number(baseline.weighted_total_1d || 0);
    const total3d = Number(baseline.weighted_total_3d || 0);
    const total7d = Number(baseline.weighted_total_7d || 0);
    const errors1d = Number(baseline.weighted_errors_1d || 0);
    const errors3d = Number(baseline.weighted_errors_3d || 0);
    const errors7d = Number(baseline.weighted_errors_7d || 0);

    const response = {
      model,
      errorRate1d: errorRate(errors1d, total1d),
      errorRate3d: errorRate(errors3d, total3d),
      errorRate7d: errorRate(errors7d, total7d),
      requests1d: total1d,
      requests3d: total3d,
      requests7d: total7d,
    };

    return c.json({ success: true, baseline: response } satisfies AlertingBaselineResponse);
  });

  // --- TTFB alerting config routes ---

  registerConfigCrudRoutes(app, {
    path: TTFB_ALERTING_CONFIG_PATH,
    inputSchema: TtfbAlertingConfigInputSchema,
    list: listTtfbAlertingConfigs,
    upsert: upsertTtfbAlertingConfig,
    remove: deleteTtfbAlertingConfig,
  });

  app.get(TTFB_ALERTING_BASELINE_PATH, requireAdmin('alertingRead'), async c => {
    const model = queryModelParam(c);
    if (!model) {
      return c.json({ success: false, error: 'model is required' }, 400);
    }

    const baseline = await queryTtfbBaseline(model, c.env, c.executionCtx);

    if (baseline.weighted_total_3d === 0) {
      return c.json({ success: true, baseline: null } satisfies TtfbBaselineResponse);
    }

    const response = {
      model,
      p50Ttfb3d: baseline.p50_ttfb_3d,
      p95Ttfb3d: baseline.p95_ttfb_3d,
      p99Ttfb3d: baseline.p99_ttfb_3d,
      requests3d: baseline.weighted_total_3d,
    };

    return c.json({ success: true, baseline: response } satisfies TtfbBaselineResponse);
  });
}
