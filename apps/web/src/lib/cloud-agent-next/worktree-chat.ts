import 'server-only';
import type { User } from '@kilocode/db/schema';
import { cli_sessions_v2, organization_memberships, organizations } from '@kilocode/db/schema';
import {
  activeOrganizationJoinCondition,
  organizationMembershipJoinCondition,
} from '@kilocode/worker-utils/organization-membership';
import {
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
  CREATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
  WORKSPACE_DELETING,
  WORKTREE_CHAT_CREATION_FAILED_MESSAGE,
  WORKTREE_CHAT_REGISTRATION_FAILED_MESSAGE,
  WORKTREE_SOURCE_NOT_ELIGIBLE_MESSAGE,
} from '@kilocode/session-ingest-contracts';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import type { TRPC_ERROR_CODE_KEY } from '@trpc/server/rpc';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import * as z from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { APP_CLIENT_HEADER, isMobileClient } from '@kilocode/web-shared/lib/app-headers';
import { createCloudAgentNextClient, type CreateWorktreeChatOutput } from './cloud-agent-client';
import { readCloudAgentErrorCode } from './cloud-agent-error';
import { mintWorkspaceBrowserAdmission } from './workspace-browser-admission';
import {
  findManifestWorkspaceForCloudAgentSession,
  findManifestWorkspaceForSession,
} from '@/lib/cloud-agent/worktree-session-manifest';

/** The current browser session a UTS-scoped create mints its exact admission from. */
type WorktreeChatBrowser = Pick<
  TRPCContext,
  'scopedUtsBrowserSession' | 'webSessionId' | 'utsBrowserSession'
>;

type CreateWorktreeChatOptions = {
  user: User;
  headersList?: Headers;
  sourceKiloSessionId?: string;
  cloudAgentSessionId?: string;
  operationKey: string;
  kiloSessionId?: string;
  organizationId?: string;
  browser?: WorktreeChatBrowser;
};

/**
 * `uts` selects the UTS arm for a request the auth layer already verified as a current browser
 * session. Every other caller keeps the previous issuer, so the cohort rollout never drops a
 * legacy browser; a selected request never falls back.
 */
function usesUtsWorktreeChat(browser: WorktreeChatBrowser | undefined): boolean {
  return browser?.scopedUtsBrowserSession === true;
}

const WORKTREE_TRPC_CODES = new Set<TRPC_ERROR_CODE_KEY>([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'PAYMENT_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'TIMEOUT',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'UNPROCESSABLE_CONTENT',
  'TOO_MANY_REQUESTS',
  'INTERNAL_SERVER_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
]);

const safeWorktreeErrorMessages = new Set([
  CREATION_IN_PROGRESS_MESSAGE,
  WORKSPACE_DELETING,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
  WORKTREE_SOURCE_NOT_ELIGIBLE_MESSAGE,
  WORKTREE_CHAT_CREATION_FAILED_MESSAGE,
  WORKTREE_CHAT_REGISTRATION_FAILED_MESSAGE,
]);

function rejectsProposedSessionId(error: unknown): boolean {
  if (
    !(error instanceof TRPCClientError) ||
    readCloudAgentErrorCode(error, WORKTREE_TRPC_CODES) !== 'BAD_REQUEST'
  ) {
    return false;
  }
  try {
    return z
      .tuple([
        z.object({
          code: z.literal('unrecognized_keys'),
          keys: z.tuple([z.literal('kiloSessionId')]),
          path: z.tuple([]),
        }),
      ])
      .safeParse(JSON.parse(error.message)).success;
  } catch {
    return false;
  }
}

export async function createWorktreeChat({
  user,
  headersList,
  sourceKiloSessionId,
  cloudAgentSessionId,
  operationKey,
  kiloSessionId,
  organizationId,
  browser,
}: CreateWorktreeChatOptions): Promise<CreateWorktreeChatOutput> {
  if (sourceKiloSessionId === undefined && cloudAgentSessionId === undefined) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'A source session is required' });
  }
  if (isMobileClient(headersList?.get(APP_CLIENT_HEADER))) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Worktree chats are only available in the browser',
    });
  }

  const organizationCondition = organizationId
    ? and(
        eq(cli_sessions_v2.organization_id, organizationId),
        isNotNull(organization_memberships.id),
        isNotNull(organizations.id)
      )
    : isNull(cli_sessions_v2.organization_id);

  // The workspace manifest names the source chat and its workspace without the retired row. A
  // chat that is not in any manifest of this scope falls back to the legacy row below.
  const scope = { userId: user.id, organizationId: organizationId ?? null };
  let source:
    | { kiloSessionId: string; cloudAgentSessionId: string | null; worktreeId: string | null }
    | undefined;

  if (sourceKiloSessionId !== undefined) {
    const placement = await findManifestWorkspaceForSession(db, scope, sourceKiloSessionId);
    if (placement !== null) {
      source = {
        kiloSessionId: sourceKiloSessionId,
        cloudAgentSessionId: placement.cloudAgentSessionId,
        worktreeId: placement.worktreeId,
      };
    }
  } else if (cloudAgentSessionId !== undefined) {
    const placement = await findManifestWorkspaceForCloudAgentSession(
      db,
      scope,
      cloudAgentSessionId
    );
    if (placement !== null) {
      source = {
        kiloSessionId: placement.sessionId,
        cloudAgentSessionId,
        worktreeId: placement.worktreeId,
      };
    }
  }

  if (source === undefined) {
    const [row] = await db
      .select({
        kiloSessionId: cli_sessions_v2.session_id,
        cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
        worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      })
      .from(cli_sessions_v2)
      .leftJoin(
        organization_memberships,
        organizationMembershipJoinCondition({
          kiloUserId: user.id,
          organizationIdColumn: cli_sessions_v2.organization_id,
        })
      )
      .leftJoin(organizations, activeOrganizationJoinCondition(cli_sessions_v2.organization_id))
      .where(
        and(
          sourceKiloSessionId === undefined
            ? undefined
            : eq(cli_sessions_v2.session_id, sourceKiloSessionId),
          cloudAgentSessionId === undefined
            ? undefined
            : eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId),
          eq(cli_sessions_v2.kilo_user_id, user.id),
          organizationCondition
        )
      )
      .limit(1);
    source = row;
  }

  if (!source) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Source session not found or access denied',
    });
  }

  const sourceCloudAgentSessionId = source.cloudAgentSessionId;
  if (
    sourceCloudAgentSessionId === null ||
    !cloudAgentSessionIdSchema.safeParse(sourceCloudAgentSessionId).success ||
    !cloudAgentWorktreeIdSchema.safeParse(source.worktreeId).success
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Source session is not part of a worktree',
    });
  }

  const uts = usesUtsWorktreeChat(browser);
  let token: string;
  if (uts) {
    // The exact scoped browser admission the Worker verifies before it seals the destination
    // runtime authority. No legacy control token is minted on this arm.
    token = (
      await mintWorkspaceBrowserAdmission(
        {
          user,
          headersList,
          webSessionId: browser?.webSessionId,
          utsBrowserSession: browser?.utsBrowserSession,
        },
        WORKTREE_CHAT_SCOPE,
        organizationId
      )
    ).token;
  } else {
    token = (
      await createControlTokenForRequest(user, 'cloud-agent-next', {
        headers: headersList ?? new Headers(),
        organizationId,
        tokenSource: 'cloud-agent',
      })
    ).token;
  }
  try {
    const client = createCloudAgentNextClient(
      token,
      uts
        ? {
            forwardedUtsBearer: true,
            ...(organizationId === undefined ? {} : { worktreeChatOrganizationId: organizationId }),
          }
        : undefined
    );
    const input = {
      sourceKiloSessionId: source.kiloSessionId,
      sourceCloudAgentSessionId,
      operationKey,
      ...(organizationId ? { kilocodeOrganizationId: organizationId } : {}),
      clientProvenance: 'browser' as const,
    };
    return await client
      .createWorktreeChat({ ...input, ...(kiloSessionId ? { kiloSessionId } : {}) })
      .catch(error => {
        // Older Workers reject the field before admission, so this retry cannot duplicate a chat.
        if (kiloSessionId && rejectsProposedSessionId(error)) {
          return client.createWorktreeChat(input);
        }
        throw error;
      });
  } catch (error) {
    if (error instanceof TRPCClientError) {
      const code = readCloudAgentErrorCode(error, WORKTREE_TRPC_CODES);
      if (code) {
        throw new TRPCError({
          code,
          message: safeWorktreeErrorMessages.has(error.message)
            ? error.message
            : 'Worktree chat request failed',
        });
      }
    }

    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Worktree chat service is unavailable',
    });
  }
}
