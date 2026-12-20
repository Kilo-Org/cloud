import 'server-only';

import { types } from 'node:util';
import { captureException } from '@sentry/nextjs';
import {
  ENKRYPT_USAGE_WRITE_PATH,
  EnkryptUsageWriteResponseSchema,
  type EnkryptUsageWriteInput,
} from '@kilocode/usage-contracts';
import { postRegionHandoff, prepareRegionHandoff } from '../region-handoff';

/**
 * The whole handoff, the credential included. Must stay below the endpoint's `maxDuration`;
 * matches `recordUsageInPrimaryRegion`.
 */
const HANDOFF_TIMEOUT_MS = 90_000;

/**
 * Posts to `APP_URL`, the Frankfurt-only `kilocode-app`, like `recordUsageInPrimaryRegion`.
 * Returns false when the write may not have happened there, so the caller writes it locally.
 */
export async function recordEnkryptUsageInPrimaryRegion(
  usageWrite: EnkryptUsageWriteInput
): Promise<boolean> {
  const reason = await handOff(usageWrite);
  if (reason === null) return true;
  console.error(
    '[enkrypt-guardrail] failed to record usage in the primary region; writing locally',
    {
      usage_id: usageWrite.id,
      reason,
    }
  );
  captureException(new Error('Enkrypt usage handoff to primary region failed'), {
    tags: { source: 'recordEnkryptUsageInPrimaryRegion', reason },
    extra: { usageId: usageWrite.id },
  });
  return false;
}

async function handOff(usageWrite: EnkryptUsageWriteInput): Promise<string | null> {
  // mint waits at most `REGION_HANDOFF_TOKEN_WAIT_MS`, taken out of `HANDOFF_TIMEOUT_MS`.
  const prepared = await prepareRegionHandoff(ENKRYPT_USAGE_WRITE_PATH);
  if (prepared.kind === 'unavailable') return prepared.reason;
  const { endpoint, credential, startedAt } = prepared;

  let response: Response;
  try {
    response = await postRegionHandoff({
      endpoint,
      credential,
      body: JSON.stringify(usageWrite),
      timeoutMs: Math.max(1, HANDOFF_TIMEOUT_MS - (Date.now() - startedAt)),
    });
  } catch (error) {
    return error instanceof Error || error instanceof DOMException ? error.name : 'fetch_failed';
  }
  if (!response.ok) {
    await response.body?.cancel().catch((error: unknown) => {
      console.warn('[enkrypt-guardrail] failed to cancel the primary region error response body', {
        usage_id: usageWrite.id,
        error_name: errorName(error),
      });
    });
    return `http_${response.status}`;
  }

  const body: unknown = await response.json().catch((error: unknown) => {
    console.warn('[enkrypt-guardrail] failed to parse the primary region response body', {
      usage_id: usageWrite.id,
      error_name: errorName(error),
    });
    return null;
  });
  const parsed = EnkryptUsageWriteResponseSchema.safeParse(body);
  if (!parsed.success) return 'malformed_response';
  const { usageId } = parsed.data;
  return usageId === undefined || usageId === usageWrite.id ? null : 'usage_id_mismatch';
}

function errorName(error: unknown): string {
  return types.isNativeError(error) ? error.name : 'unknown';
}
