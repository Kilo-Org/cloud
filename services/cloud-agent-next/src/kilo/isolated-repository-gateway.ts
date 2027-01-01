import {
  ISOLATED_REPOSITORY_GATEWAY_PREFIX,
  isIsolatedRepositoryInferenceReady,
  isolatedRepositoryInferenceOperation as isolatedGatewayInferenceOperation,
  resourceOriginOf,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';

export {
  ISOLATED_REPOSITORY_INFERENCE_MODEL as ISOLATED_REPOSITORY_MODEL,
  ISOLATED_REPOSITORY_INFERENCE_PREFIX,
} from '@kilocode/uts-contracts';

const AGENT_INFERENCE_PREFIX = '/api/v1/';

export function isolatedRepositoryInferenceOperation(path: string): string | null {
  if (!path.startsWith(AGENT_INFERENCE_PREFIX)) return null;
  return isolatedGatewayInferenceOperation(
    `${ISOLATED_REPOSITORY_GATEWAY_PREFIX}/${path.slice(AGENT_INFERENCE_PREFIX.length)}`
  );
}

export function isolatedRepositoryGatewayUrl(environmentValue: unknown, path: string): URL | null {
  const environment = UtsEnvironmentSchema.safeParse(environmentValue);
  if (!environment.success || environment.data !== 'development') return null;
  const origin = resourceOriginOf(environment.data, 'kilo-gateway');
  return origin === null ? null : new URL(`${ISOLATED_REPOSITORY_GATEWAY_PREFIX}/${path}`, origin);
}

export async function supportsIsolatedRepositoryInference(environment: unknown): Promise<boolean> {
  const url = isolatedRepositoryGatewayUrl(environment, 'ready');
  if (!url) return false;
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(2_000),
    cache: 'no-store',
  });
  const contentType = response.headers.get('content-type');
  if (!response.ok || contentType?.split(';', 1)[0] !== 'application/json') {
    void response.body?.cancel().catch(() => {});
    return false;
  }
  const body = response.body && (await readBoundedBody(response.body, 100, { deadlineMs: 2_000 }));
  return body?.ok === true && isIsolatedRepositoryInferenceReady(body.bytes);
}
