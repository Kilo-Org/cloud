import 'server-only';
import type { PreparationAttempt } from '@kilocode/cloud-agent-sdk';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import type { GetSessionOutput } from './cloud-agent-client';
import { createScopedCloudAgentBrowserClient } from './scoped-browser-read';

const SESSION_READ_SCOPE = 'cloud-agent-next:sessions.read';

type BrowserReadContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;

export function usesPersonalUtsRuntimeRead(
  ctx: Pick<TRPCContext, 'scopedUtsBrowserSession'>,
  organizationId: string | null
): boolean {
  return (
    process.env.CLOUD_AGENT_RUNTIME_READ_TOKEN_ISSUER === 'uts' &&
    organizationId === null &&
    ctx.scopedUtsBrowserSession === true
  );
}

function staleSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent stream state is unavailable',
  });
}

async function personalSessionQuery(ctx: BrowserReadContext, cloudAgentSessionId: string) {
  const client = await createScopedCloudAgentBrowserClient(ctx, SESSION_READ_SCOPE, unavailable);
  const input = { cloudAgentSessionId };
  const options = { signal: AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS) };
  return (procedure: 'getSession' | 'getPreparationAttempts') =>
    client.query(procedure, input, options);
}

export async function readPersonalUtsSession(ctx: BrowserReadContext, cloudAgentSessionId: string) {
  const query = await personalSessionQuery(ctx, cloudAgentSessionId);
  try {
    return (await query('getSession')) as GetSessionOutput;
  } catch (error) {
    if (error instanceof TRPCClientError && error.data?.code === 'UNAUTHORIZED') {
      throw staleSession();
    }
    throw error;
  }
}

export async function readUtsFirstPageStreamState(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string
) {
  const query = await personalSessionQuery(ctx, cloudAgentSessionId);
  try {
    const [session, attempts] = await Promise.all([
      query('getSession'),
      query('getPreparationAttempts'),
    ]);
    if (typeof session !== 'object' || session === null || !Array.isArray(attempts)) {
      throw unavailable();
    }
    const latest = 'latestEventId' in session ? session.latestEventId : undefined;
    if (latest != null && typeof latest !== 'number') throw unavailable();
    return {
      watermarkEventId: latest ?? null,
      preparationAttempts: attempts as PreparationAttempt[],
    };
  } catch (error) {
    if (error instanceof TRPCClientError) {
      if (error.data?.code === 'UNAUTHORIZED') throw staleSession();
      if (error.data?.code === 'FORBIDDEN') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent session access denied' });
      }
    }
    throw unavailable();
  }
}
