import * as z from 'zod';

const AdminApiErrorSchema = z.object({ error: z.string().min(1), message: z.string().optional() });

/** The longest wait an admin route may ask the browser to honour. */
const MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * A refused admin read: its HTTP status and, when the route sent a valid `Retry-After`, the
 * whole seconds the worker asked for. React Query's retry delay honours it.
 */
export class AdminApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'AdminApiError';
  }
}

/** The validated `Retry-After` of an admin reply: whole seconds in `[1, 3600]`, else undefined. */
function parseRetryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  const seconds = Number(raw);
  return seconds >= 1 && seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : undefined;
}

/**
 * The retry delay of an admin read: React Query's exponential default, raised to the wait the
 * route named when it refused with one.
 */
export function adminRetryDelay(attemptIndex: number, error: unknown): number {
  const fallback = Math.min(1_000 * 2 ** attemptIndex, 30_000);
  return error instanceof AdminApiError && error.retryAfterSeconds !== undefined
    ? Math.max(error.retryAfterSeconds * 1000, fallback)
    : fallback;
}

async function adminErrorMessage(response: Response): Promise<string> {
  const parsed = AdminApiErrorSchema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) return `Request failed: ${response.status}`;
  const { error, message } = parsed.data;
  return message ? `${error}: ${message}` : error;
}

export async function parseAdminResponse<T extends object>(
  response: Response,
  schema: z.ZodType<T>
): Promise<T> {
  if (!response.ok)
    throw new AdminApiError(
      await adminErrorMessage(response),
      response.status,
      parseRetryAfterSeconds(response.headers)
    );
  return schema.parse(await response.json());
}
