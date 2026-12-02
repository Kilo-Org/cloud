import 'server-only';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  createScopedCloudAgentClient,
  staleBrowserSession,
  type ScopedBrowserContext,
} from './scoped-browser-client';

type BrowserReadProcedures = {
  'cloud-agent-next:sessions.read': 'getSession' | 'getPreparationAttempts';
  'cloud-agent-next:pending-interactions.read': 'getPendingInteractions';
};

async function createScopedBrowserQuery<Scope extends keyof BrowserReadProcedures>(
  ctx: ScopedBrowserContext,
  scope: Scope,
  cloudAgentSessionId: string,
  unavailable: () => TRPCError,
  outerSignal?: AbortSignal
) {
  const client = await createScopedCloudAgentClient(ctx, scope, unavailable, outerSignal);
  return async (procedure: BrowserReadProcedures[Scope]): Promise<unknown> => {
    try {
      return await client.query(procedure, { cloudAgentSessionId }, { signal: outerSignal });
    } catch (error) {
      if (error instanceof TRPCClientError) {
        if (error.data?.code === 'UNAUTHORIZED') throw staleBrowserSession();
        if (error.data?.code === 'FORBIDDEN') {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent session access denied' });
        }
      }
      throw error;
    }
  };
}

export async function createScopedSessionQueries(
  ctx: ScopedBrowserContext,
  cloudAgentSessionId: string,
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  const query = await createScopedBrowserQuery(
    ctx,
    'cloud-agent-next:sessions.read',
    cloudAgentSessionId,
    unavailable,
    signal
  );
  return {
    getSession: () => query('getSession'),
    getPreparationAttempts: () => query('getPreparationAttempts'),
  };
}

export async function queryScopedPendingInteractions(
  ctx: ScopedBrowserContext,
  cloudAgentSessionId: string,
  unavailable: () => TRPCError
) {
  const query = await createScopedBrowserQuery(
    ctx,
    'cloud-agent-next:pending-interactions.read',
    cloudAgentSessionId,
    unavailable
  );
  return query('getPendingInteractions');
}
