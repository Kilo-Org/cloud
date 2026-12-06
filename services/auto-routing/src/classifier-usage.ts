import type { AutoRoutingPreviewRequest, MirrorPayload } from '@kilocode/auto-routing-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  UsageRecordRequestSchema,
  toUsageRecordWireBody,
  type UsageRecordRequest,
} from '@kilocode/usage-contracts';
import { withDORetry } from '@kilocode/worker-utils';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { deterministicUuidV7 } from '@kilocode/worker-utils/usage-id';
import {
  recordLlmUsage,
  type LlmUsageWriteOutcome,
} from '@kilocode/worker-utils/usage-writer-client';
import {
  STS_WEB_USAGE_RECORD_CLASSIFIER,
  productionWebInternalAuth,
  resolveWebInternalCredential,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import { ZodError } from 'zod';
import type { DecisionScope } from './decision-cache';
import { readAutoRoutingSecret } from './secrets';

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

type ClassifierUsageEnv = Pick<
  Env,
  'AUTO_ROUTING_DECISION_CACHE' | 'INTERNAL_API_SECRET_PROD' | 'KILO_WEB_API_BASE_URL'
> & { STS_ENVIRONMENT?: string };

function clean(value: string | null): string | null {
  return value?.replaceAll('\u0000', '') ?? null;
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
  createdAt: string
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
  return UsageRecordRequestSchema.parse({
    core: {
      id,
      kilo_user_id: clean(payload.userId),
      cost,
      input_tokens: 0,
      output_tokens: 0,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: createdAt,
      provider: 'openrouter',
      model: 'auto-routing/classifier',
      requested_model: clean(identity.requestedModel.toLowerCase()),
      has_error: false,
      organization_id: payload.organizationId ?? null,
      inference_provider: null,
      project_id: null,
    },
    metadata: {
      id,
      message_id: '<missing>',
      created_at: createdAt,
      http_x_forwarded_for: null,
      http_x_vercel_ip_city: null,
      http_x_vercel_ip_country: null,
      http_x_vercel_ja4_digest: null,
      system_prompt_length: 0,
      http_user_agent: clean(payload.userAgent),
      max_tokens: null,
      status_code: 200,
      finish_reason: null,
      latency: null,
      generation_time: null,
      is_byok: false,
      is_user_byok: false,
      streamed: false,
      cancelled: false,
      editor_name: null,
      api_kind: payload.input.apiKind,
      has_tools: false,
      machine_id: clean(payload.machineId),
      feature: clean(payload.feature ?? null),
      session_id: clean(payload.sessionId),
      parent_session_id: clean(payload.parentSessionId ?? null),
      mode: clean(payload.mode),
      auto_model: clean(identity.requestedModel.toLowerCase()),
      reasoning_setting: null,
      inference_region: null,
      market_cost: cost,
      non_inference_cost: null,
      is_free: false,
      system_prompt_kind: null,
    },
    prior_microdollar_usage: 0,
    posthog_distinct_id: null,
    ...(spendWatch && {
      bouncer_usage_event: {
        request_id: spendWatch.requestId,
        payload: { ...spendWatch, costMicrodollars: cost },
      },
    }),
  });
}

export async function writeClassifierUsage(
  env: Pick<
    ClassifierUsageEnv,
    'INTERNAL_API_SECRET_PROD' | 'KILO_WEB_API_BASE_URL' | 'STS_ENVIRONMENT'
  > &
    Omit<WebInternalAuthEnv, 'STS'> & { STS?: Parameters<typeof readAutoRoutingSecret>[0]['STS'] },
  usage: UsageRecordRequest,
  ctx?: SecretsExecutionContext
): Promise<LlmUsageWriteOutcome> {
  try {
    const url = new URL('/api/internal/usage/record', env.KILO_WEB_API_BASE_URL).href;
    // Production pins `sts`; elsewhere `WEB_INTERNAL_AUTH` selects the internal secret or a
    // `web:usage.classifier.record` STS token. Without either the DO keeps the event and retries.
    const credential = await resolveWebInternalCredential(
      productionWebInternalAuth(env, env.STS_ENVIRONMENT === 'production'),
      STS_WEB_USAGE_RECORD_CLASSIFIER,
      () => readAutoRoutingSecret(env, 'INTERNAL_API_SECRET', ctx),
      url
    );
    if (credential.kind === 'unavailable') return { kind: 'unavailable', reason: 'missing_config' };
    return await recordLlmUsage(
      usage,
      credential.kind === 'sts'
        ? { url, serviceToken: credential.token }
        : { url, secret: credential.secret }
    );
  } catch {
    return { kind: 'unavailable', reason: 'missing_config' };
  }
}

export async function recordClassifierUsage(
  env: ClassifierUsageEnv,
  payload: MirrorPayload,
  identity: ClassifierUsageIdentity,
  costUsd: number | null | undefined,
  createdAt: string
): Promise<void> {
  if (costUsd == null) return;
  let usage: UsageRecordRequest;
  try {
    usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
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
    return;
  }
  await withDORetry(
    () =>
      env.AUTO_ROUTING_DECISION_CACHE.get(
        env.AUTO_ROUTING_DECISION_CACHE.idFromName(`${identity.scope}:${identity.conversationKey}`)
      ),
    // A new Worker can reach a Durable Object still running the previous version.
    stub => stub.recordClassifierUsage(toUsageRecordWireBody(usage)),
    'recordClassifierUsage'
  );
}
