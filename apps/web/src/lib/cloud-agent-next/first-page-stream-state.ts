import 'server-only';
import type { PreparationAttempt } from '@kilocode/cloud-agent-sdk';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { CONTROL_PLANE_UPSTREAM_BUDGET_MS } from '@/lib/bounded-service-fetch';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { createCloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import { createScopedCloudAgentBrowserClient } from './scoped-browser-read';

export type FirstPageStreamState = {
  /** The latest stored event id, so the first connect replays from it. */
  watermarkEventId: number | null;
  /** The preparation rows the stream replays first, so the page shows them. */
  preparationAttempts: PreparationAttempt[];
};

const FIRST_PAGE_READ_SCOPE = 'cloud-agent-next:sessions.read';

type FirstPageContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'browserSessionFamily' | 'webSessionId' | 'webSessionPepper'
>;

function staleSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent stream state is unavailable',
  });
}

async function readUtsFirstPageStreamState(
  ctx: FirstPageContext,
  cloudAgentSessionId: string
): Promise<FirstPageStreamState> {
  const client = await createScopedCloudAgentBrowserClient(ctx, FIRST_PAGE_READ_SCOPE, unavailable);
  const input = { cloudAgentSessionId };
  const options = { signal: AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS) };
  try {
    const [session, attempts] = await Promise.all([
      client.query('getSession', input, options),
      client.query('getPreparationAttempts', input, options),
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

/** Reads the stream state the session's first transcript page carries. */
export async function readFirstPageStreamState(
  ctx: FirstPageContext,
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<FirstPageStreamState> {
  if (
    process.env.CLOUD_AGENT_FIRST_PAGE_READ_TOKEN_ISSUER === 'uts' &&
    organizationId === null &&
    ctx.browserSessionFamily === 'uts'
  ) {
    return readUtsFirstPageStreamState(ctx, cloudAgentSessionId);
  }

  let client: ReturnType<typeof createCloudAgentNextClient>;
  try {
    const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
      headers: ctx.headersList,
      organizationId: organizationId ?? undefined,
      tokenSource: 'cloud-agent',
    });
    client = createCloudAgentNextClient(token);
  } catch (error) {
    warn('control token', cloudAgentSessionId, error);
    return { watermarkEventId: null, preparationAttempts: [] };
  }

  const [watermarkEventId, preparationAttempts] = await Promise.all([
    client.getSession(cloudAgentSessionId).then(
      session => session.latestEventId ?? null,
      (error: unknown) => {
        warn('watermark', cloudAgentSessionId, error);
        return null;
      }
    ),
    // A worker without this read rejects it; the stream still sends the rows.
    client.getPreparationAttempts(cloudAgentSessionId).catch((error: unknown) => {
      warn('preparation attempts', cloudAgentSessionId, error);
      return [];
    }),
  ]);
  return { watermarkEventId, preparationAttempts };
}

function warn(read: string, cloudAgentSessionId: string, error: unknown): void {
  console.warn(
    `Failed to fetch ${read} for session ${cloudAgentSessionId}:`,
    error instanceof Error ? error.message : error
  );
}
