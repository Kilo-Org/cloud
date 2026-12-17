/**
 * RPC method types for the KILO_CHAT service binding.
 *
 * `wrangler types` only sees `Fetcher` for service bindings; the actual RPC
 * shape comes from the kilo-chat worker's WorkerEntrypoint and is declared
 * here so the generated file can be freely regenerated.
 *
 * Keep in sync with: services/kilo-chat/src/index.ts (KiloChatService).
 */

import { brokerProofFromEnv, STS_KILO_CHAT_SANDBOX_DESTROY } from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { KiloClawEnv } from './types';

export type DestroySandboxDataResult = {
  ok: boolean;
  conversationsDeleted: number;
  failedConversations: string[];
};

export type KiloChatBinding = Fetcher & {
  /** `auth` is the caller's raw `kilo-chat:sandbox.destroy` STS token. */
  destroySandboxData(sandboxId: string, auth?: string): Promise<DestroySandboxDataResult>;
};

/**
 * The `kilo-chat:sandbox.destroy` token, or `undefined` without STS (local dev, tests) or on a
 * failed read; kilo-chat's auth mode decides whether it admits a call without one.
 */
export async function kiloChatSandboxDestroyAuth(
  env: KiloClawEnv,
  ctx: { waitUntil(promise: Promise<unknown>): void }
): Promise<string | undefined> {
  if (!env.STS) return undefined;
  const read = await readStsToken(env.STS, STS_KILO_CHAT_SANDBOX_DESTROY, ctx, {
    brokerProof: brokerProofFromEnv(env, 'kiloclaw', 'production'),
  });
  if (read.kind !== 'token') {
    console.warn(
      JSON.stringify({
        event: 'kilo_chat_sts_unavailable',
        scope: STS_KILO_CHAT_SANDBOX_DESTROY.scope,
        reason: read.reason,
        deniedReason: read.deniedReason,
      })
    );
    return undefined;
  }
  return read.token;
}
