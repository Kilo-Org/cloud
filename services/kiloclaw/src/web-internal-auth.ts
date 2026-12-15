import {
  webInternalCredential,
  type WebInternalCredentialFailure,
} from '@kilocode/worker-utils/web-internal-credential';
import { senderAuth } from '@kilocode/worker-utils/sts-sender';
import type { KiloClawEnv } from './types';

/**
 * The credential kiloclaw presents to the web app's `/api/internal/kiloclaw/*` routes.
 * `WEB_INTERNAL_AUTH` is the sender switch (expand phase, decision D59): absent, empty or
 * `legacy` sends the shared `X-Internal-Secret`, exactly as before; `sts` mints a scoped STS
 * token over the `STS` binding and sends `Authorization: Bearer`, never reading the secret.
 * Any other value sends nothing. Production keeps the `legacy` default in wrangler until the
 * contract phase flips it, so this helper must not pin production to `sts`.
 */
export type WaitUntilContext = { waitUntil(promise: Promise<unknown>): void };

export type WebInternalHeadersResult =
  | { kind: 'ok'; headers: Record<string, string> }
  | { kind: 'unavailable'; reason: WebInternalCredentialFailure };

export async function webInternalHeaders(
  env: KiloClawEnv,
  target: { audience: string; scope: string },
  url: string,
  options?: { ctx?: WaitUntilContext; signal?: AbortSignal }
): Promise<WebInternalHeadersResult> {
  const credential = await webInternalCredential(
    env,
    target,
    { header: 'X-Internal-Secret', secret: async () => env.INTERNAL_API_SECRET },
    url,
    { ctx: options?.ctx, signal: options?.signal }
  );
  if (credential.kind === 'unavailable') return { kind: 'unavailable', reason: credential.reason };
  return { kind: 'ok', headers: { [credential.header]: credential.value } };
}

/**
 * Whether this deployment can present any web internal credential at all, without minting:
 * `legacy` needs the secret, `sts` needs the binding, an invalid switch has neither path.
 * Callers that must skip work (rather than fail rows) when unconfigured check this first.
 */
export function hasWebInternalCredential(env: KiloClawEnv): boolean {
  const mode = senderAuth(env.WEB_INTERNAL_AUTH);
  if (mode === 'sts') return env.STS !== undefined;
  if (mode === 'legacy') return Boolean(env.INTERNAL_API_SECRET);
  return false;
}
