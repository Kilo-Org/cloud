// Test-only: calls KiloChatService the way production KiloClaw does, with a real STS service token
// on `destroySandboxData`, so non-auth tests still pass the enforced admission.
import { createExecutionContext, env } from 'cloudflare:test';
import { STS_ISSUERS, STS_KILO_CHAT_SANDBOX_DESTROY } from '@kilocode/sts-contracts';
import { testSigner, withRpcServiceTokens, type TestSigner } from '@kilocode/sts-contracts/testing';
import { KiloChatService } from '../index';

let signer: Promise<TestSigner> | undefined;

/** The entrypoint as KiloClaw calls it: a fresh `kiloclaw` token on every `destroySandboxData`. */
export function kiloclawRpc(ctx: ExecutionContext = createExecutionContext()): KiloChatService {
  return withRpcServiceTokens(
    new KiloChatService(ctx, { ...env, STS_ENVIRONMENT: 'production' } as Env),
    {
      signer: () => (signer ??= testSigner('kilo-chat-rpc-fixture')),
      issuer: STS_ISSUERS.production,
      workload: 'kiloclaw',
      route: method =>
        method === 'destroySandboxData'
          ? {
              audience: STS_KILO_CHAT_SANDBOX_DESTROY.audience,
              scope: STS_KILO_CHAT_SANDBOX_DESTROY.scope,
              authIndex: 1,
            }
          : undefined,
    }
  );
}
