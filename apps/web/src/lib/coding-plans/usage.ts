import 'server-only';

import {
  getAssignedCodingPlanApiKey,
  getAssignedCodingPlanUsageContext,
  type CodingPlanUsageAssignmentContext,
} from '@/lib/coding-plans';
import { getCodingPlanPrice, type CodingPlanProviderId } from '@/lib/coding-plans/pricing';
import { getBytePlusUsage } from '@/lib/coding-plans/byteplus-usage';
import { getMiniMaxUsage } from '@/lib/coding-plans/minimax-usage';
import { serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { getRedisClient, getReplicaReadRedisClient } from '@kilocode/web-shared/lib/redis';
import { codingPlanUsageRedisKey, type RedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  CodingPlanUsageError,
  CodingPlanUsageSnapshotSchema,
  type CodingPlanUsageSnapshot,
} from '@/lib/coding-plans/usage-contract';

const logWarning = sentryLogger('coding-plans', 'warning');
const logError = sentryLogger('coding-plans', 'error');

type CodingPlanUsageAdapter = (
  context: CodingPlanUsageAssignmentContext
) => Promise<CodingPlanUsageSnapshot>;

const usageAdapters = {
  minimax: (context: CodingPlanUsageAssignmentContext) => {
    if (context.providerId !== 'minimax') {
      throw new CodingPlanUsageError('invalid_response');
    }
    return getMiniMaxUsage(context.apiKey);
  },
  'byteplus-coding': (context: CodingPlanUsageAssignmentContext) => {
    if (context.providerId !== 'byteplus-coding') {
      throw new CodingPlanUsageError('invalid_response');
    }
    return getBytePlusUsage(context.seatId);
  },
} satisfies Partial<Record<CodingPlanProviderId, CodingPlanUsageAdapter>>;

function hasCodingPlanUsageAdapter(providerId: string): providerId is keyof typeof usageAdapters {
  return providerId in usageAdapters;
}

export class CodingPlanUsageEligibilityError extends Error {
  constructor() {
    super('Coding Plan subscription is not eligible for usage.');
    this.name = 'CodingPlanUsageEligibilityError';
  }
}

export class CodingPlanUsageUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('Coding Plan usage is unavailable.', options);
    this.name = 'CodingPlanUsageUnavailableError';
  }
}

type UsageSubscription = {
  id: string;
  planId: string;
  providerId: string;
  status: string;
  keyInventoryId: string | null;
  hasAssignedInventory?: boolean;
  hasUpstreamUsageId?: boolean;
};

const USAGE_CACHE_TTL_SECONDS = 60;
const MAX_USAGE_REQUESTS_IN_FLIGHT = 1_000;
const usageRequestsInFlight = new Map<string, Promise<CodingPlanUsageSnapshot>>();

function getEligibleUsageAdapter(subscription: UsageSubscription) {
  const plan = getCodingPlanPrice(subscription.planId);
  if (
    !['active', 'past_due'].includes(subscription.status) ||
    !plan ||
    subscription.providerId !== plan.providerId ||
    !hasCodingPlanUsageAdapter(plan.providerId)
  ) {
    return null;
  }

  if (
    plan.providerId === 'byteplus-coding' &&
    (!subscription.hasUpstreamUsageId ||
      !(
        serverSecretFromSts('BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY') ||
        getEnvVariable('BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY')
      ) ||
      !(
        serverSecretFromSts('BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID') ||
        getEnvVariable('BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID').trim()
      ))
  ) {
    return null;
  }

  return { plan, adapter: usageAdapters[plan.providerId] };
}

export function canQueryCodingPlanUsage(subscription: UsageSubscription): boolean {
  return (
    subscription.keyInventoryId !== null &&
    subscription.hasAssignedInventory !== false &&
    getEligibleUsageAdapter(subscription) !== null
  );
}

async function readCachedUsage(
  cacheKey: RedisKey,
  context: { subscriptionId: string; providerId: string }
): Promise<CodingPlanUsageSnapshot | null> {
  try {
    const readClient = await getReplicaReadRedisClient();
    const cached = await readClient.get<string>(cacheKey);
    if (cached === null) return null;

    const parsed = CodingPlanUsageSnapshotSchema.safeParse(JSON.parse(cached));
    if (parsed.success) return parsed.data;

    logWarning('Coding Plan usage cache entry was invalid', context);
    const primaryClient = await getRedisClient();
    await primaryClient.del(cacheKey).catch(() => undefined);
  } catch (error) {
    logWarning('Coding Plan usage cache read failed', {
      ...context,
      name: error instanceof Error ? error.name : typeof error,
    });
  }
  return null;
}

async function writeCachedUsage(
  cacheKey: RedisKey,
  usage: CodingPlanUsageSnapshot,
  context: { subscriptionId: string; providerId: string }
): Promise<void> {
  try {
    const redis = await getRedisClient();
    await redis.set(cacheKey, JSON.stringify(usage), { ex: USAGE_CACHE_TTL_SECONDS });
  } catch (error) {
    logWarning('Coding Plan usage cache write failed', {
      ...context,
      name: error instanceof Error ? error.name : typeof error,
    });
  }
}

async function getCachedCodingPlanUsage(input: {
  cacheKey: RedisKey;
  subscriptionId: string;
  providerId: string;
  fetchUsage: () => Promise<CodingPlanUsageSnapshot>;
}): Promise<CodingPlanUsageSnapshot> {
  const existing = usageRequestsInFlight.get(input.cacheKey);
  if (existing) return existing;

  const context = { subscriptionId: input.subscriptionId, providerId: input.providerId };
  const request = (async () => {
    const cached = await readCachedUsage(input.cacheKey, context);
    if (cached) return cached;

    const fetchedUsage = await input.fetchUsage();
    const parsedUsage = CodingPlanUsageSnapshotSchema.safeParse(fetchedUsage);
    if (!parsedUsage.success) {
      logError('Coding Plan usage adapter returned an invalid snapshot', context);
      throw new CodingPlanUsageUnavailableError();
    }
    const usage = parsedUsage.data;
    await writeCachedUsage(input.cacheKey, usage, context);
    return usage;
  })();

  const shouldCoalesce = usageRequestsInFlight.size < MAX_USAGE_REQUESTS_IN_FLIGHT;
  if (shouldCoalesce) usageRequestsInFlight.set(input.cacheKey, request);

  try {
    return await request;
  } finally {
    if (shouldCoalesce && usageRequestsInFlight.get(input.cacheKey) === request) {
      usageRequestsInFlight.delete(input.cacheKey);
    }
  }
}

// Builds the complete current-usage response for an already ownership-checked
// subscription. Everything security-sensitive lives here: eligibility, managed
// assignment access, provider fetch, safe failure logging, and explicit
// field-picking so credentials and inventory metadata never reach the response.
export async function getCodingPlanUsageResponse(userId: string, subscription: UsageSubscription) {
  const eligibleUsage = getEligibleUsageAdapter(subscription);
  // Lifecycle sweeps own termination; usage stays visible while the
  // subscription status is non-terminal, even just past a period deadline.
  if (!eligibleUsage) {
    throw new CodingPlanUsageEligibilityError();
  }
  const { plan, adapter } = eligibleUsage;

  if (!subscription.keyInventoryId || subscription.hasAssignedInventory === false) {
    logError('Coding Plan usage credential lookup failed', { subscriptionId: subscription.id });
    throw new CodingPlanUsageUnavailableError();
  }
  const inventoryId = subscription.keyInventoryId;
  const cacheKey = codingPlanUsageRedisKey({
    userId,
    subscriptionId: subscription.id,
    planId: subscription.planId,
    providerId: subscription.providerId,
    inventoryId,
  });
  const usage = await getCachedCodingPlanUsage({
    cacheKey,
    subscriptionId: subscription.id,
    providerId: plan.providerId,
    fetchUsage: async () => {
      const assignmentInput = {
        inventoryId,
        userId,
        planId: subscription.planId,
        providerId: subscription.providerId,
      };
      // MiniMax keeps its direct managed-key helper for compatibility. BytePlus
      // always takes the discriminated context lookup and no-decrypt path.
      const assignmentContext =
        subscription.providerId === 'byteplus-coding' &&
        typeof getAssignedCodingPlanUsageContext === 'function'
          ? await getAssignedCodingPlanUsageContext(assignmentInput)
          : await getAssignedCodingPlanApiKey(assignmentInput).then(apiKey =>
              apiKey ? { providerId: 'minimax' as const, apiKey } : null
            );
      if (!assignmentContext) {
        logError('Coding Plan usage credential lookup failed', {
          subscriptionId: subscription.id,
        });
        throw new CodingPlanUsageUnavailableError();
      }

      return adapter(assignmentContext).catch((error: unknown) => {
        if (error instanceof CodingPlanUsageError) {
          logWarning('Coding Plan usage fetch failed', {
            subscriptionId: subscription.id,
            providerId: plan.providerId,
            code: error.code,
          });
          throw error;
        }
        logError('Coding Plan usage fetch failed unexpectedly', {
          subscriptionId: subscription.id,
          providerId: plan.providerId,
          name: error instanceof Error ? error.name : typeof error,
        });
        throw new CodingPlanUsageUnavailableError({ cause: error });
      });
    },
  });

  return {
    schemaVersion: 1 as const,
    fetchedAt: usage.fetchedAt,
    subscription: {
      id: subscription.id,
      planId: plan.planId,
      planName: plan.name,
      providerId: plan.providerId,
      providerName: plan.providerName,
      windows: usage.windows,
    },
  };
}

export { usageAdapters };
