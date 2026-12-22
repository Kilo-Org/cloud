import 'server-only';
import { UTS_ENDPOINTS, UTS_INTERNAL_AUDIENCE } from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsBrowserSessionServingEnvironment } from './browser-session-config';

export function webAuthorityEnvironment() {
  const environment = utsBrowserSessionServingEnvironment();
  return environment === 'production' ? environment : null;
}

/** Internal-peer JSON answers are small; anything past this is a transport failure, not a body. */
export const MAX_AUTHORITY_RESPONSE_BYTES = 64 * 1024;

/**
 * Reads an internal-peer JSON response under a byte cap, cancelling the
 * stream on overflow, so an oversized peer response stops readiness, hold,
 * or operator work as a retryable transport failure instead of buffering
 * unbounded memory before parsing. Returns null on oversize, a declared
 * over-cap length, or unparseable JSON. A response without a readable
 * stream (test doubles) falls back to its `json()` read.
 */
export async function readBoundedAuthorityJson(
  response: Response,
  maxBytes = MAX_AUTHORITY_RESPONSE_BYTES
): Promise<unknown> {
  const declared = Number(response.headers?.get?.('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body?.getReader?.();
  if (!reader) return response.json().catch(() => null);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    // A mid-body abort (deadline) or stream reset is a transport failure,
    // not a caller-visible exception: answer null like the json() fallback.
    return null;
  } finally {
    reader.releaseLock?.();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

export function webAuthorityTransportConfig() {
  const environment = webAuthorityEnvironment();
  if (environment === null) return null;
  return {
    issuer: UTS_ENDPOINTS[environment].issuer,
    mint: (scope: string) =>
      stsServiceToken(environment, { audience: UTS_INTERNAL_AUDIENCE, scope }),
  };
}
