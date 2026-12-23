import 'server-only';
import { z } from 'zod';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import {
  compute_usage_charge,
  container_usage_interval,
  container_usage_segment,
} from '@kilocode/db/schema';
import type { db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ } from '@kilocode/sts-contracts';
import { readCloudAgentBillingJson } from '@/lib/cloud-agent-next/sender-auth';
import type { Owner } from '@/lib/owner';

type BillingOwner = Owner;

const codeReviewBillingStatusSchema = z.object({
  enabled: z.boolean(),
  policy: z.enum(['charged', 'exempt', 'shadow']).optional(),
  admitted: z.boolean().optional(),
  placement: z.enum(['dedicated', 'byoc']).optional(),
});

export type CodeReviewComputeBilling = z.infer<typeof codeReviewBillingStatusSchema>;

/**
 * Reads the review compute billing status for the actual placement. Without an allocation the
 * review runs on the dedicated Kilo review container. A saved allocation is passed so the Worker
 * can resolve whether the review runs on eligible BYOC compute instead.
 */
export async function readCodeReviewComputeBilling(
  owner: BillingOwner,
  allocation?: string | null
): Promise<CodeReviewComputeBilling> {
  const baseUrl = getEnvVariable('CLOUD_AGENT_NEXT_API_URL');
  if (!baseUrl) throw new Error('Cloud Agent billing status is unavailable');
  const query = allocation ? `?allocation=${encodeURIComponent(allocation)}` : '';
  const data = await readCloudAgentBillingJson(
    baseUrl,
    `/internal/code-review/billing/${owner.type}/${encodeURIComponent(owner.id)}${query}`,
    STS_CLOUD_AGENT_NEXT_CODE_REVIEW_BILLING_READ
  );
  return codeReviewBillingStatusSchema.parse(data);
}

export async function isCodeReviewComputeBillingEnabled(
  owner: BillingOwner,
  allocation?: string | null
): Promise<boolean> {
  return (await readCodeReviewComputeBilling(owner, allocation)).enabled;
}

export async function readCodeReviewContainerCost(
  database: typeof defaultDb,
  owner: BillingOwner,
  sessionIds: string[],
  reviewCreatedAt: string
): Promise<number | null> {
  if (sessionIds.length === 0) return null;
  const [result] = await database
    .select({
      amount: sql<
        number | null
      >`sum(${compute_usage_charge.amount_microdollars})::double precision`,
    })
    .from(container_usage_interval)
    .innerJoin(
      container_usage_segment,
      eq(container_usage_segment.interval_id, container_usage_interval.id)
    )
    .innerJoin(
      compute_usage_charge,
      and(
        eq(compute_usage_charge.usage_source, 'container_usage_segment'),
        eq(compute_usage_charge.usage_source_id, container_usage_segment.idempotency_key)
      )
    )
    .where(
      and(
        inArray(container_usage_interval.session_id, sessionIds),
        gte(compute_usage_charge.created_at, reviewCreatedAt),
        owner.type === 'org'
          ? eq(compute_usage_charge.organization_id, owner.id)
          : eq(compute_usage_charge.user_id, owner.id)
      )
    );
  return result?.amount ?? null;
}
