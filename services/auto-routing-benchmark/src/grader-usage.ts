import {
  AUTO_ROUTING_GRADER_MODEL,
  type ClientEvalBilling,
} from '@kilocode/auto-routing-contracts';
import type { UsageRecordRequest } from '@kilocode/usage-contracts';
import { buildDefaultedLlmUsageRecord } from '@kilocode/worker-utils/llm-usage-record';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { deterministicUuidV7 } from '@kilocode/worker-utils/usage-id';
import type { LlmUsageWriteOutcome } from '@kilocode/worker-utils/usage-writer-client';
import { writeWebInternalLlmUsage } from '@kilocode/worker-utils/web-internal-llm-usage';
import {
  STS_WEB_USAGE_RECORD_BENCHMARK_GRADER,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { stsBrokerProof, readAutoRoutingBenchmarkSecret, type StsBrokerEnv } from './secrets';

export const GRADER_USAGE_MODEL = AUTO_ROUTING_GRADER_MODEL;
/**
 * Bills judged grading to the paying owner (ADR 0005 invariant 6), keyed by graded case and grading
 * time. The id embeds `createdAt`, so an id never recurs with another timestamp: resend a built
 * record unchanged, and build a new one only for a new grading.
 */
export async function buildGraderUsage(
  billing: ClientEvalBilling,
  gradedCase: readonly (string | number | null)[],
  costUsd: number,
  createdAt: string
): Promise<UsageRecordRequest> {
  const hash = await sha256Hex(JSON.stringify([GRADER_USAGE_MODEL, ...gradedCase]));
  const id = deterministicUuidV7(Date.parse(createdAt), hash);
  return buildDefaultedLlmUsageRecord({
    id,
    createdAt,
    costUsd,
    kiloUserId: billing.userId,
    organizationId: billing.organizationId,
    model: GRADER_USAGE_MODEL,
    requestedModel: null,
  });
}

export async function writeGraderUsage(
  env: Pick<Env, 'KILO_WEB_API_BASE_URL'> &
    Omit<WebInternalAuthEnv, 'STS'> &
    StsBrokerEnv & {
      STS?: Parameters<typeof readAutoRoutingBenchmarkSecret>[0]['STS'];
      STS_ENVIRONMENT?: string;
    },
  usage: UsageRecordRequest,
  ctx?: SecretsExecutionContext
): Promise<LlmUsageWriteOutcome> {
  // Production and the local stack send a `web:usage.benchmark-grader.record` STS token; any
  // other development deployment sends the internal secret.
  return writeWebInternalLlmUsage(env, usage, {
    scope: STS_WEB_USAGE_RECORD_BENCHMARK_GRADER,
    readSecret: () => readAutoRoutingBenchmarkSecret(env, 'INTERNAL_API_SECRET', ctx),
    brokerProof: () => stsBrokerProof(env),
  });
}
