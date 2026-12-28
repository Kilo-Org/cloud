import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { User } from '@kilocode/db/schema';
import { getUserFromInstanceSetupBearer } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { KILOCLAW_GOOGLE_SETUP_AUDIENCE } from '@/lib/auth/kilo-token-signing';
import { sealGoogleTarball } from '@/lib/kiloclaw/encryption';
import { getActiveInstance, getInstanceById } from '@/lib/kiloclaw/instance-registry';
import { KiloClawApiError, KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';

const MAX_BODY_BYTES = 128 * 1024;
const MAX_TARBALL_BASE64_CHARS = 48_000;
const instanceIdSchema = z.uuid().toLowerCase().optional();
const credentialsSchema = z.strictObject({
  gogConfigTarballBase64: z
    .string()
    .min(1)
    .max(MAX_TARBALL_BASE64_CHARS)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .refine(value => value.length % 4 === 0),
  email: z.email().max(320),
  gmailPushOidcEmail: z.email().max(320).optional(),
  instanceId: instanceIdSchema,
});

type SetupTarget = { user: User; instanceId: string; organizationId: string | null };

function json(body: { success: true } | { error: string }, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

async function requireInstance(auth: SetupTarget, instanceId: string | undefined) {
  if (instanceId === undefined ? auth.organizationId !== null : instanceId !== auth.instanceId) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  const instance = instanceId
    ? await getInstanceById(instanceId)
    : await getActiveInstance(auth.user.id);
  if (!instance) throw new TRPCError({ code: 'NOT_FOUND' });
  if (
    instance.userId !== auth.user.id ||
    instance.id !== auth.instanceId ||
    instance.organizationId !== auth.organizationId
  ) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  if (instance.organizationId) {
    await ensureMemberOrganizationAccess(auth.user, instance.organizationId);
  }
  return instance;
}

const RETRY_SETUP_MESSAGE = 'Instance is not provisioned or the target changed. Retry setup.';

async function withAccountBearer(
  request: Request,
  handle: (auth: SetupTarget) => Promise<Response>
): Promise<Response> {
  try {
    const auth = await getUserFromInstanceSetupBearer(
      request.headers,
      KILOCLAW_GOOGLE_SETUP_AUDIENCE
    );
    if (!auth) return json({ error: 'Unauthorized' }, 401);
    if (auth.authFailedResponse) {
      return json({ error: 'Authentication failed' }, auth.authFailedResponse.status);
    }
    return await handle(auth);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return json({ error: 'Request payload too large' }, 413);
    }
    if (error instanceof TRPCError) {
      if (error.code === 'NOT_FOUND') return json({ error: 'No active KiloClaw instance' }, 404);
      if (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED') {
        return json({ error: 'Access denied' }, 403);
      }
      if (error.code === 'PRECONDITION_FAILED') return json({ error: RETRY_SETUP_MESSAGE }, 409);
    }
    if (error instanceof KiloClawApiError) {
      if (error.statusCode === 409) return json({ error: RETRY_SETUP_MESSAGE }, 409);
      if (error.statusCode === 404) return json({ error: 'No active KiloClaw instance' }, 404);
      if (error.statusCode === 400)
        return json({ error: 'Invalid Google credentials upload' }, 400);
    }
    console.error('[kiloclaw/google-credentials] unexpected failure', {
      name: error instanceof Error ? error.constructor.name : 'UnknownError',
      statusCode: error instanceof KiloClawApiError ? error.statusCode : undefined,
    });
    return json({ error: 'Google credentials are temporarily unavailable' }, 503);
  }
}

export async function GET(request: Request) {
  return withAccountBearer(request, async auth => {
    const instanceId = instanceIdSchema.safeParse(
      new URL(request.url).searchParams.get('instanceId') ?? undefined
    );
    if (!instanceId.success) return json({ error: 'Invalid instance ID' }, 400);
    await requireInstance(auth, instanceId.data);
    return json({ success: true });
  });
}

export async function POST(request: Request) {
  return withAccountBearer(request, async auth => {
    const payload = credentialsSchema.safeParse(await readBoundedJson(request, MAX_BODY_BYTES));
    if (!payload.success) return json({ error: 'Invalid Google credentials upload' }, 400);
    const { instanceId, gogConfigTarballBase64, email, gmailPushOidcEmail } = payload.data;
    const instance = await requireInstance(auth, instanceId);
    const client = new KiloClawInternalClient();
    const { envelope, sandboxId } = await sealGoogleTarball(
      gogConfigTarballBase64,
      { userId: instance.userId, instance },
      client
    );
    const { googleConnected } = await client.updateGoogleCredentials(
      instance.userId,
      {
        expectedSandboxId: sandboxId,
        googleCredentials: {
          gogConfigTarball: envelope,
          email,
          ...(gmailPushOidcEmail ? { gmailPushOidcEmail } : {}),
        },
      },
      instance.id
    );
    return googleConnected === true
      ? json({ success: true })
      : json({ error: 'KiloClaw did not confirm the credentials were stored' }, 502);
  });
}
