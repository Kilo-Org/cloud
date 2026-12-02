import 'server-only';

import { z } from 'zod';
import { SignJWT, decodeJwt } from 'jose';
import {
  KILO_WEB_CLIENT_ID,
  UtsAccessTokenClaimsSchema,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { NEXTAUTH_URL, USER_DATA_EXPORT_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  USER_DATA_EXPORT_DISPATCH_SCOPE,
  USER_DATA_EXPORT_DOWNLOAD_SCOPE,
} from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { readWebSessionPepper } from '@kilocode/web-shared/lib/web-session-revocation';
import {
  EXPORT_DISPATCH_TARGET_AUDIENCE,
  EXPORT_DISPATCH_TARGET_HEADER,
  EXPORT_DISPATCH_TARGET_TTL_SECONDS,
} from '@kilocode/worker-utils';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import {
  USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
  USER_DATA_EXPORT_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
} from '@kilocode/sts-contracts';
import {
  resolveServiceSenderAuth,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';

const LOCAL_EXPORT_WORKER_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEPLOYED_EXPORT_WORKER_HOSTS = new Set(['user-data-export.kilosessions.ai']);
const REQUEST_TIMEOUT_MS = 10_000;
const SENDER_AUTH = 'USER_DATA_EXPORT_SENDER_AUTH';
const EXPORT_REQUEST_SCOPES = {
  '/internal/exports/dispatch': STS_USER_DATA_EXPORT_DISPATCH,
  '/internal/exports/download': STS_USER_DATA_EXPORT_DOWNLOAD,
};

type DispatchWorkerResponse =
  | { kind: 'accepted' }
  | { kind: 'unavailable'; reason: 'not_configured' | 'not_implemented' };

type DownloadWorkerResponse =
  | { kind: 'available'; downloadUrl: string; expiresAt: string }
  | { kind: 'unavailable'; reason: 'not_configured' | 'not_implemented' };

type ExportBrowserSession = Pick<
  TRPCContext,
  'headersList' | 'scopedUtsBrowserSession' | 'webSessionId' | 'webSessionPepper'
>;

const DownloadResponseSchema = z.object({
  downloadUrl: z.string().url().startsWith('https://'),
  expiresAt: z.string().datetime(),
});

function exportWorkerUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const isLocal = url.protocol === 'http:' && LOCAL_EXPORT_WORKER_HOSTS.has(url.hostname);
    const isDeployed = url.protocol === 'https:' && DEPLOYED_EXPORT_WORKER_HOSTS.has(url.hostname);
    return isLocal || isDeployed ? url : null;
  } catch {
    return null;
  }
}

async function mintBrowserExportAssertion(
  worker: URL,
  userId: string,
  session: ExportBrowserSession,
  scope: typeof USER_DATA_EXPORT_DOWNLOAD_SCOPE | typeof USER_DATA_EXPORT_DISPATCH_SCOPE
): Promise<string | null> {
  if (
    session.scopedUtsBrowserSession !== true ||
    session.webSessionId === undefined ||
    session.webSessionPepper === undefined ||
    !session.headersList ||
    session.headersList.has('authorization')
  ) {
    return null;
  }
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (
    setup === null ||
    worker.origin !== resourceOriginOf(setup.environment, USER_DATA_EXPORT_AUDIENCE) ||
    worker.username ||
    worker.password
  ) {
    return null;
  }
  const selected = await readBrowserAuthority(
    session.headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    selected.authority.user_id !== userId
  ) {
    return null;
  }
  const credential = decodeBrowserSessionCookie(selected.credential);
  // The pepper as the primary holds it now, not as the tRPC context read it: a rotation between
  // the request's own authentication and this mint must stop the mint rather than sign for a
  // session the account has already retired.
  const currentPepper = await readWebSessionPepper(userId).catch(() => undefined);
  if (
    currentPepper === undefined ||
    !credential ||
    !isBrowserSessionBindingCurrent(credential.binding, currentPepper)
  ) {
    return null;
  }
  const mint = await setup.client.mintAccountToken(credential.handle, {
    scope,
  });
  if (mint.kind !== 'ok') return null;
  try {
    // The pinned UTS transport authenticates the answer; check its binding before sending it.
    const claims = UtsAccessTokenClaimsSchema.safeParse(decodeJwt(mint.value)).data;
    const now = Math.floor(Date.now() / 1000);
    if (
      claims?.iss !== setup.issuer ||
      claims.env !== setup.environment ||
      claims.client_id !== KILO_WEB_CLIENT_ID ||
      claims.aud !== USER_DATA_EXPORT_AUDIENCE ||
      claims.scope !== scope ||
      claims.sub !== userId ||
      claims.sid !== session.webSessionId ||
      claims.org !== undefined ||
      claims.act !== undefined ||
      claims.req !== undefined ||
      claims.bot_user !== undefined ||
      claims.iat > now + 30 ||
      claims.exp <= now ||
      claims.exp - claims.iat > USER_DATA_EXPORT_ASSERTION_TTL_SECONDS
    ) {
      return null;
    }
    return mint.value;
  } catch {
    return null;
  }
}

/**
 * The signed target of one dispatch: the exact export and generation this request may move. The
 * user proof names only its owner, so without this binding a proof minted for one dispatch would
 * authorize any other export of the same account inside its five minutes.
 */
async function mintDispatchTarget(
  kiloUserId: string,
  target: { exportId: string; generation: number }
): Promise<string | null> {
  try {
    const issuedAt = Math.floor(Date.now() / 1000);
    return await new SignJWT({
      kiloUserId,
      exportId: target.exportId,
      generation: target.generation,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setAudience(EXPORT_DISPATCH_TARGET_AUDIENCE)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + EXPORT_DISPATCH_TARGET_TTL_SECONDS)
      .sign(new TextEncoder().encode(await readNextAuthSecret()));
  } catch {
    return null;
  }
}

async function postExportWorker(
  path: keyof typeof EXPORT_REQUEST_SCOPES,
  kiloUserId: string,
  body: object,
  fetchImpl: typeof fetch = fetch,
  browserSession?: ExportBrowserSession,
  target?: { exportId: string; generation: number }
): Promise<Response | null> {
  const baseUrl = exportWorkerUrl(USER_DATA_EXPORT_WORKER_URL);
  if (!baseUrl) return null;
  const credential = await serviceSenderHeaders({
    sender: resolveServiceSenderAuth({
      auth: process.env[SENDER_AUTH],
      url: baseUrl.href,
      runtime: process.env,
    }),
    label: 'User Data Export',
    variable: SENDER_AUTH,
    request: EXPORT_REQUEST_SCOPES[path],
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
    legacyHeaders: async () => {
      const secret = await readInternalApiSecret();
      if (!secret) throw new Error('User Data Export key is not configured');
      return { 'x-internal-api-key': secret };
    },
  }).catch(() => null);
  if (credential === null) return null;

  const url = new URL(path, baseUrl);
  const dispatch = path === '/internal/exports/dispatch';
  // Each route has its own issuer switch. The browser session alone selects nothing: with the
  // switch off the request keeps the legacy service assertion, as it did before the issuer
  // existed. Once the UTS arm is selected, a refusal never falls back to that assertion.
  const utsIssuer = dispatch
    ? process.env.USER_DATA_EXPORT_DISPATCH_TOKEN_ISSUER
    : process.env.USER_DATA_EXPORT_DOWNLOAD_TOKEN_ISSUER;
  const useUts =
    browserSession !== undefined &&
    browserSession.scopedUtsBrowserSession === true &&
    utsIssuer === 'uts';
  const userAssertion = useUts
    ? await mintBrowserExportAssertion(
        url,
        kiloUserId,
        browserSession,
        dispatch ? USER_DATA_EXPORT_DISPATCH_SCOPE : USER_DATA_EXPORT_DOWNLOAD_SCOPE
      ).catch(() => null)
    : await generateBoundedInternalServiceToken(kiloUserId, {
        expiresIn: USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
        audience: USER_DATA_EXPORT_AUDIENCE,
      });
  if (userAssertion === null) return null;
  // Only a selected UTS dispatch names its target in the signed call; the legacy arm keeps its
  // body-only shape, and a refused target never falls back to an unbound request.
  let dispatchTarget: string | null = null;
  if (useUts && dispatch && target !== undefined) {
    dispatchTarget = await mintDispatchTarget(kiloUserId, target);
    if (dispatchTarget === null) return null;
  }
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${userAssertion}`,
        ...(dispatchTarget === null ? {} : { [EXPORT_DISPATCH_TARGET_HEADER]: dispatchTarget }),
        ...credential,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response;
  } catch {
    return null;
  }
}

export async function dispatchUserDataExport(input: {
  exportId: string;
  generation: number;
  kiloUserId: string;
  browserSession?: ExportBrowserSession;
}): Promise<DispatchWorkerResponse> {
  const response = await postExportWorker(
    '/internal/exports/dispatch',
    input.kiloUserId,
    { version: 1, operation: 'generate', exportId: input.exportId, generation: input.generation },
    undefined,
    input.browserSession,
    { exportId: input.exportId, generation: input.generation }
  );
  return response?.ok
    ? { kind: 'accepted' }
    : {
        kind: 'unavailable',
        reason: response?.status === 501 ? 'not_implemented' : 'not_configured',
      };
}

export async function requestUserDataExportDownload(input: {
  exportId: string;
  kiloUserId: string;
  browserSession?: ExportBrowserSession;
}): Promise<DownloadWorkerResponse> {
  const response = await postExportWorker(
    '/internal/exports/download',
    input.kiloUserId,
    { version: 1, exportId: input.exportId },
    undefined,
    input.browserSession
  );
  if (!response) return { kind: 'unavailable', reason: 'not_configured' };
  if (response.status === 501) return { kind: 'unavailable', reason: 'not_implemented' };
  if (!response.ok) return { kind: 'unavailable', reason: 'not_configured' };
  const parsed = DownloadResponseSchema.safeParse(await response.json().catch(() => null));
  return parsed.success
    ? { kind: 'available', ...parsed.data }
    : { kind: 'unavailable', reason: 'not_configured' };
}

export const __test__ = { exportWorkerUrl, postExportWorker };
