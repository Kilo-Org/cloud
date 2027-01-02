import 'server-only';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import type { z } from 'zod';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import { sessionReadUnavailableError } from '@/lib/session-trpc-errors';
import {
  CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
} from '@kilocode/uts-contracts';
import type { PersonalEnvironmentBuildRead } from '@cloud-agent-shared/personal-environment-build-read';
import { previewTargetSchema, type PreviewTarget } from '@cloud-agent-shared/preview-target';
import {
  baseGetMessageResultNextOutputSchema,
  baseGetSessionMessagesPageNextOutputSchema,
  workerPreviewOptionsSchema,
} from '@/routers/cloud-agent-next-schemas';
import {
  createScopedCloudAgentClient,
  staleBrowserSession,
  type ScopedBrowserContext,
} from './scoped-browser-client';

type BrowserReadContext = ScopedBrowserContext;

type BrowserReadProcedures = {
  [CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE]: 'getSession' | 'getPreparationAttempts';
  'cloud-agent-next:pending-interactions.read': 'getPendingInteractions';
  'cloud-agent-next:org-message-result.read': 'getMessageResult';
  'cloud-agent-next:allocation-offers.read': 'getSandboxSelectionOptions';
  [CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE]: PersonalEnvironmentBuildRead;
  'cloud-agent-next:message-result.read': 'getMessageResult';
  'cloud-agent-next:session-history.hydrate': 'getSessionMessagesPage';
  'cloud-agent-next:org-session-history.hydrate': 'getSessionMessagesPage';
  'cloud-agent-next:preview-options.read': 'getPreviewOptions';
};

export type ScopedPreviewOptionsReader = (
  target: PreviewTarget,
  signal?: AbortSignal
) => Promise<z.output<typeof workerPreviewOptionsSchema>>;

type OrgReadScope =
  | 'cloud-agent-next:org-message-result.read'
  | 'cloud-agent-next:org-session-history.hydrate'
  | 'cloud-agent-next:allocation-offers.read';
type ReadTarget = {
  [S in keyof BrowserReadProcedures]: S extends OrgReadScope
    ? { scope: S; org: string }
    : { scope: S; org?: never };
}[keyof BrowserReadProcedures];

async function createScopedBrowserQuery<Target extends ReadTarget>(
  ctx: BrowserReadContext,
  target: Target,
  unavailable: () => TRPCError,
  outerSignal?: AbortSignal
) {
  const client = await createScopedCloudAgentClient(ctx, target, unavailable, outerSignal);
  const { scope } = target;
  return async (
    procedure: BrowserReadProcedures[Target['scope']],
    input: object,
    options?: { signal?: AbortSignal }
  ): Promise<unknown> => {
    try {
      return await client.query(procedure, input, options);
    } catch (error) {
      if (error instanceof TRPCClientError) {
        const { code } = readCloudAgentErrorFields(error);
        if (code === 'UNAUTHORIZED') throw staleBrowserSession();
        if (code === 'FORBIDDEN') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message:
              scope === CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE
                ? 'Cloud Agent environment access denied'
                : 'Cloud Agent session access denied',
          });
        }
      }
      throw sessionReadUnavailableError(error) ?? error;
    }
  };
}

export async function createScopedSessionQueries(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string,
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE },
    unavailable,
    signal
  );
  return {
    getSession: () => query('getSession', { cloudAgentSessionId }),
    getPreparationAttempts: () => query('getPreparationAttempts', { cloudAgentSessionId }),
  };
}

export async function queryScopedPendingInteractions(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string,
  unavailable: () => TRPCError
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: 'cloud-agent-next:pending-interactions.read' },
    unavailable
  );
  return query('getPendingInteractions', { cloudAgentSessionId });
}

export function createScopedOrganizationQuery<Target extends Extract<ReadTarget, { org: string }>>(
  ctx: BrowserReadContext,
  target: Target,
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  return createScopedBrowserQuery(ctx, target, unavailable, signal);
}

export async function queryScopedEnvironmentBuild(
  ctx: BrowserReadContext,
  procedure: BrowserReadProcedures[typeof CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE],
  input: object,
  unavailable: () => TRPCError
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE },
    unavailable
  );
  return query(procedure, input);
}

/** One stored send result for the owner's personal session, read under its own scope. */
export async function queryScopedMessageResult(
  ctx: BrowserReadContext,
  input: { cloudAgentSessionId: string; messageId: string },
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: 'cloud-agent-next:message-result.read' },
    unavailable,
    signal
  );
  // As on the legacy client: only the Worker's "Message not found" means the send never landed.
  let result: unknown;
  try {
    result = await query('getMessageResult', input);
  } catch (error) {
    if (
      error instanceof TRPCClientError &&
      readCloudAgentErrorFields(error).code === 'NOT_FOUND' &&
      error.message === 'Message not found'
    ) {
      return null;
    }
    throw error;
  }
  return baseGetMessageResultNextOutputSchema.nullable().parse(result);
}

/**
 * One history page of the owner's personal session. The Worker may import the session's stored
 * history on this read, so it runs under its own hydration scope, never a passive read grant.
 */
export async function queryScopedSessionMessagesPage(
  ctx: BrowserReadContext,
  input: object,
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: 'cloud-agent-next:session-history.hydrate' },
    unavailable,
    signal
  );
  return baseGetSessionMessagesPageNextOutputSchema.parse(
    await query('getSessionMessagesPage', input)
  );
}

/**
 * One history page of an organization's session. The Worker may import stored history on this
 * read, so it runs under its own organization-bound hydration scope: the grant names the
 * organization and so does the request.
 */
export async function queryScopedOrganizationSessionMessagesPage(
  ctx: BrowserReadContext,
  input: object,
  organizationId: string,
  unavailable: () => TRPCError,
  signal?: AbortSignal
) {
  const organization = organizationId.toLowerCase();
  const query = await createScopedOrganizationQuery(
    ctx,
    { scope: 'cloud-agent-next:org-session-history.hydrate', org: organization },
    unavailable,
    signal
  );
  return baseGetSessionMessagesPageNextOutputSchema.parse(
    await query('getSessionMessagesPage', { ...input, organizationId: organization })
  );
}

/** Read the Worker's preview host template under one live browser-session permission. The
 * target is the personal session or worktree only; the organization-bound read stays legacy. */
export async function queryScopedPreviewOptions(
  ctx: BrowserReadContext,
  target: PreviewTarget,
  unavailable: () => TRPCError,
  signal?: AbortSignal
): Promise<z.output<typeof workerPreviewOptionsSchema>> {
  const query = await createScopedBrowserQuery(
    ctx,
    { scope: 'cloud-agent-next:preview-options.read' },
    unavailable,
    signal
  );
  return workerPreviewOptionsSchema.parse(
    await query('getPreviewOptions', previewTargetSchema.parse(target))
  );
}
