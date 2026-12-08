import { z } from 'zod';

export const LOG_UPLOAD_BODY_TIMEOUT_MS = 30_000;
/**
 * One allocation's upload rate window. The wrapper sends a diagnostic batch
 * every 5 s and an archive every 30 s, so a long-lived allocation must not
 * exhaust a lifetime budget (D2).
 */
export const LOG_UPLOAD_WINDOW_MS = 60 * 60 * 1000;
/**
 * Twice the worst-case hourly reservation: 120 archives at the 8 MiB archive
 * cap plus 720 batches at the 256 KiB batch cap is about 1.14 GiB per hour.
 */
export const LOG_UPLOAD_MAX_WINDOW_BYTES = 2280 * 1024 * 1024;
/** Twice the normal hourly request rate of 120 archives and 720 batches. */
export const LOG_UPLOAD_MAX_WINDOW_REQUESTS = 1_680;

/** The owner's verdict for one log upload reservation. */
export type LogUploadReservation = 'admitted' | 'inactive' | 'rate_exhausted';

const BUDGET_KEY = 'log_upload_budget';
const budgetSchema = z.object({
  scope: z.string(),
  bytes: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  /** Absent on rows written before the rate window replaced the lifetime budget. */
  windowStartedAt: z.number().int().nonnegative().optional(),
});

/**
 * Reserves one upload against the allocation's hourly rate window. The caller
 * authenticates the current runtime before reserving. A legacy row without a
 * start time begins a fresh window; a current row keeps its counters until its
 * window rolls over. Failed writes still consume the window.
 */
export async function reserveLogUploadBudget(
  storage: DurableObjectStorage,
  scope: string,
  bytes: number,
  now = Date.now()
): Promise<boolean> {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > LOG_UPLOAD_MAX_WINDOW_BYTES)
    return false;
  return storage.transaction(async tx => {
    const raw = await tx.get<unknown>(BUDGET_KEY);
    const saved = raw === undefined ? undefined : budgetSchema.parse(raw);
    const budget =
      saved !== undefined &&
      saved.scope === scope &&
      saved.windowStartedAt !== undefined &&
      now - saved.windowStartedAt < LOG_UPLOAD_WINDOW_MS
        ? saved
        : { scope, bytes: 0, requests: 0, windowStartedAt: now };
    if (
      budget.requests >= LOG_UPLOAD_MAX_WINDOW_REQUESTS ||
      budget.bytes + bytes > LOG_UPLOAD_MAX_WINDOW_BYTES
    )
      return false;
    await tx.put(BUDGET_KEY, {
      scope,
      bytes: budget.bytes + bytes,
      requests: budget.requests + 1,
      windowStartedAt: budget.windowStartedAt,
    });
    return true;
  });
}

export class LogUploadReadError extends Error {
  constructor(readonly status: 408 | 413) {
    super(status === 408 ? 'Log upload timed out' : 'Log body too large');
  }
}

/** Bounds the complete body read, even when a sender never sends another chunk or EOF. */
export async function readLogUploadBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new LogUploadReadError(408)), LOG_UPLOAD_BODY_TIMEOUT_MS);
  });
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const result = await Promise.race([reader.read(), timeout]);
      if (result.done) break;
      const value: unknown = result.value;
      if (!(value instanceof Uint8Array)) throw new LogUploadReadError(413);
      length += value.byteLength;
      if (length > maxBytes) throw new LogUploadReadError(413);
      chunks.push(value);
    }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } finally {
    clearTimeout(timer);
    // Guest-controlled cancellation must not extend the body deadline.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
