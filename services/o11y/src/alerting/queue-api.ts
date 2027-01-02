import { z } from 'zod';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

const QueueApiErrorResponseSchema = z.object({
  success: z.literal(false),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

export async function fetchQueueApi<TSuccess extends { success: true; result: unknown }>(
  fetchFn: FetchFn,
  token: string,
  url: string,
  label: string,
  successSchema: z.ZodType<TSuccess>
): Promise<TSuccess> {
  const response = await fetchFn(url, {
    redirect: 'manual',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5_000),
  });

  if (!response.ok) {
    throw new Error(`${label} request failed (${response.status})`);
  }

  const json = await response.json();
  const errorEnvelope = QueueApiErrorResponseSchema.safeParse(json);
  if (errorEnvelope.success) {
    const details =
      errorEnvelope.data.errors?.map(error => error.message).join('; ') || 'unknown error';
    throw new Error(`${label} request failed: ${details}`);
  }

  return successSchema.parse(json);
}
