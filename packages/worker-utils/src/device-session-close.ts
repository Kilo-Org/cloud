import { z } from 'zod';

export const DEVICE_CLOSE_PATH = '/internal/device-session/revoke';
export const DEVICE_CLOSE_BATCH_LIMIT = 100;
const DEVICE_CLOSE_RPC_CONCURRENCY = 16;
const DEVICE_CLOSE_RPC_BUDGET_MS = 3_500;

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
        } catch {
          failed++;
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
          })
        );
    }
    return { confirmed, failed, timedOut, unattempted };
  } finally {
    clearTimeout(timer);
  }
}
