import { normalizePublicInferenceProvider } from '@/lib/public-inference-provider';

/**
 * The provider label of a request log row. `privateProviderNames` names the organization's private
 * providers by provider id; a private provider that is not in it, such as a deleted one, keeps the
 * generic label.
 */
export function formatRequestLogProvider(
  inferenceProvider: string | null,
  privateProviderNames?: ReadonlyMap<string, string>
): string | null {
  const rawInferenceProvider = inferenceProvider?.trim();
  if (!rawInferenceProvider) return null;
  return (
    privateProviderNames?.get(rawInferenceProvider) ??
    normalizePublicInferenceProvider(rawInferenceProvider).name
  );
}
