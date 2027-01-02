import { z } from 'zod';

export const ISOLATED_REPOSITORY_INFERENCE_VERSION = 1;

export const IsolatedRepositoryInferenceReadySchema = z.strictObject({
  isolatedRepositoryInferenceVersion: z.literal(ISOLATED_REPOSITORY_INFERENCE_VERSION),
});

export type IsolatedRepositoryInferenceReady = z.infer<
  typeof IsolatedRepositoryInferenceReadySchema
>;

export function isIsolatedRepositoryInferenceReady(bytes: Uint8Array): boolean {
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    return IsolatedRepositoryInferenceReadySchema.safeParse(JSON.parse(raw)).success;
  } catch {
    return false;
  }
}
