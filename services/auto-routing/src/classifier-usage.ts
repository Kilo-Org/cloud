import {
  AUTO_ROUTING_CLASSIFIER_MODEL,
  MAX_DECIDE_METADATA_LENGTH,
  type AutoRoutingPreviewRequest,
  type MirrorPayload,
} from '@kilocode/auto-routing-contracts';
import { SecretUnavailableError, type SecretsExecutionContext } from '@kilocode/secrets-client';
import { toUsageRecordWireBody, type UsageRecordRequest } from '@kilocode/usage-contracts';
import { buildDefaultedLlmUsageRecord } from '@kilocode/worker-utils/llm-usage-record';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { deterministicUuidV7 } from '@kilocode/worker-utils/usage-id';
import type { LlmUsageWriteOutcome } from '@kilocode/worker-utils/usage-writer-client';
import { writeWebInternalLlmUsage } from '@kilocode/worker-utils/web-internal-llm-usage';
import {
  STS_WEB_USAGE_RECORD_CLASSIFIER,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import { ZodError } from 'zod';
import { decisionCacheObjectName, type DecisionScope } from './decision-cache-scope';
import { doCapability, type DoCapabilityEnv } from './do-capability';
import { stsBrokerProof, readAutoRoutingSecret, type StsBrokerEnv } from './secrets';

export type ClassifierCallKind = 'sync' | 'background' | 'speculative' | 'preview';

export type ClassifierUsageIdentity = {
  scope: DecisionScope;
  conversationKey: string;
  classifierModel: string;
  contentHash: string;
  kind: ClassifierCallKind;
  // `<epoch ms>:<performance.now()>`, minted once per decision by `runDecision`.
  requestStart: string;
  // The auto model the request named: a platform router or a custom router model ID.
  requestedModel: string;
  bouncerSpendWatch?: AutoRoutingPreviewRequest['bouncerSpendWatch'];
};

type ClassifierUsageEnv = Pick<Env, 'AUTO_ROUTING_DECISION_CACHE' | 'KILO_WEB_API_BASE_URL'> &
  DoCapabilityEnv & {
    STS_ENVIRONMENT?: string;
  };

function clean(value: string | null): string | null {
  return value?.replaceAll('\u0000', '') ?? null;
}

// Caller-supplied metadata is stored in a Durable Object value; bound it after NUL stripping so
// oversized payloads (the decide body allows up to 32 MB) cannot fail usage persistence.
function cleanBoundedMetadata(value: string | null): string | null {
  return clean(value)?.slice(0, MAX_DECIDE_METADATA_LENGTH) ?? null;
}

function requestStartMilliseconds(requestStart: string): number {
  const milliseconds = /^(\d+):/.exec(requestStart)?.[1];
  if (milliseconds === undefined) {
    throw new Error('Classifier requestStart must start with epoch milliseconds');
  }
  return Number(milliseconds);
}

export async function buildClassifierUsage(
  payload: MirrorPayload,
  identity: ClassifierUsageIdentity,
  costUsd: number,
  createdAt: string,
  inferenceProvider?: string
): Promise<UsageRecordRequest> {
  const hash = await sha256Hex(
    JSON.stringify([
      identity.scope,
      identity.conversationKey,
      identity.classifierModel,
      identity.contentHash,
      identity.kind,
      identity.requestStart,
    ])
  );
  const id = deterministicUuidV7(requestStartMilliseconds(identity.requestStart), hash);
  const cost = Math.round(costUsd * 1_000_000);
  const spendWatch = identity.bouncerSpendWatch;
  const region = payload.regionalClassifiers?.region ?? null;
  const requestedModel = clean(identity.requestedModel.toLowerCase());
  return buildDefaultedLlmUsageRecord({
    id,
    createdAt,
    costUsd,
    kiloUserId: clean(payload.userId),
    organizationId: payload.organizationId ?? null,
    model: AUTO_ROUTING_CLASSIFIER_MODEL,
    requestedModel,
    provider: region ? 'vercel' : 'openrouter',
    inferenceProvider,
    metadata: {
      http_user_agent: cleanBoundedMetadata(payload.userAgent),
      api_kind: payload.input.apiKind,
      machine_id: cleanBoundedMetadata(payload.machineId),
      feature: clean(payload.feature ?? null),
      session_id: cleanBoundedMetadata(payload.sessionId),
      parent_session_id: clean(payload.parentSessionId ?? null),
      mode: cleanBoundedMetadata(payload.mode),
      auto_model: requestedModel,
      inference_region: region,
    },
    bouncerUsageEvent: spendWatch
      ? {
          request_id: spendWatch.requestId,
          payload: { ...spendWatch, costMicrodollars: cost },
        }
      : undefined,
  });
}

function errorName(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string'
    ? error.name
    : typeof error;
}

export async function writeClassifierUsage(
  env: Pick<ClassifierUsageEnv, 'KILO_WEB_API_BASE_URL' | 'STS_ENVIRONMENT'> &
    StsBrokerEnv &
    Omit<WebInternalAuthEnv, 'STS'> & { STS?: Parameters<typeof readAutoRoutingSecret>[0]['STS'] },
  usage: UsageRecordRequest,
  ctx?: SecretsExecutionContext
): Promise<LlmUsageWriteOutcome> {
  try {
    // Production and the local stack send a `web:usage.classifier.record` STS token; any other
    // development deployment sends the internal secret. Without either the DO keeps the event
    // and retries.
    return await writeWebInternalLlmUsage(env, usage, {
      scope: STS_WEB_USAGE_RECORD_CLASSIFIER,
      readSecret: () => readAutoRoutingSecret(env, 'INTERNAL_API_SECRET', ctx),
      brokerProof: () => stsBrokerProof(env),
    });
  } catch (error) {
    const missingConfig =
      error instanceof SecretUnavailableError &&
      (error.reason === 'missing' || error.reason === 'not_granted');
    const reason = missingConfig ? 'missing_config' : 'request_failed';
    const secretFields =
      error instanceof SecretUnavailableError
        ? { secretReason: error.reason, errorCode: error.code }
        : {};
    console.warn(
      JSON.stringify({
        event: 'auto_routing_classifier_usage_write_failed',
        usageId: usage.core.id,
        reason,
        errorName: errorName(error),
        ...secretFields,
      })
    );
    return { kind: 'unavailable', reason };
  }
}

export type ClassifierUsageWire = ReturnType<typeof toUsageRecordWireBody>;

export async function buildClassifierUsageWire(
  payload: MirrorPayload,
  identity: ClassifierUsageIdentity,
  costUsd: number | null | undefined,
  createdAt: string,
  inferenceProvider?: string
): Promise<ClassifierUsageWire | null> {
  if (costUsd == null) return null;
  try {
    const usage = await buildClassifierUsage(
      payload,
      identity,
      costUsd,
      createdAt,
      inferenceProvider
    );
    return toUsageRecordWireBody(usage);
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    for (const issue of error.issues) {
      console.warn(
        JSON.stringify({
          event: 'auto_routing_classifier_usage_invalid',
          fieldPath: issue.path.join('.'),
        })
      );
    }
    return null;
  }
}

export async function recordClassifierUsage(
  env: ClassifierUsageEnv,
  payload: MirrorPayload,
  identity: ClassifierUsageIdentity,
  costUsd: number | null | undefined,
  createdAt: string,
  inferenceProvider?: string
): Promise<void> {
  const usage = await buildClassifierUsageWire(
    payload,
    identity,
    costUsd,
    createdAt,
    inferenceProvider
  );
  if (!usage) return;
  // One application attempt: the DO persists the event before delivery and its alarm owns
  // retries, so a retryable or overloaded RPC failure propagates instead of replaying this call.
  const id = env.AUTO_ROUTING_DECISION_CACHE.idFromName(
    decisionCacheObjectName(identity.scope, identity.conversationKey)
  );
  const capability = await doCapability(
    env,
    'AutoRoutingDecisionCacheDO',
    'recordClassifierUsage',
    id
  );
  await env.AUTO_ROUTING_DECISION_CACHE.get(id).recordClassifierUsage(usage, ...capability);
}
