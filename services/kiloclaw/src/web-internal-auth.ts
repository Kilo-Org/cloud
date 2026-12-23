import { brokerProofFromEnv, requireWorkerEnvironment } from '@kilocode/sts-contracts';
import {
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
  const workerEnv = requireWorkerEnvironment(env.WORKER_ENV);
  const credential = await webStsCredential(
    workerEnv === 'development' ? { STS: env.STS, STS_ISSUER: env.STS_ISSUER } : { STS: env.STS },
    target,
    url,
    {
      ...options,
      brokerProof: () => brokerProofFromEnv(env, 'kiloclaw', workerEnv),
    }
  );
  if (credential.kind === 'unavailable') return { kind: 'unavailable', reason: credential.reason };
  return { kind: 'ok', headers: { [credential.header]: credential.value } };
}

/**
 * Callers can skip work before minting when STS is not bound.
 */
export function hasWebInternalCredential(env: KiloClawEnv): boolean {
  requireWorkerEnvironment(env.WORKER_ENV);
  return env.STS !== undefined;
}
