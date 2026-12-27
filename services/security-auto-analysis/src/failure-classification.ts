import type { AutoAnalysisFailureCode } from './types.js';

/**
 * Classifies failure messages shared by the launch and callback paths. Timeout matching takes
 * precedence over upstream 5xx matching.
 */
export function classifyAnalysisFailureMessage(
  message?: string
): Extract<AutoAnalysisFailureCode, 'NETWORK_TIMEOUT' | 'UPSTREAM_5XX'> | undefined {
  const normalized = message?.toLowerCase();
  if (!normalized) return undefined;
  if (normalized.includes('timeout') || normalized.includes('timed out')) {
    return 'NETWORK_TIMEOUT';
  }
  if (
    normalized.includes('502') ||
    normalized.includes('503') ||
    normalized.includes('504') ||
    normalized.includes('upstream') ||
    normalized.includes('5xx')
  ) {
    return 'UPSTREAM_5XX';
  }
  return undefined;
}
