import 'server-only';

import { types } from 'node:util';
import { captureException } from '@sentry/nextjs';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { parseInternalServiceUrl } from '@kilocode/web-shared/lib/internal-service-url';
import { STS_WEB_USAGE_RECORD_REGION_HANDOFF } from '@kilocode/sts-contracts';
import {
  REGION_HANDOFF_TOKEN_WAIT_MS,
  webInternalSenderCredential,
  type WebInternalSenderCredential,
} from '@kilocode/web-shared/lib/web-internal-sts';
import {
  ENKRYPT_USAGE_WRITE_PATH,
  EnkryptUsageBatchWriteResponseSchema,
  EnkryptUsageWriteResponseSchema,
  type EnkryptUsageBatchWriteInput,
  type EnkryptUsageWriteInput,
} from '@kilocode/usage-contracts';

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
  const reason = await handOff(usageWrite, usageWrite.id, body => {
    const parsed = EnkryptUsageWriteResponseSchema.safeParse(body);
    if (!parsed.success) return 'malformed_response';
    const { usageId } = parsed.data;
    return usageId === undefined || usageId === usageWrite.id ? null : 'usage_id_mismatch';
  });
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

export type EnkryptUsageBatchPrimaryRegionOutcome = 'recorded' | 'http_400' | 'failed';

/**
 * Hands a bounded batch to the primary-region writer. A 400 means the writer predates batches
 * and wrote nothing, so the caller can fall back to single writes without duplicating any record.
 */
export async function recordEnkryptUsageBatchInPrimaryRegion(
  usageWrites: EnkryptUsageWriteInput[]
): Promise<EnkryptUsageBatchPrimaryRegionOutcome> {
  const payload: EnkryptUsageBatchWriteInput = { records: usageWrites };
  const reason = await handOff(payload, usageWrites[0].id, body => {
    const parsed = EnkryptUsageBatchWriteResponseSchema.safeParse(body);
    if (!parsed.success || parsed.data.results.length !== usageWrites.length) {
      return 'malformed_response';
    }
    for (let index = 0; index < usageWrites.length; index++) {
      const { usageId } = parsed.data.results[index];
      if (usageId !== undefined && usageId !== usageWrites[index].id) return 'usage_id_mismatch';
    }
    return null;
  });
  if (reason === null) return 'recorded';
  if (reason === 'http_400') {
    console.warn(
      '[enkrypt-guardrail] primary region does not support usage batches; falling back to single writes',
      { usage_id: usageWrites[0].id, record_count: usageWrites.length }
    );
    return 'http_400';
  }
  console.error(
    '[enkrypt-guardrail] failed to record usage batch in the primary region; writing locally',
    {
      usage_id: usageWrites[0].id,
      record_count: usageWrites.length,
      reason,
    }
  );
  captureException(new Error('Enkrypt usage batch handoff to primary region failed'), {
    tags: { source: 'recordEnkryptUsageBatchInPrimaryRegion', reason },
    extra: { usageId: usageWrites[0].id, recordCount: usageWrites.length },
  });
  return 'failed';
}

async function handOff(
  payload: EnkryptUsageWriteInput | EnkryptUsageBatchWriteInput,
  usageId: string,
  validateResponse: (body: unknown) => string | null
): Promise<string | null> {
  // mint waits at most `REGION_HANDOFF_TOKEN_WAIT_MS`, taken out of `HANDOFF_TIMEOUT_MS`.
  const startedAt = Date.now();
  let credential: WebInternalSenderCredential;
  try {
    credential = await webInternalSenderCredential(STS_WEB_USAGE_RECORD_REGION_HANDOFF, {
      legacySecret: readInternalApiSecret,
      tokenWait: REGION_HANDOFF_TOKEN_WAIT_MS,
      url: APP_URL,
    });
  } catch {
    return 'internal_api_secret_unavailable';
  }
  if (credential.kind === 'unavailable') {
    return credential.reason === 'secret_missing'
      ? 'missing_internal_api_secret'
      : `credential_${credential.reason}`;
  }
  if (!APP_URL) return 'missing_app_url';
  if (!parseInternalServiceUrl(APP_URL)) return 'unsupported_app_url';

  let response: Response;
  try {
    response = await fetch(new URL(ENKRYPT_USAGE_WRITE_PATH, APP_URL), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [credential.header]: credential.value,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(Math.max(1, HANDOFF_TIMEOUT_MS - (Date.now() - startedAt))),
      cache: 'no-store',
      // A token is for this origin only: a redirect fails rather than hop to another host.
      redirect: 'error',
    });
  } catch (error) {
    return error instanceof Error || error instanceof DOMException ? error.name : 'fetch_failed';
  }
  if (!response.ok) {
    await response.body?.cancel().catch((error: unknown) => {
      console.warn('[enkrypt-guardrail] failed to cancel the primary region error response body', {
        usage_id: usageId,
        error_name: errorName(error),
      });
    });
    return `http_${response.status}`;
  }

  const body: unknown = await response.json().catch((error: unknown) => {
    console.warn('[enkrypt-guardrail] failed to parse the primary region response body', {
      usage_id: usageId,
      error_name: errorName(error),
    });
    return null;
  });
  return validateResponse(body);
}

function errorName(error: unknown): string {
  return types.isNativeError(error) ? error.name : 'unknown';
}
