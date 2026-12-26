import 'server-only';
import { createHash } from 'node:crypto';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { readCloudAgentErrorFields } from '@kilocode/app-shared/cloud-agent-error';
import {
  createScopedCloudAgentClient,
  staleBrowserSession,
  type ScopedBrowserContext,
} from './scoped-browser-client';
import {
  assertCurrentBrowserAuthority,
  resolveScopedBrowserSession,
} from './scoped-browser-session';

const HOSTED_WORKSPACE_SESSION_DELETE_SCOPE =
  'cloud-agent-next:hosted-workspace-sessions.delete-personal';
const SESSION_DELETE_SCOPE = 'cloud-agent-next:sessions.delete';

const hostedWorkspaceSessionDeleteOutputSchema = z.object({
  success: z.literal(true),
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  cleanup: z.enum(['complete', 'pending']),
});
const sessionDeleteOutputSchema = z.object({ success: z.literal(true) });

const deletionErrorCode = z.enum([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'CONFLICT',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
  'SERVICE_UNAVAILABLE',
]);

function mapDeletionError(error: unknown): never {
  if (error instanceof TRPCClientError) {
    const code = deletionErrorCode.safeParse(readCloudAgentErrorFields(error).code);
    if (code.success)
      throw new TRPCError({ code: code.data, message: error.message, cause: error });
  }
  throw new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent deletion is unavailable',
    cause: error,
  });
}
function unavailable(message: string) {
  return () => new TRPCError({ code: 'SERVICE_UNAVAILABLE', message });
}

/**
 * Mints a destructive grant only while the primary authority still names this browser session: a
 * sign-out or a reissued binding that landed after the auth boundary must block the deletion.
 */
async function createDeletionClient(
  ctx: ScopedBrowserContext,
  scope: typeof HOSTED_WORKSPACE_SESSION_DELETE_SCOPE | typeof SESSION_DELETE_SCOPE,
  message: string
) {
  const errors = { stale: staleBrowserSession, unavailable: unavailable(message) };
  await assertCurrentBrowserAuthority(resolveScopedBrowserSession(ctx, errors), errors);
  return createScopedCloudAgentClient(ctx, { scope }, errors.unavailable);
}

function parseOutput<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message });
  return parsed.data;
}

/**
 * A stable operation key for one exact hosted workspace session deletion. A retry of the same
 * target replays the recorded ledger identity instead of opening a second operation.
 */
export function hostedWorkspaceSessionDeleteOperationKey(sessionId: string): string {
  const digest = createHash('sha256')
    .update(`cloud-agent-next:hosted-workspace-session-delete:${sessionId}`)
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Delete one personal hosted workspace session, and only its owned subtree, over a scoped grant. */
export async function deleteScopedHostedWorkspaceSession(
  ctx: ScopedBrowserContext,
  input: { workspaceId: string; sessionId: string; kiloSessionId: string; operationKey: string }
) {
  const client = await createDeletionClient(
    ctx,
    HOSTED_WORKSPACE_SESSION_DELETE_SCOPE,
    'Cloud Agent workspace session deletion is unavailable'
  );
  const result = await client
    .mutation('deleteHostedWorkspaceSession', input)
    .catch(mapDeletionError);
  return parseOutput(
    hostedWorkspaceSessionDeleteOutputSchema,
    result,
    'Cloud Agent workspace session deletion is unavailable'
  );
}

/** Tear down one personal Cloud Agent runtime without deleting its Session Ingest tree. */
export async function deleteScopedSession(
  ctx: ScopedBrowserContext,
  input: { sessionId: string; kiloSessionId: string }
) {
  const client = await createDeletionClient(
    ctx,
    SESSION_DELETE_SCOPE,
    'Cloud Agent session deletion is unavailable'
  );
  const result = await client.mutation('deleteSession', input).catch(mapDeletionError);
  return parseOutput(
    sessionDeleteOutputSchema,
    result,
    'Cloud Agent session deletion is unavailable'
  );
}
