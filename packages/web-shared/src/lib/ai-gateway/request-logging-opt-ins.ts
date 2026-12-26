import { ai_gateway_request_logging_opt_ins } from '@kilocode/db/schema';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { eq } from 'drizzle-orm';
import {
  exceedsRequestLoggingOptInLimit,
  isOptInExpired,
  MAX_REQUEST_LOGGING_OPT_INS,
  RequestLoggingOptInSchema,
  RequestLoggingOptInsSchema,
  resolveRequestLoggingMode,
  type RequestLoggingMode,
  type RequestLoggingOptIn,
} from './request-logging-opt-ins.shared';

export * from './request-logging-opt-ins.shared';

const REQUEST_LOGGING_OPT_INS_CACHE_TTL_MS = process.env.NODE_ENV === 'test' ? 0 : 10_000;

export async function getRequestLoggingOptIns(
  fromDb: typeof db = db
): Promise<RequestLoggingOptIn[]> {
  const [row] = await fromDb
    .select({ optIns: ai_gateway_request_logging_opt_ins.opt_ins })
    .from(ai_gateway_request_logging_opt_ins)
    .where(eq(ai_gateway_request_logging_opt_ins.id, 1))
    .limit(1);
  return RequestLoggingOptInsSchema.parse(row?.optIns ?? []);
}

const getCachedRequestLoggingOptIns = createCachedFetch<RequestLoggingOptIn[]>(
  () => getRequestLoggingOptIns(readDb),
  REQUEST_LOGGING_OPT_INS_CACHE_TTL_MS,
  [],
  { name: 'requestLoggingOptIns' }
);

interface LockedOptInsMutation<T> {
  initialize?: boolean;
  onMissingRow: () => T;
  mutate: (optIns: RequestLoggingOptIn[]) => {
    result: T;
    nextOptIns?: RequestLoggingOptIn[];
  };
}

async function mutateLockedRequestLoggingOptIns<T>({
  initialize,
  onMissingRow,
  mutate,
}: LockedOptInsMutation<T>): Promise<T> {
  return db.transaction(async tx => {
    if (initialize) {
      await tx
        .insert(ai_gateway_request_logging_opt_ins)
        .values({ opt_ins: [] })
        .onConflictDoNothing();
    }
    const [row] = await tx
      .select({ optIns: ai_gateway_request_logging_opt_ins.opt_ins })
      .from(ai_gateway_request_logging_opt_ins)
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1))
      .for('update');
    if (!row) return onMissingRow();

    const optIns = RequestLoggingOptInsSchema.parse(row.optIns);
    const { result, nextOptIns } = mutate(optIns);
    if (nextOptIns) {
      await tx
        .update(ai_gateway_request_logging_opt_ins)
        .set({ opt_ins: nextOptIns })
        .where(eq(ai_gateway_request_logging_opt_ins.id, 1));
    }
    return result;
  });
}

export async function createRequestLoggingOptIn(
  entry: RequestLoggingOptIn
): Promise<'created' | 'duplicate' | 'full'> {
  const validated = RequestLoggingOptInSchema.parse(entry);
  return mutateLockedRequestLoggingOptIns<'created' | 'duplicate' | 'full'>({
    initialize: true,
    onMissingRow: () => {
      throw new Error('Request logging opt-in state row is missing');
    },
    mutate: optIns => {
      const now = Date.now();
      const activeOptIns = optIns.filter(optIn => !isOptInExpired(optIn, now));
      if (
        activeOptIns.some(
          optIn =>
            optIn.target_type === validated.target_type && optIn.target_id === validated.target_id
        )
      ) {
        return { result: 'duplicate' };
      }
      if (activeOptIns.length >= MAX_REQUEST_LOGGING_OPT_INS) return { result: 'full' };

      return { result: 'created', nextOptIns: [...activeOptIns, validated] };
    },
  });
}

export async function deleteRequestLoggingOptIn(id: string): Promise<RequestLoggingOptIn | null> {
  return mutateLockedRequestLoggingOptIns<RequestLoggingOptIn | null>({
    onMissingRow: () => null,
    mutate: optIns => {
      const deleted = optIns.find(entry => entry.id === id);
      if (!deleted) return { result: null };
      return {
        result: deleted,
        nextOptIns: optIns.filter(entry => entry.id !== id),
      };
    },
  });
}

export async function deleteExpiredRequestLoggingOptIns(): Promise<number> {
  return mutateLockedRequestLoggingOptIns<number>({
    onMissingRow: () => 0,
    mutate: optIns => {
      const now = Date.now();
      const remaining = optIns.filter(entry => !isOptInExpired(entry, now));
      const deletedCount = optIns.length - remaining.length;
      return deletedCount > 0
        ? { result: deletedCount, nextOptIns: remaining }
        : { result: deletedCount };
    },
  });
}

export async function getDynamicRequestLoggingMode(params: {
  accountId: string | null;
  organizationId: string | null;
}): Promise<RequestLoggingMode | null> {
  try {
    const optIns = await getCachedRequestLoggingOptIns();
    if (exceedsRequestLoggingOptInLimit(optIns)) {
      warnExceptInTest(
        `[request-logging-opt-ins] skipped request logging because ${optIns.length} opt-ins are stored, above the limit of ${MAX_REQUEST_LOGGING_OPT_INS}`
      );
      return null;
    }
    return resolveRequestLoggingMode(optIns, params);
  } catch {
    return null;
  }
}
