import {
  isLocalWebOrigin,
  webStsCredential,
  type WebInternalCredentialFailure,
} from '@kilocode/worker-utils/web-internal-credential';
import type { KiloClawEnv } from './types';

export type WaitUntilContext = { waitUntil(promise: Promise<unknown>): void };

export type WebInternalHeadersResult =
  | { kind: 'ok'; headers: Record<string, string> }
  | { kind: 'unavailable'; reason: WebInternalCredentialFailure };

export async function webInternalHeaders(
  env: KiloClawEnv,
  target: { audience: string; scope: string },
  url: string,
  options?: { ctx?: WaitUntilContext; signal?: AbortSignal }
): Promise<WebInternalHeadersResult> {
  if (env.WORKER_ENV === 'development' && isLocalWebOrigin(url)) {
    return env.INTERNAL_API_SECRET && !options?.signal?.aborted
      ? { kind: 'ok', headers: { 'X-Internal-Secret': env.INTERNAL_API_SECRET } }
      : { kind: 'unavailable', reason: 'secret_missing' };
  }
  const credential = await webStsCredential(env, target, url, options);
  if (credential.kind === 'unavailable') return { kind: 'unavailable', reason: credential.reason };
  return { kind: 'ok', headers: { [credential.header]: credential.value } };
}

/**
 * Callers can skip work before minting when neither STS nor a local secret is available.
 */
export function hasWebInternalCredential(env: KiloClawEnv): boolean {
  if (
    env.WORKER_ENV === 'development' &&
    env.BACKEND_API_URL !== undefined &&
    isLocalWebOrigin(env.BACKEND_API_URL)
  ) {
    return Boolean(env.INTERNAL_API_SECRET);
  }
  return env.STS !== undefined;
}
