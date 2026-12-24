import {
  ClassifyOnlyResponseSchema,
  MirrorPayloadSchema,
  type MirrorPayload,
} from '@kilocode/auto-routing-contracts';
import type { Handler } from 'hono';
import type { HonoEnv } from './hono-env';
import { getManualSampleRate, MANUAL_LABELING_ENABLED } from './classifier-config';
import { classifyUnderPolicy, getClassifierModelUnderPolicy } from './classifier-policy';
import { ClassifierRunError } from './model-classifier';
import { classifierErrorStatus, writeClassifierMetricsDataPoint } from './classifier-analytics';

// A classify-only request labels one manual turn, without a routing decision,
// a sticky-state write, or any usage row. The classifier's own operating cost
// is reported only through the Analytics Engine datapoint, never through the
// customer usage pipeline (T20 keeps customer billing untouched; T21 must not
// create a customer usage row).
// The code gate stays disabled until UC1 and consent are agreed, independently of KV.
// Once enabled, the manual rate is a kill switch and throttle planned at 1, so
// every manual turn is classified; 0 stops classification without a redeploy.
export const classifyOnlyHandler: Handler<HonoEnv> = async c => {
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = MirrorPayloadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid classifier payload' }, 400);
  }
  const payload: MirrorPayload = parsed.data;

  if (!MANUAL_LABELING_ENABLED) {
    return c.json(ClassifyOnlyResponseSchema.parse({ sampled: false, classification: null }));
  }
  const sampleRate = await getManualSampleRate(c.env);
  if (sampleRate <= 0 || Math.random() >= sampleRate) {
    return c.json(ClassifyOnlyResponseSchema.parse({ sampled: false, classification: null }));
  }

  const ctx = c.executionCtx;
  const classifierModel = await getClassifierModelUnderPolicy(c.env, payload, ctx);
  const startedAt = performance.now();
  try {
    const classifier = await classifyUnderPolicy(
      c.env,
      payload.input,
      classifierModel,
      ctx,
      payload
    );
    if (!classifier) {
      writeClassifierMetricsDataPoint(c.env, {
        source: 'classify_only',
        status: 'policy_denied',
        classifierModel,
        requestedModel: payload.input.requestedModel,
      });
      return c.json(ClassifyOnlyResponseSchema.parse({ sampled: true, classification: null }));
    }
    writeClassifierMetricsDataPoint(c.env, {
      source: 'classify_only',
      status: 'classified',
      classifierModel: classifier.classifierModel,
      requestedModel: payload.input.requestedModel,
      classification: classifier.classification,
      classifierDurationMs: performance.now() - startedAt,
      classifierCostCredits: classifier.cost,
      cacheHit: false,
    });
    return c.json(
      ClassifyOnlyResponseSchema.parse({ sampled: true, classification: classifier.classification })
    );
  } catch (error) {
    const failureCost = error instanceof ClassifierRunError ? (error.cost ?? null) : null;
    writeClassifierMetricsDataPoint(c.env, {
      source: 'classify_only',
      status: classifierErrorStatus(error),
      classifierModel,
      requestedModel: payload.input.requestedModel,
      classifierCostCredits: failureCost,
    });
    console.warn(
      JSON.stringify({
        event: 'auto_routing_classify_only_failed',
        classifierModel,
        requestedModel: payload.input.requestedModel,
        failureStage: error instanceof ClassifierRunError ? error.failureStage : 'unknown',
      })
    );
    return c.json(ClassifyOnlyResponseSchema.parse({ sampled: true, classification: null }));
  }
};
