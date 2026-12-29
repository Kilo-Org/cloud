import { z } from 'zod';

export const DEVICE_CLOSE_PATH = '/internal/device-session/revoke';
export const DEVICE_CLOSE_BATCH_LIMIT = 100;
const DEVICE_CLOSE_RPC_CONCURRENCY = 16;
const DEVICE_CLOSE_RPC_BUDGET_MS = 3_500;
const MAX_ERROR_ATTRIBUTION_ENTRIES = 8;
const MAX_ERROR_ATTRIBUTION_LENGTH = 64;

function boundedToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_ERROR_ATTRIBUTION_LENGTH);
}

type ErrorAttribution = {
  errorClass: string;
  errorCode?: string;
  causeClass?: string;
  causeCode?: string;
};

function summarizeError(error: unknown): ErrorAttribution {
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  const errorClass =
    boundedToken(error instanceof Error ? error.name : undefined) ??
    boundedToken(record?.constructor?.name) ??
    typeof error;
  const errorCode = boundedToken(record?.code);
  const attribution: ErrorAttribution = { errorClass };
  if (errorCode !== undefined) attribution.errorCode = errorCode;
  const cause = error instanceof Error ? error.cause : record?.cause;
  if (cause !== undefined) {
    const causeRecord =
      typeof cause === 'object' && cause !== null ? (cause as Record<string, unknown>) : undefined;
    const causeClass =
      boundedToken(cause instanceof Error ? cause.name : undefined) ??
      boundedToken(causeRecord?.constructor?.name) ??
      typeof cause;
    attribution.causeClass = causeClass;
    const causeCode = boundedToken(causeRecord?.code);
    if (causeCode !== undefined) attribution.causeCode = causeCode;
  }
  return attribution;
}

export const deviceCloseBatchBody = z.strictObject({
  userIds: z.array(z.string().min(1).max(128)).min(1).max(DEVICE_CLOSE_BATCH_LIMIT),
});
export const deviceCloseSessionIngestSingleBody = z.object({
  kiloUserId: z.string().min(1),
  deviceSessionId: z.uuid().optional(),
  userIds: z.never().optional(),
});
export const deviceCloseEventServiceSingleBody = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.uuid().optional(),
  userIds: z.never().optional(),
});
export const deviceCloseSessionIngestBody = z.union([
  deviceCloseBatchBody,
  deviceCloseSessionIngestSingleBody,
]);
export const deviceCloseEventServiceBody = z.union([
  deviceCloseBatchBody,
  deviceCloseEventServiceSingleBody,
]);

export type DeviceCloseReceiver = 'session-ingest' | 'event-service';

export function deviceCloseSingleBody(
  receiver: DeviceCloseReceiver,
  input: { kiloUserId: string; deviceSessionId?: string }
): { kiloUserId: string; deviceSessionId?: string } | { userId: string; deviceSessionId?: string } {
  return receiver === 'event-service'
    ? { userId: input.kiloUserId, deviceSessionId: input.deviceSessionId }
    : { kiloUserId: input.kiloUserId, deviceSessionId: input.deviceSessionId };
}
export const deviceCloseBatchResult = z.strictObject({
  confirmed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  timedOut: z.number().int().nonnegative(),
  unattempted: z.number().int().nonnegative(),
});

export async function closeDeviceSessionsBatch(
  receiver: DeviceCloseReceiver,
  userIds: string[],
  close: (userId: string) => Promise<number>
): Promise<z.infer<typeof deviceCloseBatchResult>> {
  let started = 0;
  let confirmed = 0;
  let failed = 0;
  let attributionOverflow = 0;
  const errorAttribution = new Map<string, ErrorAttribution & { count: number }>();
  let expired = false;
  const deadline = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    expired = true;
    deadline.resolve();
  }, DEVICE_CLOSE_RPC_BUDGET_MS);
  try {
    const drain = async () => {
      while (!expired && started < userIds.length) {
        const userId = userIds[started++];
        try {
          await close(userId);
          confirmed++;
        } catch (error) {
          failed++;
          const attribution = summarizeError(error);
          const key = JSON.stringify(attribution);
          const existing = errorAttribution.get(key);
          if (existing) {
            existing.count++;
          } else if (errorAttribution.size < MAX_ERROR_ATTRIBUTION_ENTRIES) {
            errorAttribution.set(key, { ...attribution, count: 1 });
          } else {
            attributionOverflow++;
          }
        }
      }
    };
    await Promise.race([
      Promise.all(
        Array.from({ length: Math.min(DEVICE_CLOSE_RPC_CONCURRENCY, userIds.length) }, drain)
      ),
      deadline.promise,
    ]);
    const timedOut = started - confirmed - failed;
    const unattempted = userIds.length - started;
    for (const [reason, count] of [
      ['rpc_failed', failed],
      ['rpc_timeout', timedOut],
      ['rpc_unattempted', unattempted],
    ] as const) {
      if (count > 0)
        console.error(
          JSON.stringify({
            event: 'device_session_close_batch_unconfirmed',
            receiver,
            reason,
            count,
            ...(reason === 'rpc_failed' && errorAttribution.size > 0
              ? {
                  errors: [...errorAttribution.values()].sort((a, b) =>
                    JSON.stringify(a).localeCompare(JSON.stringify(b))
                  ),
                  ...(attributionOverflow > 0 ? { overflow: attributionOverflow } : {}),
                }
              : {}),
          })
        );
    }
    return { confirmed, failed, timedOut, unattempted };
  } finally {
    clearTimeout(timer);
  }
}
