import type { BundleBinding } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';

// `worker-configuration.d.ts` cannot type an RPC service binding, so the reader's contract adds
// the `SecretsBroker` handle the Worker's `STS` binding serves. The same handle also mints web
// service tokens, so call sites that use either surface share it.
declare global {
  interface Env {
    STS_BROKER_CALLER_HMAC_KEY?: string;
    STS?: BundleBinding & NonNullable<WebInternalAuthEnv['STS']>;
  }
}

export {};
