import { STS_SESSION_INGEST_RPC_CLOUD_AGENT } from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import {
  workerServiceTokensFor,
  type MintBinding,
  type ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { stsBrokerProof, type StsBrokerEnv } from './secrets.js';
import type { SessionIngestBinding } from './session-ingest-binding.js';

export type SessionIngestAuthEnv = StsBrokerEnv & { STS?: Partial<MintBinding> };

function canMint(binding: Partial<MintBinding> | undefined): binding is MintBinding {
  return typeof binding?.mintTokens === 'function';
}

/** The header the session-ingest internal HTTP routes read the STS service token from. */
export const SESSION_INGEST_SERVICE_AUTHORIZATION_HEADER = INTERNAL_SERVICE_AUTHORIZATION_HEADER;

/**
 * The `session-ingest:rpc.cloud-agent` STS token for the trailing `auth` argument of a
 * `SESSION_INGEST` RPC. `undefined` when this deployment has no STS binding or broker key (unit
 * tests, local dev) or the mint fails: session-ingest admits a tokenless call in `expand` and
 * refuses it in `enforce`, so the receiver stays the single enforcement point.
 */
export async function sessionIngestAuth(
  env: SessionIngestAuthEnv,
  ctx?: ServiceTokensExecutionContext
): Promise<string | undefined> {
  const binding = env.STS;
  if (!canMint(binding)) return undefined;
  try {
    return await workerServiceTokensFor(binding, {
      brokerProof: stsBrokerProof(env),
    }).get(
      {
        audience: STS_SESSION_INGEST_RPC_CLOUD_AGENT.audience,
        scope: STS_SESSION_INGEST_RPC_CLOUD_AGENT.scope,
      },
      ctx
    );
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'session_ingest_auth_unavailable',
        errorClass: error instanceof Error ? error.name : typeof error,
      })
    );
    return undefined;
  }
}

/**
 * `env.SESSION_INGEST` with the STS token appended as the trailing `auth` argument of every RPC
 * method call. Every `SessionIngestRpcMethods` method takes only required arguments before `auth`,
 * so appending lands in the `auth` slot. A call without a token keeps its original arguments, so a
 * deployment without STS sends exactly the legacy call. `fetch` passes through: the internal HTTP
 * routes take the token as a header (`sessionIngestAuthHeaders`).
 */
export function sessionIngest(
  env: SessionIngestAuthEnv & { SESSION_INGEST: SessionIngestBinding },
  ctx?: ServiceTokensExecutionContext
): SessionIngestBinding {
  const binding = env.SESSION_INGEST;
  // A Proxy keeps the binding's own type: the wrapper changes no method's parameters or result.
  return new Proxy(binding, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property);
      if (typeof value !== 'function') return value;
      if (property === 'fetch' || property === 'then' || typeof property !== 'string') {
        return value.bind(target) as unknown;
      }
      return async (...args: unknown[]): Promise<unknown> => {
        const auth = await sessionIngestAuth(env, ctx);
        return Reflect.apply(value, target, auth === undefined ? args : [...args, auth]) as unknown;
      };
    },
  });
}

/** The STS header block for a `SESSION_INGEST.fetch` to an internal route; empty without a token. */
export async function sessionIngestAuthHeaders(
  env: SessionIngestAuthEnv,
  ctx?: ServiceTokensExecutionContext
): Promise<Record<string, string>> {
  const token = await sessionIngestAuth(env, ctx);
  return token === undefined
    ? {}
    : { [SESSION_INGEST_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${token}` };
}
