import { UNKNOWN_INFERENCE_PROVIDER } from '@/lib/public-inference-provider';
import { formatRequestLogProvider } from '@/lib/request-logs/provider-label';

/** The provider name request logs show, or `Unknown` for usage without a provider. */
export function inferenceProviderDisplayLabel(
  value: string,
  privateProviderNames?: ReadonlyMap<string, string>
): string {
  if (value === UNKNOWN_INFERENCE_PROVIDER) return 'Unknown';
  return formatRequestLogProvider(value, privateProviderNames) ?? 'Unknown';
}
