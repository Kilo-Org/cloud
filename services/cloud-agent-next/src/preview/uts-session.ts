import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  PreviewSessionClaimsSchema,
  PreviewSessionIssueResultSchema,
  TicketRedemptionSchema,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_PATH,
  UTS_PREVIEW_SESSION_VERIFY_PATH,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
  UTS_PREVIEW_TICKET_AUDIENCE,
  previewTicketResource,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { PreviewEntryClaims } from '../auth.js';
import type { PreviewProviderCoordinates } from '../control-plane/sandbox/preview-target.js';
import type { Env } from '../types.js';
import { requestUtsLocalCredential } from '../uts-local-credentials.js';
import { previewTargetId, type PreviewHostMatch } from './host.js';

export type PreviewTicketRedeemer = {
  redeem(ticket: string, audience: string, purpose: 'preview', resource: string): Promise<unknown>;
};

const RedemptionSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('redeemed'), redemption: TicketRedemptionSchema }),
  z.strictObject({ status: z.enum(['refused', 'invalid_ticket', 'unavailable', 'failed']) }),
]);

type Answer<T> = { status: 'ok'; value: T } | { status: 'denied' | 'unavailable' };

export async function redeemUtsPreviewEntry(
  env: Env,
  match: PreviewHostMatch,
  ticket: string
): Promise<Answer<PreviewEntryClaims>> {
  const targetId = previewTargetId(match);
  if (targetId === null) return { status: 'denied' };
  if (!env.UTS_TICKET_REDEEMER) return { status: 'unavailable' };
  const resource = previewTicketResource({ targetId, port: match.port });
  let reply: unknown;
  try {
    reply = await env.UTS_TICKET_REDEEMER.redeem(
      ticket,
      UTS_PREVIEW_TICKET_AUDIENCE,
      'preview',
      resource
    );
  } catch {
    return { status: 'unavailable' };
  }
  const result = RedemptionSchema.safeParse(reply);
  if (!result.success || result.data.status === 'unavailable' || result.data.status === 'failed') {
    return { status: 'unavailable' };
  }
  if (result.data.status !== 'redeemed') return { status: 'denied' };
  const redeemed = result.data.redemption;
  if (
    redeemed.purpose !== 'preview' ||
    redeemed.audience !== UTS_PREVIEW_TICKET_AUDIENCE ||
    redeemed.resource !== resource ||
    redeemed.client_id !== 'kilo-web'
  ) {
    return { status: 'denied' };
  }
  return {
    status: 'ok',
    value: {
      ...(match.worktreeId !== undefined
        ? { worktreeId: match.worktreeId }
        : { cloudAgentSessionId: match.cloudAgentSessionId }),
      port: match.port,
      userId: redeemed.sub,
      ...(redeemed.org === undefined ? {} : { organizationId: redeemed.org }),
    },
  };
}

export async function issueUtsPreviewSession(
  env: Env,
  ticket: string,
  host: string,
  claims: PreviewEntryClaims,
  coordinates: PreviewProviderCoordinates,
  ctx?: SecretsExecutionContext
) {
  const targetId = previewTargetId(claims);
  if (targetId === null) return { status: 'denied' } as const;
  const { provider, logicalSandboxId, allocationRef } = coordinates;
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_PATH,
    UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    {
      ticket,
      binding: { targetId, host, port: claims.port, provider, logicalSandboxId, allocationRef },
    },
    ctx
  );
  if (result.status !== 'ok') return result;
  const parsed = PreviewSessionIssueResultSchema.safeParse(result.body);
  return parsed.success
    ? ({ status: 'ok', value: parsed.data } as const)
    : ({ status: 'unavailable' } as const);
}

type BoundPreviewClaims = PreviewEntryClaims &
  Pick<PreviewProviderCoordinates, 'logicalSandboxId' | 'allocationRef'> & { provider: string };

export async function verifyUtsPreviewSession(
  env: Env,
  credential: string,
  host: string,
  match: PreviewHostMatch,
  ctx?: SecretsExecutionContext
): Promise<Answer<BoundPreviewClaims>> {
  const result = await requestUtsLocalCredential(
    env,
    UTS_PREVIEW_SESSION_VERIFY_PATH,
    UTS_PREVIEW_SESSION_VERIFY_SCOPE,
    { credential, host },
    ctx
  );
  if (result.status !== 'ok') return result;
  const parsed = PreviewSessionClaimsSchema.safeParse(result.body);
  if (!parsed.success) return { status: 'unavailable' };
  const { userId, organizationId, targetId, port, provider, logicalSandboxId, allocationRef } =
    parsed.data;
  if (
    parsed.data.host !== host ||
    targetId !== previewTargetId(match) ||
    port !== match.port ||
    parsed.data.expiresAt * 1000 <= Date.now()
  ) {
    return { status: 'denied' };
  }
  return {
    status: 'ok',
    value: {
      ...(match.worktreeId !== undefined
        ? { worktreeId: match.worktreeId }
        : { cloudAgentSessionId: match.cloudAgentSessionId }),
      userId,
      ...(organizationId === undefined ? {} : { organizationId }),
      port,
      provider,
      logicalSandboxId,
      allocationRef,
    },
  };
}
