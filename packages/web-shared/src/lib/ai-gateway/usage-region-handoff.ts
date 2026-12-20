import 'server-only';

import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import { STS_WEB_USAGE_RECORD_REGION_HANDOFF } from '@kilocode/sts-contracts';
import {
  REGION_HANDOFF_TOKEN_WAIT_MS,
  webInternalSenderCredential,
  type WebInternalSenderCredential,
} from '@kilocode/web-shared/lib/web-internal-sts';

export type UsageRegionHandoffReady = {
  endpoint: URL;
  credential: Extract<WebInternalSenderCredential, { kind: 'ready' }>;
  /** Time spent minting the credential and validating the endpoint, for the caller's budget. */
  elapsedMs: number;
};

export type UsageRegionHandoff =
  | { kind: 'ready'; handoff: UsageRegionHandoffReady }
  | { kind: 'unavailable'; reason: string };

/**
 * Mints the cross-region handoff credential and resolves the fixed endpoint on `APP_URL`.
 * The credential is resolved before the URL is checked, so a missing secret or token keeps
 * its own failure reason rather than being masked by an endpoint problem.
 */
export async function prepareUsageRegionHandoff(path: string): Promise<UsageRegionHandoff> {
  const startedAt = Date.now();
  let credential: WebInternalSenderCredential;
  try {
    credential = await webInternalSenderCredential(STS_WEB_USAGE_RECORD_REGION_HANDOFF, {
      legacySecret: readInternalApiSecret,
      tokenWait: REGION_HANDOFF_TOKEN_WAIT_MS,
      url: APP_URL,
    });
  } catch {
    return { kind: 'unavailable', reason: 'internal_api_secret_unavailable' };
  }
  if (credential.kind === 'unavailable') {
    return {
      kind: 'unavailable',
      reason:
        credential.reason === 'secret_missing'
          ? 'missing_internal_api_secret'
          : `credential_${credential.reason}`,
    };
  }
  if (!APP_URL) return { kind: 'unavailable', reason: 'missing_app_url' };
  const endpoint = parseInternalServiceEndpoint(APP_URL, path);
  if (!endpoint) return { kind: 'unavailable', reason: 'unsupported_app_url' };

  return {
    kind: 'ready',
    handoff: { endpoint, credential, elapsedMs: Date.now() - startedAt },
  };
}

/** The authenticated POST shared by the region handoff writers. */
export function postUsageRegionHandoff(options: {
  handoff: UsageRegionHandoffReady;
  body: string;
  timeoutMs: number;
  headers?: Record<string, string>;
}): Promise<Response> {
  const { handoff } = options;
  return fetch(handoff.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...options.headers,
      [handoff.credential.header]: handoff.credential.value,
    },
    body: options.body,
    signal: AbortSignal.timeout(Math.max(1, options.timeoutMs)),
    cache: 'no-store',
    // A token is for this origin only: a redirect fails rather than hop to another host.
    redirect: 'error',
  });
}
