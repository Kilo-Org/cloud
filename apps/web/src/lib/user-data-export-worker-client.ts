import 'server-only';

import { z } from 'zod';
import { USER_DATA_EXPORT_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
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
const DEPLOYED_EXPORT_WORKER_HOST = 'user-data-export.kilosessions.ai';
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

const DownloadResponseSchema = z.object({
  downloadUrl: z.string().url().startsWith('https://'),
  expiresAt: z.string().datetime(),
});

function exportWorkerUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const isLocal = url.protocol === 'http:' && LOCAL_EXPORT_WORKER_HOSTS.has(url.hostname);
    const isDeployed = url.protocol === 'https:' && url.hostname === DEPLOYED_EXPORT_WORKER_HOST;
    return isLocal || isDeployed ? url : null;
  } catch {
    return null;
  }
}

async function postExportWorker(
  path: keyof typeof EXPORT_REQUEST_SCOPES,
  kiloUserId: string,
  body: object,
  fetchImpl: typeof fetch = fetch
): Promise<Response | null> {
  const configuredUrl = USER_DATA_EXPORT_WORKER_URL;
  const baseUrl = exportWorkerUrl(configuredUrl);
  if (!baseUrl) return null;
  const credential = await serviceSenderHeaders({
    sender: resolveServiceSenderAuth({
      auth: process.env[SENDER_AUTH],
      url: configuredUrl,
      productionOrigin: `https://${DEPLOYED_EXPORT_WORKER_HOST}`,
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
  const userAssertion = await generateBoundedInternalServiceToken(kiloUserId, {
    expiresIn: USER_DATA_EXPORT_ASSERTION_TTL_SECONDS,
    audience: USER_DATA_EXPORT_AUDIENCE,
  });
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${userAssertion}`,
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
}): Promise<DispatchWorkerResponse> {
  const response = await postExportWorker('/internal/exports/dispatch', input.kiloUserId, {
    version: 1,
    operation: 'generate',
    exportId: input.exportId,
    generation: input.generation,
  });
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
}): Promise<DownloadWorkerResponse> {
  const response = await postExportWorker('/internal/exports/download', input.kiloUserId, {
    version: 1,
    exportId: input.exportId,
  });
  if (!response) return { kind: 'unavailable', reason: 'not_configured' };
  if (response.status === 501) return { kind: 'unavailable', reason: 'not_implemented' };
  if (!response.ok) return { kind: 'unavailable', reason: 'not_configured' };
  const parsed = DownloadResponseSchema.safeParse(await response.json().catch(() => null));
  return parsed.success
    ? { kind: 'available', ...parsed.data }
    : { kind: 'unavailable', reason: 'not_configured' };
}

export const __test__ = { exportWorkerUrl, postExportWorker };
