import 'server-only';

import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { parseInternalServiceEndpoint } from '@kilocode/web-shared/lib/internal-service-url';
import { STS_WEB_USAGE_RECORD_REGION_HANDOFF } from '@kilocode/sts-contracts';
import {
  REGION_HANDOFF_TOKEN_WAIT_MS,
  webInternalSenderCredential,
  type WebInternalSenderCredential,
} from '@kilocode/web-shared/lib/web-internal-sts';

export type RegionHandoffPreparation =
  | {
      kind: 'ready';
      endpoint: URL;
      credential: { header: string; value: string };
      /** When credential minting began, so callers can subtract it from their timeout budget. */
      startedAt: number;
    }
  | { kind: 'unavailable'; reason: string };

/**
 * Mints the region-handoff credential and validates `APP_URL` for a handoff route.
 * Returns a route-agnostic reason on failure so each caller can preserve its existing contract.
 */
export async function prepareRegionHandoff(path: string): Promise<RegionHandoffPreparation> {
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
  if (!APP_URL) {
    return { kind: 'unavailable', reason: 'missing_app_url' };
  }
  const endpoint = parseInternalServiceEndpoint(APP_URL, path);
  if (!endpoint) {
    return { kind: 'unavailable', reason: 'unsupported_app_url' };
  }
  return {
    kind: 'ready',
    endpoint,
    credential: { header: credential.header, value: credential.value },
    startedAt,
  };
}

/**
 * Sends an authenticated regional handoff POST to an endpoint accepted by
 * `prepareRegionHandoff`. The caller owns retries, response parsing, and logging.
 */
export function postRegionHandoff(params: {
  endpoint: URL | string;
  credential: { header: string; value: string };
  body: string;
  timeoutMs: number;
  headers?: Record<string, string>;
}): Promise<Response> {
  return fetch(params.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [params.credential.header]: params.credential.value,
      ...params.headers,
    },
    body: params.body,
    signal: AbortSignal.timeout(params.timeoutMs),
    cache: 'no-store',
    // A token is for this origin only: a redirect fails rather than hop to another host.
    redirect: 'error',
  });
}
