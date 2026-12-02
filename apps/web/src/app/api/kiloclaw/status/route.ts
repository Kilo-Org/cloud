import { NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { CLAW_STATUS_READ_SCOPE } from '@kilocode/uts-contracts';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireClawBrowserGrant, usesClawBrowserGrant } from '@/lib/kiloclaw/browser-grant';
import { KiloClawUserClient } from '@/lib/kiloclaw/kiloclaw-user-client';
import {
  KILOCLAW_READ_SENDER_AUTH,
  KiloClawApiError,
  KiloClawInternalClient,
} from '@/lib/kiloclaw/kiloclaw-internal-client';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import {
  getActiveInstance,
  getActiveOrgInstance,
  workerInstanceId,
} from '@/lib/kiloclaw/instance-registry';

const OrganizationId = z.uuid().transform(id => id.toLowerCase());
const noStore = { 'Cache-Control': 'no-store' };

function reply(body: unknown, status = 200): Response {
  return NextResponse.json(body, { status, headers: noStore });
}

export async function GET(request: Request) {
  const auth = await getUserFromAuth({ adminOnly: false, requestHeaders: request.headers });
  const { user, authFailedResponse } = auth;
  if (authFailedResponse) {
    const headers = new Headers(authFailedResponse.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(authFailedResponse.body, {
      status: authFailedResponse.status,
      headers,
    });
  }

  const armedBrowser = usesClawBrowserGrant(auth);
  const senderMode = process.env[KILOCLAW_READ_SENDER_AUTH];
  let organizationId = auth.organizationId;
  if (armedBrowser) {
    const header = request.headers.get(ORGANIZATION_ID_HEADER);
    const requestedOrg = header ?? organizationId;
    if (requestedOrg !== undefined) {
      const org = OrganizationId.safeParse(requestedOrg);
      if (
        !org.success ||
        (organizationId !== undefined && organizationId.toLowerCase() !== org.data)
      ) {
        return reply({ error: 'KiloClaw access denied' }, 403);
      }
      organizationId = org.data;
    }
  }

  try {
    if (organizationId) await ensureMemberOrganizationAccess(user, organizationId);
    const instance = organizationId
      ? await getActiveOrgInstance(user.id, organizationId)
      : await getActiveInstance(user.id);

    if ((organizationId || armedBrowser) && !instance) {
      return reply({ error: 'No active KiloClaw instance' }, 404);
    }
    if (armedBrowser) {
      if (senderMode !== 'sts') return reply({ error: 'KiloClaw authorization unavailable' }, 503);
      if (!instance) return reply({ error: 'No active KiloClaw instance' }, 404);
      await requireClawBrowserGrant(
        { ...auth, headersList: request.headers },
        instance,
        organizationId ?? null,
        CLAW_STATUS_READ_SCOPE
      );
      return reply(await new KiloClawInternalClient().getStatus(user.id, instance.id));
    }
    if (senderMode !== undefined && senderMode !== '' && senderMode !== 'legacy') {
      return reply(
        await new KiloClawInternalClient().getStatus(user.id, workerInstanceId(instance))
      );
    }

    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.fiveMinutes });
    const client = new KiloClawUserClient(token);
    return reply(
      await client.getStatus({ userId: user.id, instanceId: workerInstanceId(instance) })
    );
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
        return reply({ error: 'KiloClaw access denied' }, 403);
      }
      if (error.code === 'NOT_FOUND') return reply({ error: 'Organization not found' }, 404);
      if (error.code === 'SERVICE_UNAVAILABLE') {
        return reply({ error: 'KiloClaw authorization unavailable' }, 503);
      }
    }
    const status = error instanceof KiloClawApiError ? error.statusCode : 502;
    return reply(
      { error: 'KiloClaw request failed' },
      armedBrowser && status === 401 ? 403 : status
    );
  }
}
