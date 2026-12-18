import 'server-only';
import type { PreparationAttempt } from '@kilocode/cloud-agent-sdk';
import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { createCloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import {
  readNativeUtsFirstPageStreamState,
  readUtsFirstPageStreamState,
  usesNativeUtsRuntimeRead,
} from './personal-session-read';
import type { ScopedBrowserContext } from './scoped-browser-client';

export type FirstPageStreamState = {
  /** The latest stored event id, so the first connect replays from it. */
  watermarkEventId: number | null;
  /** The preparation rows the stream replays first, so the page shows them. */
  preparationAttempts: PreparationAttempt[];
};

type FirstPageContext = ScopedBrowserContext & Pick<TRPCContext, 'userBearerFamily'>;

/** Reads the stream state the session's first transcript page carries. */
export async function readFirstPageStreamState(
  ctx: FirstPageContext,
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<FirstPageStreamState> {
  if (!SESSION_ID_RE.test(cloudAgentSessionId)) {
    return { watermarkEventId: null, preparationAttempts: [] };
  }

  // A verified native UTS request reads a personal session over its own forwarded bearer. For an
  // organization session the control-token path below forwards the same bearer, never a legacy
  // mint, and rechecks the organization binding, membership and SSO policy.
  if (usesNativeUtsRuntimeRead(ctx, organizationId)) {
    return readNativeUtsFirstPageStreamState(ctx, cloudAgentSessionId);
  }

  if (organizationId === null && ctx.scopedUtsBrowserSession === true) {
    return readUtsFirstPageStreamState(ctx, cloudAgentSessionId);
  }

  let client: ReturnType<typeof createCloudAgentNextClient>;
  try {
    const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
      headers: ctx.headersList,
      organizationId: organizationId ?? undefined,
      tokenSource: 'cloud-agent',
    });
    // A forwarded UTS bearer goes only to the canonical Worker, with no internal key.
    client =
      ctx.userBearerFamily === 'uts'
        ? createCloudAgentNextClient(token, { forwardedUtsBearer: true })
        : createCloudAgentNextClient(token);
  } catch (error) {
    warn('control token', cloudAgentSessionId, error);
    return { watermarkEventId: null, preparationAttempts: [] };
  }

  const [watermarkEventId, preparationAttempts] = await Promise.all([
    (organizationId === null
      ? client.getSession(cloudAgentSessionId)
      : client.getSession(cloudAgentSessionId, organizationId)
    ).then(
      session => session.latestEventId ?? null,
      (error: unknown) => {
        warn('watermark', cloudAgentSessionId, error);
        return null;
      }
    ),
    // A worker without this read rejects it; the stream still sends the rows.
    (organizationId === null
      ? client.getPreparationAttempts(cloudAgentSessionId)
      : client.getPreparationAttempts(cloudAgentSessionId, organizationId)
    ).catch((error: unknown) => {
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
