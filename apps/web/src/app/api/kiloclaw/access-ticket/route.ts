import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  KILOCLAW_INSTANCE_URL_TEMPLATE,
  KILOCLAW_LEGACY_WORKER_URL,
} from '@kilocode/web-shared/lib/config.server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  browserSessionSetup,
  isAppOriginSubmission,
  readBrowserSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  getActiveInstance,
  getActiveOrgInstance,
  workerInstanceId,
} from '@/lib/kiloclaw/instance-registry';
import { workerUrlForInstance } from '@/lib/kiloclaw/instance-url';
import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';

const RequestSchema = z.strictObject({ organizationId: z.uuid().optional() });
const noStore = { 'Cache-Control': 'no-store' };

function failure(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: noStore });
}

export async function POST(request: Request) {
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (!setup) return failure('KiloClaw sign-in unavailable', 503);
  if (!isAppOriginSubmission(setup, request)) return failure('Invalid origin', 403);

  const auth = await getUserFromAuth({ adminOnly: false, requestHeaders: request.headers });
  if (auth.authFailedResponse) return auth.authFailedResponse;
  if (auth.browserSessionFamily !== 'uts') return failure('Browser sign-in required', 401);

  const form = await request.formData().catch(() => null);
  if (!form || form.getAll('organizationId').length > 1) return failure('Invalid request', 400);
  const body = RequestSchema.safeParse(Object.fromEntries(form));
  if (!body.success) return failure('Invalid request', 400);
  const { organizationId } = body.data;

  try {
    if (organizationId) await ensureMemberOrganizationAccess(auth.user, organizationId);
    const instance = organizationId
      ? await getActiveOrgInstance(auth.user.id, organizationId)
      : await getActiveInstance(auth.user.id);
    if (!instance) return failure('No active KiloClaw instance found', 404);

    const session = await readBrowserSession(setup, request.headers.get('cookie'));
    if (session.status === 'unavailable') return failure('KiloClaw sign-in unavailable', 503);
    if (session.status !== 'active') return failure('Browser sign-in required', 401);

    const status = await new KiloClawInternalClient().getStatus(
      auth.user.id,
      workerInstanceId(instance)
    );
    const workerUrl = workerUrlForInstance({
      sandboxId: status.sandboxId,
      controllerCapabilitiesVersion: status.controllerCapabilitiesVersion,
      template: KILOCLAW_INSTANCE_URL_TEMPLATE,
      fallback: KILOCLAW_LEGACY_WORKER_URL || null,
    });
    if (!workerUrl || status.status !== 'running') return failure('KiloClaw gateway unavailable', 503);
    const action = new URL('/kilo-access-gateway', workerUrl);
    if (
      action.username ||
      action.password ||
      (action.protocol !== 'https:' &&
        !(setup.environment === 'development' && action.protocol === 'http:'))
    ) {
      return failure('KiloClaw gateway unavailable', 503);
    }

    const result = await setup.client.issueKiloClawAccessTicket(session.handle, {
      instanceId: instance.id,
      host: action.host,
      organizationId,
    });
    if (result.kind === 'invalid_session') return failure('Browser sign-in required', 401);
    if (result.kind === 'retryable') return failure('KiloClaw sign-in unavailable', 503);
    if (result.kind !== 'ok') return failure('KiloClaw sign-in failed', 502);

    const nonce = randomBytes(16).toString('base64');
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Open KiloClaw</title>
      <form id="open" method="post" action="${action.href}">
        <input type="hidden" name="ticket" value="${result.value.ticket}">
        <input type="hidden" name="instanceId" value="${instance.id}">
        <button type="submit">Open KiloClaw</button>
      </form><script nonce="${nonce}">document.getElementById('open').requestSubmit()</script></html>`,
      {
        headers: {
          ...noStore,
          'Content-Type': 'text/html; charset=utf-8',
          'Referrer-Policy': 'origin',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${action.origin}; frame-ancestors 'none'; base-uri 'none'`,
        },
      }
    );
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
        return failure('Organization access denied', 403);
      }
      if (error.code === 'NOT_FOUND') return failure('Organization not found', 404);
    }
    return failure('KiloClaw sign-in unavailable', 503);
  }
}
