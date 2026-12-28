import 'server-only';

import { resourceOriginOf, USER_DATA_EXPORT_UTS_ROUTES } from '@kilocode/uts-contracts';
import {
  DownloadResponseSchema,
  EXPORT_MESSAGE_OPERATION,
  EXPORT_MESSAGE_SCHEMA_VERSION,
  type DownloadRequest,
  type ExportQueueMessage,
} from '@kilocode/db/user-data-export-file';
import { USER_DATA_EXPORT_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  existingBrowserSessionSetup,
  mintFromRequestSession,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  USER_DATA_EXPORT_DISPATCH_SCOPE,
  USER_DATA_EXPORT_DOWNLOAD_SCOPE,
} from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { readDedicatedOrNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { readWebSessionPepper } from '@kilocode/web-shared/lib/web-session-revocation';
import {
  EXPORT_DISPATCH_TARGET_HEADER,
  mintExportDispatchTarget,
} from '@kilocode/worker-utils/export-dispatch-target';
import { generateBoundedInternalServiceToken } from '@/lib/auth/kilo-token-signing';
import {
  USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
  USER_DATA_EXPORT_AUDIENCE,
  withinExportAssertionBounds,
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
const DEPLOYED_EXPORT_WORKER_ORIGIN = resourceOriginOf('production', USER_DATA_EXPORT_AUDIENCE);
const REQUEST_TIMEOUT_MS = 10_000;
const EXPORT_REQUEST_SCOPES = {
  [USER_DATA_EXPORT_UTS_ROUTES.dispatch.path]: STS_USER_DATA_EXPORT_DISPATCH,
  [USER_DATA_EXPORT_UTS_ROUTES.download.path]: STS_USER_DATA_EXPORT_DOWNLOAD,
};

type DispatchWorkerResponse =
  | { kind: 'accepted' }
  | { kind: 'unavailable'; reason: 'not_configured' | 'not_implemented' };

type DownloadWorkerResponse =
  | { kind: 'available'; downloadUrl: string; expiresAt: string }
  | { kind: 'unavailable'; reason: 'not_configured' | 'not_implemented' };

type ExportBrowserSession = Pick<
  TRPCContext,
  | 'headersList'
  | 'scopedUtsBrowserSession'
  | 'webSessionId'
  | 'webSessionPepper'
  | 'utsBrowserSession'
>;

function exportWorkerUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const isLocal = url.protocol === 'http:' && LOCAL_EXPORT_WORKER_HOSTS.has(url.hostname);
    const isDeployed = url.origin === DEPLOYED_EXPORT_WORKER_ORIGIN;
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
): Promise<{ token: string; jti: string } | null> {
  if (
    session.scopedUtsBrowserSession !== true ||
    session.webSessionId === undefined ||
    session.webSessionPepper === undefined ||
    session.utsBrowserSession === undefined ||
    session.headersList?.has('authorization')
  ) {
    return null;
  }
  const setup = existingBrowserSessionSetup();
  if (
    setup === null ||
    worker.origin !== resourceOriginOf(setup.environment, USER_DATA_EXPORT_AUDIENCE) ||
    worker.username ||
    worker.password
  ) {
    return null;
  }
  // A pepper rotation after auth must stop the mint even if the UTS handle is still live.
  const currentPepper = await readWebSessionPepper(userId).catch(() => undefined);
  if (currentPepper !== session.webSessionPepper) return null;
  const mint = await mintFromRequestSession({
    session: session.utsBrowserSession,
    userId,
    webSessionId: session.webSessionId,
    target: { scope },
    setup,
  });
  if (mint.kind !== 'issued') return null;
  const { iat, exp, jti } = mint.claims;
  if (!withinExportAssertionBounds({ iat, exp })) return null;
  return { token: mint.token, jti };
}

/** Signs the requested export generation for one specific UTS bearer. */
async function mintDispatchTarget(
  kiloUserId: string,
  utsJti: string,
  target: { exportId: string; generation: number }
): Promise<string | null> {
  try {
    return await mintExportDispatchTarget({
      kiloUserId,
      utsJti,
      ...target,
      secret: await readDedicatedOrNextAuthSecret('USER_DATA_EXPORT_DISPATCH_SECRET'),
    });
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
  const configuredUrl = USER_DATA_EXPORT_WORKER_URL;
  const baseUrl = exportWorkerUrl(configuredUrl);
  if (!baseUrl || DEPLOYED_EXPORT_WORKER_ORIGIN === null) return null;
  const credential = await serviceSenderHeaders({
    sender: resolveServiceSenderAuth({
      auth: 'sts',
      url: configuredUrl,
      productionOrigin: DEPLOYED_EXPORT_WORKER_ORIGIN,
      runtime: process.env,
    }),
    label: 'User Data Export',
    variable: 'USER_DATA_EXPORT_WORKER_URL',
    request: EXPORT_REQUEST_SCOPES[path],
    authorizationHeader: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  }).catch(() => null);
  if (credential === null) return null;

  const url = new URL(path, baseUrl);
  const dispatch = path === USER_DATA_EXPORT_UTS_ROUTES.dispatch.path;
  // A scoped UTS browser session takes the UTS arm. The browser session alone selects it; once
  // selected, a refusal never falls back to the legacy service assertion.
  const useUts = browserSession !== undefined && browserSession.scopedUtsBrowserSession === true;
  const utsAssertion = useUts
    ? await mintBrowserExportAssertion(
        url,
        kiloUserId,
        browserSession,
        dispatch ? USER_DATA_EXPORT_DISPATCH_SCOPE : USER_DATA_EXPORT_DOWNLOAD_SCOPE
      ).catch(() => null)
    : null;
  if (useUts && utsAssertion === null) return null;
  const userAssertion =
    utsAssertion?.token ??
    (await generateBoundedInternalServiceToken(kiloUserId, {
      expiresIn: USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
      audience: USER_DATA_EXPORT_AUDIENCE,
    }));
  if (userAssertion === null) return null;
  // Only a selected UTS dispatch names its target in the signed call; the legacy arm keeps its
  // body-only shape, and a refused target never falls back to an unbound request.
  let dispatchTarget: string | null = null;
  if (utsAssertion !== null && dispatch && target !== undefined) {
    dispatchTarget = await mintDispatchTarget(kiloUserId, utsAssertion.jti, target);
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
  const message = {
    version: EXPORT_MESSAGE_SCHEMA_VERSION,
    operation: EXPORT_MESSAGE_OPERATION,
    exportId: input.exportId,
    generation: input.generation,
  } satisfies ExportQueueMessage;
  const response = await postExportWorker(
    USER_DATA_EXPORT_UTS_ROUTES.dispatch.path,
    input.kiloUserId,
    message,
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
  const request = {
    version: EXPORT_MESSAGE_SCHEMA_VERSION,
    exportId: input.exportId,
  } satisfies DownloadRequest;
  const response = await postExportWorker(
    USER_DATA_EXPORT_UTS_ROUTES.download.path,
    input.kiloUserId,
    request,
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
