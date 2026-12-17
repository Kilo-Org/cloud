import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';

// `wrangler types` types the cross-Worker entrypoint binding as a plain `Service`; this layers on
// the `SecretsBroker` RPC shape so call sites need no runtime cast. Optional, as generated: only
// the production block binds STS, and `env.dev` keeps the Secrets Store source.
declare global {
  interface Env {
    WEBHOOK_RPC_AUTH_MODE?: string;
    STS_ISSUER?: string;
    STS_BROKER_CALLER_HMAC_KEY?: string;
    STS?: Service & BundleBinding & MintBinding;
  }
}
