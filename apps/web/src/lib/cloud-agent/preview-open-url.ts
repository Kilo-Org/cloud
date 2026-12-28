import 'server-only';
import { TRPCError } from '@trpc/server';
import {
  PreviewTicketTargetSchema,
  UTS_PREVIEW_OPEN_PATH,
  UTS_PREVIEW_TICKET_AUDIENCE,
  UTS_PREVIEW_TICKET_SCOPE,
  previewTicketResource,
} from '@kilocode/uts-contracts';
import { headers } from 'next/headers';
import type { PreviewTarget } from '@cloud-agent-shared/preview-target';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  isBrowserSessionBindingCurrent,
  isLiveRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');

/** The browser-facing Worker origin, with the WebSocket scheme mapped to HTTP. */
function browserWorkerUrl(): URL {
  const workerUrl = getEnvVariable('NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL').trim();
  if (!workerUrl) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Preview is not configured' });
  }
  const url = new URL(workerUrl);
  if (url.protocol === 'wss:') url.protocol = 'https:';
  else if (url.protocol === 'ws:') url.protocol = 'http:';
  return url;
}

/**
 * The browser URL of the Worker hop that redirects to the preview host. The
 * Worker owns the preview suffix and the hostname label; the web app only names
 * the browser-facing Worker origin. The Worker validates `path`.
 */
export function buildPreviewOpenUrl(ticket: string, path?: string): string {
  const url = new URL(UTS_PREVIEW_OPEN_PATH, browserWorkerUrl());
  const params = new URLSearchParams({ ticket });
  if (path !== undefined) params.set('path', path);
  url.search = params.toString();
  return url.toString();
}

type PreviewEntry = PreviewTarget & { userId: string; organizationId?: string; port: number };

export async function issuePreviewOpen(entry: PreviewEntry, path?: string) {
  const unavailable = new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Preview entry is unavailable',
  });
  const target = PreviewTicketTargetSchema.safeParse({
    targetId: entry.worktreeId ?? entry.cloudAgentSessionId,
    port: entry.port,
  });
  if (!target.success)
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid preview target' });

  const setup = existingBrowserSessionSetup();
  if (setup === null) throw unavailable;
  const auth = await getUserFromSessionForCredentialIssuance();
  if (auth.sessionCheckUnavailable) throw unavailable;
  const refused = new TRPCError({
    code: 'UNAUTHORIZED',
    message: 'Sign in again to open this preview',
  });
  const session = auth.utsBrowserSession;
  if (
    auth.user?.id !== entry.userId ||
    auth.browserSessionFamily !== 'uts' ||
    auth.webSessionPepper === undefined ||
    !isLiveRequestSession(session)
  ) {
    throw refused;
  }

  const requestedAt = Math.floor(Date.now() / 1000);
  // The auth boundary resolved this session, but a sign-out reservation or a reissued binding that
  // landed since then must still block the ticket: the primary authority has to name this very
  // live session now, and the mint uses the handle that authority carries.
  const current = await readBrowserAuthority((await headers()).get('cookie'), SECURE_BROWSER);
  if (current.kind === 'unavailable') throw unavailable;
  // The session may have expired while the authority read was in flight.
  if (!isLiveRequestSession(session)) throw refused;
  if (
    current.kind !== 'current' ||
    current.authority.family !== 'uts' ||
    current.authority.user_id !== entry.userId ||
    browserReservationIsLive(current.authority)
  ) {
    throw refused;
  }
  const currentSession = decodeBrowserSessionCookie(current.credential);
  if (
    !currentSession ||
    currentSession.handle !== session.handle ||
    !isBrowserSessionBindingCurrent(currentSession.binding, auth.webSessionPepper)
  ) {
    throw refused;
  }

  const issued = await setup.client.mintAccountTicket(currentSession.handle, {
    scope: UTS_PREVIEW_TICKET_SCOPE,
    purpose: 'preview',
    resource: UTS_PREVIEW_TICKET_AUDIENCE,
    resource_id: previewTicketResource(target.data),
    ...(entry.organizationId === undefined ? {} : { org: entry.organizationId }),
  });
  if (issued.kind === 'invalid_session') throw refused;
  if (issued.kind !== 'ok') throw unavailable;
  const url = new URL(buildPreviewOpenUrl(issued.value.ticket, path));
  url.searchParams.set('target', target.data.targetId);
  url.searchParams.set('port', String(target.data.port));
  return { url: url.toString(), expiresAt: requestedAt + issued.value.expires_in };
}

/**
 * The preview origin with the Worker's `{port}` placeholder still in the host.
 * The open hop keeps the scheme and port of the browser-facing Worker URL, so
 * this template does the same.
 */
export function buildPreviewUrlTemplate(hostTemplate: string): string {
  const worker = browserWorkerUrl();
  return `${worker.protocol}//${hostTemplate}${worker.port ? `:${worker.port}` : ''}`;
}
