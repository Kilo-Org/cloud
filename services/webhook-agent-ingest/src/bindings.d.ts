import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';

// `wrangler types` types the cross-Worker entrypoint binding as a plain `Service`; this layers on
// the `SecretsBroker` RPC shape so call sites need no runtime cast. Optional, as generated: only
// the production block binds STS, and `env.dev` keeps the Secrets Store source.
declare global {
  interface Env {
    STS?: Service & BundleBinding & MintBinding;
    /**
     * The credentials `POST /api/callbacks/execution` accepts (src/util/callback-sts.ts).
     * Production always requires `sts-only`; the switch governs `env.dev` only.
     */
    EXECUTION_CALLBACK_CREDENTIAL_ACCEPT?: string;
  }
}
