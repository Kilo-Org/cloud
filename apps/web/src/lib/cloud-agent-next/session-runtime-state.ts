import 'server-only';
import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { z } from 'zod';
import type { baseGetSessionNextOutputSchema } from '@/routers/cloud-agent-next-schemas';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { isSessionNotFoundError, isTransientRuntimeError } from '@/lib/session-trpc-errors';
import { createCloudAgentNextClient } from './cloud-agent-client';
import {
  readNativeUtsSession,
  readPersonalUtsSession,
  usesNativeUtsRuntimeRead,
  usesPersonalUtsRuntimeRead,
} from './personal-session-read';

export type CliSessionRuntimeState = z.infer<typeof baseGetSessionNextOutputSchema>;

export async function prepareRuntimeSessionRead(
  ctx: TRPCContext,
  organizationId: string | null,
  cloudAgentSessionId: string
) {
  const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
    headers: ctx.headersList,
    organizationId: organizationId ?? undefined,
    tokenSource: 'cloud-agent',
  });
  // A forwarded UTS bearer goes only to the canonical Worker, with no internal key.
  const client =
    ctx.userBearerFamily === 'uts'
      ? createCloudAgentNextClient(token, { forwardedUtsBearer: true })
      : createCloudAgentNextClient(token);
  return () =>
    organizationId === null
      ? client.getSessionIfPresent(cloudAgentSessionId)
      : client.getSessionIfPresent(cloudAgentSessionId, organizationId);
}

/**
 * Reads a CLI session's runtime state from the Durable Object. Returns null when
 * the session has no cloud runtime recorded, its stored ID is unsupported, or
 * the runtime no longer exists. Failures reading a supported runtime ID still
 * propagate to the caller.
 */
export async function readCliSessionRuntimeState(
  ctx: TRPCContext,
  session: {
    session_id: string;
    organization_id: string | null;
    cloud_agent_session_id: string | null;
  }
): Promise<CliSessionRuntimeState | null> {
  const { session_id, organization_id, cloud_agent_session_id } = session;

  if (!cloud_agent_session_id) return null;
  if (!SESSION_ID_RE.test(cloud_agent_session_id)) {
    console.debug('Stored runtime identifier is unsupported; returning historical metadata');
    return null;
  }

  const nativeUts = usesNativeUtsRuntimeRead(ctx, organization_id);
  const useUts = usesPersonalUtsRuntimeRead(ctx, organization_id);
  // Mint the control token before entering the Worker-error catch so local
  // resource-delegation refusals (401/403/503) propagate unchanged instead
  // of being translated to INTERNAL_SERVER_ERROR. A native UTS bearer reading an
  // organization session forwards itself as that control token, which rechecks the
  // organization binding, membership and SSO policy.
  const readRuntime = nativeUts
    ? () => readNativeUtsSession(ctx, cloud_agent_session_id)
    : useUts
      ? () => readPersonalUtsSession(ctx, cloud_agent_session_id)
      : await prepareRuntimeSessionRead(ctx, organization_id, cloud_agent_session_id);
  try {
    return await readRuntime();
  } catch (error) {
    if ((useUts || nativeUts) && error instanceof TRPCError) throw error;
    // Only swallow "not found" errors - these indicate legacy sessions
    // For transient errors (network, timeout, 5xx), re-throw so the client can retry
    if (isSessionNotFoundError(error)) {
      console.log(`Session ${session_id} not found in cloud-agent DO - treating as legacy session`);
      // runtimeState stays null
      return null;
    } else if (isTransientRuntimeError(error)) {
      console.error(
        `Session runtime state temporarily unavailable for session ${session_id}:`,
        error instanceof Error ? error.message : error
      );
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session runtime state is temporarily unavailable',
        cause: error,
      });
    } else {
      console.error(
        `Failed to fetch runtime state for session ${session_id}:`,
        error instanceof Error ? error.message : error
      );
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch session runtime state',
        cause: error,
      });
    }
  }
}
