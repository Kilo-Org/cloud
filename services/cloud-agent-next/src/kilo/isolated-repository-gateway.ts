import {
  isIsolatedRepositoryInferenceReady,
  resourceOriginOf,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';

export const ISOLATED_REPOSITORY_INFERENCE_PREFIX = '/api/isolated-repository-inference';
export const ISOLATED_REPOSITORY_MODEL = 'anthropic/claude-sonnet-4.6';
const isolatedGatewayPrefix = '/api/v1/isolated';

export function isolatedRepositoryInferenceOperation(path: string): string | null {
  const match = /^\/api\/v1\/(chat\/completions|messages|responses)$/.exec(path);
  return match?.[1] ?? null;
}

export function isolatedRepositoryGatewayUrl(environmentValue: unknown, path: string): URL | null {
  const environment = UtsEnvironmentSchema.safeParse(environmentValue);
  if (!environment.success || environment.data !== 'development') return null;
  const origin = resourceOriginOf(environment.data, 'kilo-gateway');
  return origin === null ? null : new URL(`${isolatedGatewayPrefix}/${path}`, origin);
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
