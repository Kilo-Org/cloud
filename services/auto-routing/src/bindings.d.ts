import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';

// `worker-configuration.d.ts` cannot type an RPC service binding, so the reader's contract adds
// the `SecretsBroker` handle the Worker's `STS` binding serves. The same handle also mints web
// service tokens, so call sites that use either surface share it.
declare global {
  interface Env {
    MANUAL_REQUEST_PROOF_SECRET?: string;
    STS_BROKER_CALLER_HMAC_KEY?: string;
    // Worker secrets that key the proof on this Worker's own Durable Object RPCs (`do-capability.ts`).
    AUTO_ROUTING_DO_CAPABILITY_SECRET?: string;
    AUTO_ROUTING_DO_CAPABILITY_SECRET_PREVIOUS?: string;
    STS?: BundleBinding & MintBinding;
  }
}

export {};
