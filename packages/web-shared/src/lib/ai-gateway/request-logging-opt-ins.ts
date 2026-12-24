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

export async function createRequestLoggingOptIn(
  entry: RequestLoggingOptIn
): Promise<'created' | 'duplicate' | 'full'> {
  const validated = RequestLoggingOptInSchema.parse(entry);
  return db.transaction(async tx => {
    await tx
      .insert(ai_gateway_request_logging_opt_ins)
      .values({ opt_ins: [] })
      .onConflictDoNothing();
    const [row] = await tx
      .select({ optIns: ai_gateway_request_logging_opt_ins.opt_ins })
      .from(ai_gateway_request_logging_opt_ins)
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1))
      .for('update');
    if (!row) throw new Error('Request logging opt-in state row is missing');

    const now = Date.now();
    const optIns = RequestLoggingOptInsSchema.parse(row.optIns).filter(
      optIn => !isOptInExpired(optIn, now)
    );
    if (
      optIns.some(
        optIn =>
          optIn.target_type === validated.target_type && optIn.target_id === validated.target_id
      )
    ) {
      return 'duplicate' as const;
    }
    if (optIns.length >= MAX_REQUEST_LOGGING_OPT_INS) return 'full' as const;

    const updatedOptIns = [...optIns, validated];
    await tx
      .update(ai_gateway_request_logging_opt_ins)
      .set({ opt_ins: updatedOptIns })
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1));
    return 'created' as const;
  });
}

export async function deleteRequestLoggingOptIn(id: string): Promise<RequestLoggingOptIn | null> {
  return db.transaction(async tx => {
    const [row] = await tx
      .select({ optIns: ai_gateway_request_logging_opt_ins.opt_ins })
      .from(ai_gateway_request_logging_opt_ins)
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1))
      .for('update');
    if (!row) return null;

    const optIns = RequestLoggingOptInsSchema.parse(row.optIns);
    const deleted = optIns.find(entry => entry.id === id);
    if (!deleted) return null;
    const remaining = optIns.filter(entry => entry.id !== id);

    await tx
      .update(ai_gateway_request_logging_opt_ins)
      .set({ opt_ins: remaining })
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1));
    return deleted;
  });
}

/**
 * Removes every account-scoped opt-in for a deleted Cloud user. Organization
 * entries and other accounts stay untouched.
 */
export async function deleteRequestLoggingOptInsForAccount(accountId: string): Promise<number> {
  return db.transaction(async tx => {
    const [row] = await tx
      .select({ optIns: ai_gateway_request_logging_opt_ins.opt_ins })
      .from(ai_gateway_request_logging_opt_ins)
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1))
      .for('update');
    if (!row) return 0;

    const optIns = RequestLoggingOptInsSchema.parse(row.optIns);
    const remaining = optIns.filter(
      entry => !(entry.target_type === 'account' && entry.target_id === accountId)
    );
    const deletedCount = optIns.length - remaining.length;
    if (deletedCount > 0) {
      await tx
        .update(ai_gateway_request_logging_opt_ins)
        .set({ opt_ins: remaining })
        .where(eq(ai_gateway_request_logging_opt_ins.id, 1));
    }
    return deletedCount;
  });
}

export async function deleteExpiredRequestLoggingOptIns(): Promise<number> {
  return db.transaction(async tx => {
    const [row] = await tx
      .select({ optIns: ai_gateway_request_logging_opt_ins.opt_ins })
      .from(ai_gateway_request_logging_opt_ins)
      .where(eq(ai_gateway_request_logging_opt_ins.id, 1))
      .for('update');
    if (!row) return 0;

    const now = Date.now();
    const optIns = RequestLoggingOptInsSchema.parse(row.optIns);
    const remaining = optIns.filter(entry => !isOptInExpired(entry, now));
    const deletedCount = optIns.length - remaining.length;
    if (deletedCount > 0) {
      await tx
        .update(ai_gateway_request_logging_opt_ins)
        .set({ opt_ins: remaining })
        .where(eq(ai_gateway_request_logging_opt_ins.id, 1));
    }
    return deletedCount;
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
