import type { BundleBinding } from '@kilocode/secrets-client';

// `wrangler types` types the cross-Worker entrypoint binding as a plain `Service`; this layers on
// the `SecretsBroker` RPC shape so call sites need no runtime cast. Optional, as generated: only
// the production block binds STS, and `env.dev` keeps the Secrets Store source.
declare global {
  interface Env {
    STS?: Service & BundleBinding;
    /**
     * The credentials `POST /api/callbacks/execution` accepts (src/util/callback-sts.ts). No config
     * sets it, so it is `legacy-only`.
     */
    EXECUTION_CALLBACK_CREDENTIAL_ACCEPT?: string;
    /** The STS environment of accepted callback tokens; needed only by an STS accept mode. */
    STS_ENVIRONMENT?: string;
  }
}
