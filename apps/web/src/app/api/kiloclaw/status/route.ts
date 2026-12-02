import { NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KiloClawUserClient } from '@/lib/kiloclaw/kiloclaw-user-client';
import {
  KILOCLAW_READ_SENDER_AUTH,
  KiloClawApiError,
  KiloClawInternalClient,
} from '@/lib/kiloclaw/kiloclaw-internal-client';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import {
  getActiveInstance,
  getActiveOrgInstance,
  workerInstanceId,
} from '@/lib/kiloclaw/instance-registry';

export async function GET() {
  const { user, authFailedResponse, organizationId } = await getUserFromAuth({
    adminOnly: false,
  });
  if (authFailedResponse) return authFailedResponse;

  try {
    if (organizationId) await ensureMemberOrganizationAccess(user, organizationId);
    const instance = organizationId
      ? await getActiveOrgInstance(user.id, organizationId)
      : await getActiveInstance(user.id);

    // No org instance → 404 so the frontend renders setup entry points.
    // Without this guard workerInstanceId(null) → undefined → the worker
    // queries the personal DO, leaking personal status into the org context.
    if (organizationId && !instance) {
      return NextResponse.json(
        { error: 'No active instance for this organization' },
        { status: 404 }
      );
    }

    const senderMode = process.env[KILOCLAW_READ_SENDER_AUTH];
    if (senderMode !== undefined && senderMode !== '' && senderMode !== 'legacy') {
      const client = new KiloClawInternalClient();
      return NextResponse.json(await client.getStatus(user.id, workerInstanceId(instance)));
    }

    const token = await generateApiToken(user, undefined, {
      expiresIn: TOKEN_EXPIRY.fiveMinutes,
    });
    const client = new KiloClawUserClient(token);
    const status = await client.getStatus({
      userId: user.id,
      instanceId: workerInstanceId(instance),
    });
    return NextResponse.json(status);
  } catch (err) {
    if (err instanceof TRPCError) {
      if (err.code === 'UNAUTHORIZED' || err.code === 'FORBIDDEN') {
        return NextResponse.json({ error: 'Organization access denied' }, { status: 403 });
      }
      if (err.code === 'NOT_FOUND') {
        return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
      }
    }
    const status = err instanceof KiloClawApiError ? err.statusCode : 502;
    console.error('[api/kiloclaw/status] error:', err);
    return NextResponse.json({ error: 'KiloClaw request failed' }, { status });
  }
}
