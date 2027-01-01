import { z } from 'zod';

export const ISOLATED_REPOSITORY_INFERENCE_VERSION = 1;

export const ISOLATED_REPOSITORY_INFERENCE_MODEL = 'anthropic/claude-sonnet-4.6';
export const ISOLATED_REPOSITORY_INFERENCE_PREFIX = '/api/isolated-repository-inference';
export const ISOLATED_REPOSITORY_GATEWAY_PREFIX = '/api/v1/isolated';
export const ISOLATED_REPOSITORY_INFERENCE_OPERATIONS = [
  'chat/completions',
  'messages',
  'responses',
] as const;

export type IsolatedRepositoryInferenceOperation =
  (typeof ISOLATED_REPOSITORY_INFERENCE_OPERATIONS)[number];

export function isolatedRepositoryInferenceOperation(
  path: string
): IsolatedRepositoryInferenceOperation | null {
  const prefix = `${ISOLATED_REPOSITORY_GATEWAY_PREFIX}/`;
  if (!path.startsWith(prefix)) return null;
  const operation = path.slice(prefix.length);
  return ISOLATED_REPOSITORY_INFERENCE_OPERATIONS.find(allowed => allowed === operation) ?? null;
}

export const IsolatedRepositoryInferenceReadySchema = z.strictObject({
  isolatedRepositoryInferenceVersion: z.literal(ISOLATED_REPOSITORY_INFERENCE_VERSION),
});

export type IsolatedRepositoryInferenceReady = z.infer<
  typeof IsolatedRepositoryInferenceReadySchema
>;

export function isIsolatedRepositoryInferenceReady(bytes: Uint8Array): boolean {
  try {
    const raw = new TextDecoder().decode(bytes);
    return IsolatedRepositoryInferenceReadySchema.safeParse(JSON.parse(raw)).success;
  } catch {
    return false;
  }
}
