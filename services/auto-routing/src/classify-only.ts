import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getWorkerDb } from '@kilocode/db';
import {
  beginManualRequest,
  markManualRequestLabelFailed,
  writeManualRequestLabel,
  type ManualRequestClaim,
} from './manual-request-label-store';
import { getHotCachedClassification, putHotCachedClassification } from './decision-cache';
import {
  ClassifyOnlyResponseSchema,
  MirrorPayloadSchema,
  ManualClassifyPayloadSchema,
  manualProofMessage,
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
  let wire: string;
  try {
    wire = await c.req.text();
    rawBody = JSON.parse(wire);
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = MirrorPayloadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid classifier payload' }, 400);
  }

  if (!MANUAL_LABELING_ENABLED) {
    return c.json(ClassifyOnlyResponseSchema.parse({ sampled: false, classification: null }));
  }
  const skip = () =>
    c.json(ClassifyOnlyResponseSchema.parse({ sampled: false, classification: null }));
  // The gateway serializes once. Reject duplicate JSON fields before using the parsed identity.
  if (JSON.stringify(rawBody) !== wire) return skip();
  const manual = ManualClassifyPayloadSchema.safeParse(rawBody);
  if (!manual.success) return skip();
  const payload = manual.data;
  const { proof, stepKind, ...identity } = payload.manualRequest;
  const secret = c.env.MANUAL_REQUEST_PROOF_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) return skip();
  const expected = createHmac('sha256', secret).update(manualProofMessage(payload)).digest();
  if (!timingSafeEqual(expected, Buffer.from(proof, 'base64url'))) return skip();
  const base = { ...identity, kiloUserId: payload.userId, sessionId: payload.sessionId };
  if (stepKind === 'first_step' && !payload.clientRequestId) return skip();
  const claim: ManualRequestClaim =
    stepKind === 'first_step'
      ? { ...base, stepKind, turnMessageId: payload.clientRequestId ?? '' }
      : { ...base, stepKind, turnMessageId: payload.clientRequestId };
  const sampleRate = await getManualSampleRate(c.env);
  if (sampleRate <= 0 || Math.random() >= sampleRate) {
    return c.json(ClassifyOnlyResponseSchema.parse({ sampled: false, classification: null }));
  }

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString, { statement_timeout: 2000 });
  try {
    if (!(await beginManualRequest(db, claim))) return skip();
  } catch {
    console.warn('auto_routing_manual_claim_failed');
    return skip();
  }
  const ctx = c.executionCtx;
  let classifierModel: string | undefined;
  try {
    classifierModel = await getClassifierModelUnderPolicy(c.env, payload, ctx);
    const hash =
      'manual:' +
      createHash('sha256')
        .update(
          JSON.stringify([
            payload.userId,
            payload.organizationId,
            payload.sessionId,
            payload.input,
            payload.classifierProvider,
            payload.allowedClassifiers,
            payload.regionalClassifiers,
          ])
        )
        .digest('hex');
    const cached = getHotCachedClassification(hash, classifierModel);
    const startedAt = performance.now();
    const classifier = cached
      ? { classification: cached, classifierModel, cost: 0 }
      : await classifyUnderPolicy(c.env, payload.input, classifierModel, ctx, payload);
    const classifierDurationMs = performance.now() - startedAt;
    if (!classifier) {
      await markManualRequestLabelFailed(db, { ...claim, classifierModel }).catch(() => {
        console.warn('auto_routing_manual_failure_write_failed');
      });
      writeClassifierMetricsDataPoint(c.env, {
        source: 'classify_only',
        status: 'policy_denied',
        classifierModel,
        requestedModel: payload.input.requestedModel,
      });
      return c.json(ClassifyOnlyResponseSchema.parse({ sampled: true, classification: null }));
    }
    const stored = await writeManualRequestLabel(db, {
      ...claim,
      classification: classifier.classification,
      classifierModel: classifier.classifierModel,
    }).catch(async () => {
      console.warn('auto_routing_manual_label_write_failed');
      await markManualRequestLabelFailed(db, { ...claim, classifierModel }).catch(() => {
        console.warn('auto_routing_manual_failure_write_failed');
      });
      return false;
    });
    writeClassifierMetricsDataPoint(c.env, {
      source: 'classify_only',
      status: stored ? 'classified' : 'classifier_error:label_not_stored',
      classifierModel: classifier.classifierModel,
      requestedModel: payload.input.requestedModel,
      classification: stored ? classifier.classification : undefined,
      classifierDurationMs,
      classifierCostCredits: classifier.cost,
      cacheHit: Boolean(cached),
    });
    if (!stored) return skip();
    if (!cached) putHotCachedClassification(hash, classifierModel, classifier.classification);
    return c.json(
      ClassifyOnlyResponseSchema.parse({ sampled: true, classification: classifier.classification })
    );
  } catch (error) {
    await markManualRequestLabelFailed(db, { ...claim, classifierModel }).catch(() => {
      console.warn('auto_routing_manual_failure_write_failed');
    });
    const failureCost = error instanceof ClassifierRunError ? (error.cost ?? null) : null;
    writeClassifierMetricsDataPoint(c.env, {
      source: 'classify_only',
      status: classifierErrorStatus(error),
      classifierModel: classifierModel ?? 'unknown',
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
