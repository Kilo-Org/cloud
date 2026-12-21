import { stsBrokerProof, type CloudAgentNextSecretsEnv } from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import { UTS_ENDPOINTS, UtsEnvironmentSchema } from '@kilocode/uts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { z } from 'zod';

export type UtsLocalCredentialsEnv = CloudAgentNextSecretsEnv & {
  STS?: CloudAgentNextSecretsEnv['STS'] & Partial<MintBinding>;
  /** Selects UTS runtime handles; unset or `legacy` keeps Worker-signed handles. */
  RUNTIME_HANDLE_ISSUER?: string;
  /** Selects the C5 sandbox grant; unset or `legacy` keeps the backing session token. */
  SANDBOX_GRANT_ISSUER?: string;
};

/**
 * The one issuer a local-credential route may use. `legacy` keeps every existing route on the
 * Worker-signed path; an unknown value selects nothing rather than falling back.
 */
export function localCredentialIssuer(value: string | undefined): 'legacy' | 'uts' | null {
  if (value === undefined || value === '' || value === 'legacy') return 'legacy';
  return value === 'uts' ? 'uts' : null;
}

const DenialSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});

function canMint(binding: Partial<MintBinding> | undefined): binding is MintBinding {
  return typeof binding?.mintTokens === 'function';
}

export async function requestUtsLocalCredential(
  env: UtsLocalCredentialsEnv,
  path: string,
  scope: string,
  body: unknown,
  ctx?: SecretsExecutionContext,
  method: 'POST' | 'DELETE' = 'POST'
): Promise<
  | { status: 'ok'; body: unknown; headers?: Headers }
  | { status: 'denied'; error: string | null; description: string | null }
  | { status: 'unavailable'; dispatched?: true }
> {
  const environment = UtsEnvironmentSchema.safeParse(env.ENVIRONMENT);
  if (!environment.success || !canMint(env.STS)) return { status: 'unavailable' };
  const token = await readStsToken(env.STS, { audience: 'uts', scope }, ctx, {
    brokerProof: stsBrokerProof(env),
  });
  if (token.kind !== 'token') return { status: 'unavailable' };
  try {
    const response = await fetch(`${UTS_ENDPOINTS[environment.data].issuer}${path}`, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(3_000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token.token}`,
      },
      body: JSON.stringify(body),
    });
    if (response.status === 403) {
      // The OAuth error tells a refusal of the request (`access_denied`) from a refusal of the
      // caller (`insufficient_scope`), which says nothing about the grant.
      const refusal = response.body ? await readBoundedStream(response.body, 8192) : null;
      const parsed = refusal?.ok
        ? DenialSchema.safeParse(JSON.parse(new TextDecoder().decode(refusal.bytes)))
        : null;
      return parsed?.success
        ? {
            status: 'denied',
            error: parsed.data.error,
            description: parsed.data.error_description ?? null,
          }
        : { status: 'denied', error: null, description: null };
    }
    // An end is confirmed by 204 alone; any other success answer leaves it unconfirmed.
    if (method === 'DELETE') {
      return response.status === 204
        ? { status: 'ok', body: null }
        : { status: 'unavailable', dispatched: true };
    }
    if (response.status === 204) return { status: 'ok', body: null };
    if (!response.ok || !response.body) return { status: 'unavailable', dispatched: true };
    const result = await readBoundedStream(response.body, 8192);
    return result.ok
      ? {
          status: 'ok',
          body: JSON.parse(new TextDecoder().decode(result.bytes)),
          headers: response.headers,
        }
      : { status: 'unavailable', dispatched: true };
  } catch {
    return { status: 'unavailable', dispatched: true };
  }
}
