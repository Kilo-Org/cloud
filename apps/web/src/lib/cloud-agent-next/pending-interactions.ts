import 'server-only';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import { baseGetPendingInteractionsNextOutputSchema } from '@/routers/cloud-agent-next-schemas';
import { createScopedCloudAgentBrowserClient } from './scoped-browser-read';

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Pending interactions are temporarily unavailable. Try again.',
  });
}

export async function readScopedPendingInteractions(
  ctx: Parameters<typeof createScopedCloudAgentBrowserClient>[0],
  cloudAgentSessionId: string
) {
  const client = await createScopedCloudAgentBrowserClient(
    ctx,
    'cloud-agent-next:pending-interactions.read',
    unavailable
  );
  try {
    const result = await client.query(
      'getPendingInteractions',
      { cloudAgentSessionId },
      { signal: AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS) }
    );
    return baseGetPendingInteractionsNextOutputSchema.parse(result);
  } catch (error) {
    if (error instanceof TRPCClientError) {
      if (error.data?.code === 'UNAUTHORIZED') {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'Browser session is no longer current',
        });
      }
      if (error.data?.code === 'FORBIDDEN') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent session access denied' });
      }
    }
    throw unavailable();
  }
}
