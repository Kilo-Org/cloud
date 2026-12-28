import { TRPCError } from '@trpc/server';
import {
  parseTraceContext,
  traceHeaders,
  traceLogFields,
  type TraceContext,
} from '../../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import {
  cloudAgentWorktreeIdSchema,
  hostedWorkspacePullRequestRefreshResultSchema,
  hostedWorkspacePullRequestRefreshStatusSchema,
} from '@kilocode/session-ingest-contracts';
import { hasOrganizationAccess, readBoundedBody, redactErrorForLog } from '@kilocode/worker-utils';
import { z } from 'zod';
import { stsBrokerProof, readCloudAgentNextSecret } from '../../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { DEFAULT_BACKEND_URL } from '../../constants.js';
import { getPgDb } from '../../db/pg.js';
import { getCloudAgentWorkspace } from './hosted-workspace-access.js';
import { logger } from '../../logger.js';
import {
  readWorkspacePullRequestSummaries,
  workspacePullRequestKey,
  workspacePullRequestSummarySchema,
  type WorkspacePullRequestSummary,
} from '../../session/workspace-pull-request.js';
import type { Env } from '../../types.js';
import { STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH } from '@kilocode/sts-contracts';
import { webInternalCredential } from '../../web-internal-auth.js';
import { protectedProcedure } from '../auth.js';
import { requireInteractiveSessionSso } from '../../interactive-session-sso.js';

const REFRESH_PATH = '/api/internal/cloud-agent-next/hosted-workspace-pull-request/refresh';
const REFRESH_TIMEOUT_MS = 110_000;
const REFRESH_RESPONSE_MAX_BYTES = 256 * 1024;

type RefreshResult = z.infer<typeof hostedWorkspacePullRequestRefreshResultSchema>;

export const refreshHostedWorkspacePullRequestInput = z
  .object({ workspaceId: cloudAgentWorktreeIdSchema })
  .strict();

export const refreshHostedWorkspacePullRequestOutput = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    pullRequest: workspacePullRequestSummarySchema.nullable(),
    refresh: z
      .object({
        status: hostedWorkspacePullRequestRefreshStatusSchema,
        retryAt: z.string().nullable(),
      })
      .strict(),
  })
  .strict();

export const refreshHostedWorkspacePullRequest = protectedProcedure
  .input(refreshHostedWorkspacePullRequestInput)
  .output(refreshHostedWorkspacePullRequestOutput)
  .mutation(async ({ input, ctx }) => {
    const workspace = await getCloudAgentWorkspace(ctx, {
      kiloUserId: ctx.userId,
      workspaceId: input.workspaceId,
      sessionLimit: 1,
    });
    if (!workspace) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found' });
    }
    if (workspace.organizationId !== null) {
      const allowed = await hasOrganizationAccess(getPgDb(ctx.env), {
        kiloUserId: ctx.userId,
        organizationId: workspace.organizationId,
      });
      if (!allowed) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace access denied' });
      }
      await requireInteractiveSessionSso(ctx.env, workspace.organizationId);
    }

    const refresh = await requestWorkspacePullRequestRefresh(
      ctx.env,
      {
        workspaceId: input.workspaceId,
        userId: workspace.userId,
        organizationId: workspace.organizationId,
      },
      ctx.executionCtx,
      parseTraceContext(ctx.request.headers)
    );
    const summaries = await readWorkspacePullRequestSummaries(ctx.env, {
      userId: ctx.userId,
      workspaces: [workspace],
    });
    const pullRequest = summaries.get(workspacePullRequestKey(workspace)) ?? null;

    return {
      workspaceId: input.workspaceId,
      pullRequest,
      refresh: reconcileRefresh(refresh, pullRequest),
    };
  });

async function requestWorkspacePullRequestRefresh(
  env: Env,
  body: { workspaceId: string; userId: string; organizationId: string | null },
  ctx?: SecretsExecutionContext,
  traceContext?: TraceContext
): Promise<RefreshResult> {
  const backendUrl = (env.KILOCODE_BACKEND_BASE_URL ?? DEFAULT_BACKEND_URL)
    .trim()
    .replace(/\/+$/, '');
  const url = `${backendUrl}${REFRESH_PATH}`;
  const credential = await webInternalCredential({
    sts: env.STS,
    brokerProof: () => stsBrokerProof(env),
    production: env.ENVIRONMENT === 'production',
    url,
    token: STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
    legacySecret: () => readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET', ctx),
    ctx,
  });
  if (credential.kind === 'unavailable') {
    logger
      .withFields({
        credentialReason: credential.reason,
        ...traceLogFields(traceContext),
      })
      .error('hosted workspace PR refresh unavailable: no credential for the web app');
    return { status: 'unavailable', retryAt: null };
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        ...traceHeaders(traceContext),
        'content-type': 'application/json',
        ...credential.headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      redirect: 'manual',
    });

    if (response.status === 404) {
      await response.body?.cancel();
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found' });
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      logger
        .withFields({ status: response.status, ...traceLogFields(traceContext) })
        .error('hosted workspace PR refresh rejected');
      return { status: 'unavailable', retryAt: null };
    }
    if (!response.ok) {
      await response.body?.cancel();
      logger
        .withFields({ status: response.status, ...traceLogFields(traceContext) })
        .error('hosted workspace PR refresh failed');
      return { status: 'failed', retryAt: null };
    }

    if (response.body === null) {
      logger
        .withFields(traceLogFields(traceContext))
        .error('hosted workspace PR refresh returned an unreadable result');
      return { status: 'failed', retryAt: null };
    }
    const read = await readBoundedBody(response.body, REFRESH_RESPONSE_MAX_BYTES, {
      deadlineMs: REFRESH_TIMEOUT_MS,
    });
    if (!read.ok) {
      logger
        .withFields(traceLogFields(traceContext))
        .error('hosted workspace PR refresh returned an unreadable result');
      return { status: 'failed', retryAt: null };
    }
    let responseBody: unknown;
    try {
      responseBody = JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes)
      );
    } catch {
      logger
        .withFields(traceLogFields(traceContext))
        .error('hosted workspace PR refresh returned an invalid result');
      return { status: 'failed', retryAt: null };
    }
    const parsed = hostedWorkspacePullRequestRefreshResultSchema.safeParse(responseBody);
    if (!parsed.success) {
      logger
        .withFields(traceLogFields(traceContext))
        .error('hosted workspace PR refresh returned an invalid result');
      return { status: 'failed', retryAt: null };
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    logger
      .withFields({
        errorClass: error instanceof Error ? error.name : typeof error,
        error: redactErrorForLog(error).error,
        ...traceLogFields(traceContext),
      })
      .error('hosted workspace PR refresh request failed');
    return { status: 'failed', retryAt: null };
  }
}

function reconcileRefresh(
  refresh: RefreshResult,
  pullRequest: WorkspacePullRequestSummary | null
): RefreshResult {
  if (pullRequest !== null && (refresh.status === 'no_pr' || refresh.status === 'refreshed')) {
    return { status: 'refreshed', retryAt: refresh.retryAt };
  }
  if (pullRequest === null && refresh.status === 'refreshed') {
    return { status: 'no_pr', retryAt: refresh.retryAt };
  }
  return refresh;
}
