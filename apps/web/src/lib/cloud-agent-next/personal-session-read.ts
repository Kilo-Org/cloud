import 'server-only';
import { preparationAttemptPageSchema } from '@kilocode/cloud-agent-sdk/cloud-conversation-schemas';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import * as z from 'zod';
import { baseGetSessionNextOutputSchema } from '@/routers/cloud-agent-next-schemas';
import { createScopedSessionQueries } from './scoped-browser-read';

type BrowserReadContext = Parameters<typeof createScopedSessionQueries>[0];
const preparationAttemptsSchema = z.array(preparationAttemptPageSchema);
const sessionParentSchema = baseGetSessionNextOutputSchema.pick({
  sessionId: true,
  userId: true,
  parentCloudAgentSessionId: true,
});
const sessionWatermarkSchema = baseGetSessionNextOutputSchema.pick({
  sessionId: true,
  userId: true,
  latestEventId: true,
});
const stackedWorkspaceSessionSchema = baseGetSessionNextOutputSchema.pick({
  sessionId: true,
  userId: true,
  orgId: true,
  branchName: true,
  gitUrl: true,
  platform: true,
  githubRepo: true,
  githubIntegrationId: true,
  bitbucketWorkspaceUuid: true,
  bitbucketRepositoryUuid: true,
});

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

/** Personal stacked-workspace source lookups use the same live browser session as runtime reads,
 * but only when their own selector is on. */
export function usesPersonalUtsStackedWorkspaceRead(
  ctx: Pick<TRPCContext, 'scopedUtsBrowserSession'>
): boolean {
  return (
    process.env.CLOUD_AGENT_STACKED_WORKSPACE_READ_TOKEN_ISSUER === 'uts' &&
    ctx.scopedUtsBrowserSession === true
  );
}

function unavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent stream state is unavailable',
  });
}

function parseResult<T>(schema: z.ZodType<T>, result: unknown): T {
  const parsed = schema.safeParse(result);
  if (!parsed.success) throw unavailable();
  return parsed.data;
}

function parseSessionResult<T extends { sessionId: string; userId: string }>(
  schema: z.ZodType<T>,
  result: unknown,
  sessionId: string,
  userId: string
): T {
  const session = parseResult(schema, result);
  if (session.sessionId !== sessionId || session.userId !== userId) throw unavailable();
  return session;
}

export async function readPersonalUtsSession(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string,
  signal?: AbortSignal
) {
  const read = await createScopedSessionQueries(ctx, cloudAgentSessionId, unavailable, signal);
  return parseSessionResult(
    baseGetSessionNextOutputSchema,
    await read.getSession(),
    cloudAgentSessionId,
    ctx.user.id
  );
}

export async function readPersonalUtsSessionParent(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string
) {
  const read = await createScopedSessionQueries(ctx, cloudAgentSessionId, unavailable);
  return parseSessionResult(
    sessionParentSchema,
    await read.getSession(),
    cloudAgentSessionId,
    ctx.user.id
  ).parentCloudAgentSessionId;
}

/** The source fields a stacked workspace reads from its parent session, never the full session. */
export async function readPersonalUtsStackedWorkspaceSource(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string
) {
  const read = await createScopedSessionQueries(ctx, cloudAgentSessionId, unavailable);
  const session = parseSessionResult(
    stackedWorkspaceSessionSchema,
    await read.getSession(),
    cloudAgentSessionId,
    ctx.user.id
  );
  if (session.orgId !== undefined) throw unavailable();
  return session;
}

export async function readUtsFirstPageStreamState(
  ctx: BrowserReadContext,
  cloudAgentSessionId: string
) {
  const read = await createScopedSessionQueries(ctx, cloudAgentSessionId, unavailable);
  try {
    const [session, attempts] = await Promise.all([
      read
        .getSession()
        .then(result =>
          parseSessionResult(sessionWatermarkSchema, result, cloudAgentSessionId, ctx.user.id)
        ),
      read.getPreparationAttempts(),
    ]);
    const preparationAttempts = parseResult(preparationAttemptsSchema, attempts);
    return {
      watermarkEventId: session.latestEventId ?? null,
      preparationAttempts,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw unavailable();
  }
}
