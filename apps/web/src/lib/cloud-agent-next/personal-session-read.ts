import 'server-only';
import { preparationAttemptPageSchema } from '@kilocode/cloud-agent-sdk/cloud-conversation-schemas';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { signedOrganizationIdFromContext } from '@kilocode/web-shared/routers/organizations/utils';
import * as z from 'zod';
import { baseGetSessionNextOutputSchema } from '@/routers/cloud-agent-next-schemas';
import { createCloudAgentNextClient, type CloudAgentNextClient } from './cloud-agent-client';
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
  return organizationId === null && ctx.scopedUtsBrowserSession === true;
}

/** Personal stacked-workspace source lookups use the same live browser session as runtime reads. */
export function usesPersonalUtsStackedWorkspaceRead(
  ctx: Pick<TRPCContext, 'scopedUtsBrowserSession'>
): boolean {
  return ctx.scopedUtsBrowserSession === true;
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

type FirstPageStreamStateReader = {
  getSession: () => Promise<unknown>;
  getPreparationAttempts: () => Promise<unknown>;
};

/** Shared first-page validation for the native UTS bearer and scoped browser readers. */
export async function readFirstPageStreamStateRows(
  reader: FirstPageStreamStateReader,
  cloudAgentSessionId: string,
  userId: string
) {
  try {
    const [session, attempts] = await Promise.all([
      reader
        .getSession()
        .then(result =>
          parseSessionResult(sessionWatermarkSchema, result, cloudAgentSessionId, userId)
        ),
      reader.getPreparationAttempts(),
    ]);
    return {
      watermarkEventId: session.latestEventId ?? null,
      preparationAttempts: parseResult(preparationAttemptsSchema, attempts),
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw unavailable();
  }
}

/**
 * The verified UTS access token the request already carried. No copy is kept on
 * the context: the authenticated branch reads the same `Authorization` header
 * the request arrived with, and a missing or malformed bearer fails closed
 * instead of falling back to the legacy signer.
 */
export function createNativeUtsSessionClient(
  ctx: Pick<
    TRPCContext,
    'headersList' | 'userBearerFamily' | 'signedOrganizationId' | 'utsSignedOrganizationId'
  >,
  organizationId?: string
): Pick<
  CloudAgentNextClient,
  | 'getSession'
  | 'getPreparationAttempts'
  | 'getSessionMessagesPage'
  | 'getSessionToolPartDetail'
  | 'getSandboxSelectionOptions'
> {
  if (ctx.userBearerFamily !== 'uts') {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'A UTS bearer is required' });
  }
  if (
    organizationId !== undefined &&
    signedOrganizationIdFromContext(ctx)?.toLowerCase() !== organizationId.toLowerCase()
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  }
  const token = extractBearerToken(ctx.headersList?.get('authorization') ?? null);
  if (!token) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Missing bearer credential' });
  }
  return createCloudAgentNextClient(token, { forwardedUtsBearer: true });
}

/** A native UTS bearer reads only the caller's personal runtime state. */
export function usesNativeUtsRuntimeRead(
  ctx: Pick<TRPCContext, 'userBearerFamily'>,
  organizationId: string | null
): boolean {
  return organizationId === null && ctx.userBearerFamily === 'uts';
}

/**
 * Personal runtime state for a native UTS bearer: the verified bearer is
 * forwarded to the Worker, which rechecks the scope and session ownership.
 */
export async function readNativeUtsSession(
  ctx: Pick<TRPCContext, 'user' | 'headersList' | 'userBearerFamily'>,
  cloudAgentSessionId: string
) {
  const client = createNativeUtsSessionClient(ctx);
  return parseSessionResult(
    baseGetSessionNextOutputSchema,
    await client.getSession(cloudAgentSessionId),
    cloudAgentSessionId,
    ctx.user.id
  );
}

/** First-page watermark and preparation rows over the same forwarded bearer. */
export async function readNativeUtsFirstPageStreamState(
  ctx: Pick<TRPCContext, 'user' | 'headersList' | 'userBearerFamily'>,
  cloudAgentSessionId: string
) {
  const client = createNativeUtsSessionClient(ctx);
  return readFirstPageStreamStateRows(
    {
      getSession: () => client.getSession(cloudAgentSessionId),
      getPreparationAttempts: () => client.getPreparationAttempts(cloudAgentSessionId),
    },
    cloudAgentSessionId,
    ctx.user.id
  );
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
  return readFirstPageStreamStateRows(
    {
      getSession: () => read.getSession(),
      getPreparationAttempts: () => read.getPreparationAttempts(),
    },
    cloudAgentSessionId,
    ctx.user.id
  );
}
