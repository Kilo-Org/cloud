import 'server-only';
import { TRPCError } from '@trpc/server';
import { baseGetPendingInteractionsNextOutputSchema } from '@/routers/cloud-agent-next-schemas';
import { queryScopedPendingInteractions } from './scoped-browser-read';

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Pending interactions are temporarily unavailable. Try again.',
  });
}

export async function readScopedPendingInteractions(
  ctx: Parameters<typeof queryScopedPendingInteractions>[0],
  cloudAgentSessionId: string
) {
  try {
    const result = await queryScopedPendingInteractions(ctx, cloudAgentSessionId, unavailable);
    return baseGetPendingInteractionsNextOutputSchema.parse(result);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw unavailable();
  }
}
