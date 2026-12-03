import 'server-only';
import type { PreparationAttempt } from '@kilocode/cloud-agent-sdk';
import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { createCloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import {
  readNativeUtsFirstPageStreamState,
  readUtsFirstPageStreamState,
} from './personal-session-read';

export type FirstPageStreamState = {
  /** The latest stored event id, so the first connect replays from it. */
  watermarkEventId: number | null;
  /** The preparation rows the stream replays first, so the page shows them. */
  preparationAttempts: PreparationAttempt[];
};

type FirstPageContext = Pick<
  TRPCContext,
  | 'user'
  | 'headersList'
  | 'scopedUtsBrowserSession'
  | 'webSessionId'
  | 'webSessionPepper'
  | 'userBearerFamily'
>;

/** Reads the stream state the session's first transcript page carries. */
export async function readFirstPageStreamState(
  ctx: FirstPageContext,
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<FirstPageStreamState> {
  if (!SESSION_ID_RE.test(cloudAgentSessionId)) {
    return { watermarkEventId: null, preparationAttempts: [] };
  }

  // A verified native UTS request decides by family before any selector: its own selector off
  // or a missing bearer is refused, never handed to the legacy control-token mint.
  if (ctx.userBearerFamily === 'uts') {
    if (process.env.CLOUD_AGENT_FIRST_PAGE_READ_TOKEN_ISSUER !== 'uts') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Cloud Agent stream state is unavailable',
      });
    }
    return readNativeUtsFirstPageStreamState(ctx, cloudAgentSessionId);
  }

  if (
    process.env.CLOUD_AGENT_FIRST_PAGE_READ_TOKEN_ISSUER === 'uts' &&
    organizationId === null &&
    ctx.scopedUtsBrowserSession === true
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
