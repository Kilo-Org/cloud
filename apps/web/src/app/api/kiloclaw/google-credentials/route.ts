import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAccountBearer } from '@kilocode/web-shared/lib/user/server';
import {
  assertSignedOrganizationScope,
  ensureMemberOrganizationAccess,
  type OrganizationRestAuth,
} from '@kilocode/web-shared/routers/organizations/utils';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { kiloClawSecretSealer } from '@/lib/kiloclaw/encryption';
import { getActiveInstance, getInstanceById } from '@/lib/kiloclaw/instance-registry';
import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const instanceIdSchema = z.uuid().optional();
const credentialsSchema = z.strictObject({
  gogConfigTarballBase64: z
    .string()
    .min(1)
    .max(1_500_000)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .refine(value => value.length % 4 === 0),
  email: z.email().max(320),
  gmailPushOidcEmail: z.email().max(320).optional(),
  instanceId: instanceIdSchema,
});

function json(body: { success: true } | { error: string }, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

async function requireInstance(auth: OrganizationRestAuth, instanceId: string | undefined) {
  if (instanceId === undefined) assertSignedOrganizationScope(auth, null);
  const instance = instanceId
    ? await getInstanceById(instanceId)
    : await getActiveInstance(auth.user.id);
  if (!instance) throw new TRPCError({ code: 'NOT_FOUND' });

  assertSignedOrganizationScope(auth, instance.organizationId);
  if (instance.organizationId) {
    await ensureMemberOrganizationAccess(
      auth.user,
      instance.organizationId,
      instance.userId === auth.user.id ? undefined : ORGANIZATION_MANAGE_ROLES
    );
  } else if (instance.userId !== auth.user.id) {
    throw new TRPCError({ code: 'FORBIDDEN' });
  }
  return instance;
}

async function withAccountBearer(
  request: Request,
  handle: (auth: OrganizationRestAuth) => Promise<Response>
): Promise<Response> {
  try {
    const auth = await getUserFromAccountBearer(request.headers);
    if (auth.authFailedResponse) {
      const { status } = auth.authFailedResponse;
      return json({ error: status === 401 ? 'Unauthorized' : 'Authentication failed' }, status);
    }
    return await handle(auth);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return json({ error: 'Request body too large' }, 400);
    }
    if (error instanceof TRPCError) {
      if (error.code === 'NOT_FOUND') return json({ error: 'No active KiloClaw instance' }, 404);
      if (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED') {
        return json({ error: 'Access denied' }, 403);
      }
      if (error.code === 'PRECONDITION_FAILED') {
        return json({ error: 'KiloClaw instance is not provisioned yet' }, 409);
      }
    }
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
    const gogConfigTarball = await kiloClawSecretSealer(
      { userId: instance.userId, instance },
      client
    ).googleTarball(gogConfigTarballBase64);
    const { googleConnected } = await client.updateGoogleCredentials(
      instance.userId,
      {
        googleCredentials: {
          gogConfigTarball,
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
