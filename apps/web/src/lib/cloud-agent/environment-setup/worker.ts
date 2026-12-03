import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
import type { CloudAgentEnvironmentSetupRun } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import {
  createCloudAgentNextClient,
  createCloudAgentNextClientForModel,
  type CloudAgentNextClient,
  type GetSessionOutput,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import { readPersonalUtsSession } from '@/lib/cloud-agent-next/personal-session-read';

export async function userCloudAgentClient(
  ctx: TRPCContext,
  organizationId?: string,
  model?: string
): Promise<CloudAgentNextClient> {
  const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
    headers: ctx.headersList,
    ...(organizationId ? { organizationId } : {}),
    tokenSource: 'cloud-agent',
  });
  if (!model) {
    return createCloudAgentNextClient(token);
  }
  const eligibility = await computeCloudAgentNextBalanceCheckEligibility({
    fromDb: db,
    user: ctx.user,
    modelId: model,
    ...(organizationId ? { organizationId } : {}),
  });
  return createCloudAgentNextClientForModel(token, {
    ...eligibility,
    ...(ctx.cloudAgentAuthority && { delegatedAuthority: true }),
  });
}

/**
 * `uts` selects the live, scoped UTS browser session for the setup agent's
 * status read. Only a personal (no organization) setup run whose request was
 * authenticated by a UTS browser session takes it; every other caller keeps the
 * legacy control token.
 */
export function usesEnvironmentSetupUtsRead(
  ctx: Pick<TRPCContext, 'scopedUtsBrowserSession'>,
  organizationId?: string | null
): boolean {
  return (
    process.env.CLOUD_AGENT_ENVIRONMENT_SETUP_READ_TOKEN_ISSUER === 'uts' &&
    (organizationId === undefined || organizationId === null) &&
    ctx.scopedUtsBrowserSession === true
  );
}

/**
 * The personal setup-agent state read over the caller's own live browser
 * session. It mints `cloud-agent-next:sessions.read` and verifies the returned
 * session belongs to that same user; callers must not retry it with the legacy
 * control token after a refusal.
 */
export async function readEnvironmentSetupUtsSession(
  ctx: TRPCContext,
  cloudAgentSessionId: string
): Promise<GetSessionOutput> {
  if (!SESSION_ID_RE.test(cloudAgentSessionId)) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent session state is unavailable',
    });
  }
  return readPersonalUtsSession(ctx, cloudAgentSessionId);
}

export async function sendSetupFollowUp(
  client: CloudAgentNextClient,
  run: CloudAgentEnvironmentSetupRun,
  prompt: string
): Promise<void> {
  if (!run.cloud_agent_session_id) return;
  try {
    await client.sendMessage({
      cloudAgentSessionId: run.cloud_agent_session_id,
      messageId: generateMessageId(),
      payload: {
        type: 'prompt',
        prompt,
        mode: 'code',
        model: run.data.model,
        ...(run.data.variant ? { variant: run.data.variant } : {}),
      },
      autoCommit: false,
    });
  } catch (error) {
    captureException(error, {
      tags: { source: 'environment-setup', op: 'follow-up' },
      extra: { runId: run.id },
    });
  }
}
