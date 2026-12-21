import type { BundleBinding } from '@kilocode/secrets-client';

// `wrangler types` types a cross-Worker entrypoint binding as a plain `Service`; this layers on
// the `SecretsBroker` RPC shape so the binding needs no runtime narrowing.
declare global {
  interface Env {
    STS: Service & BundleBinding;
    O11Y_ENVIRONMENT?: 'local';
    O11Y_SIGNALS_ENABLED?: string;
    SIGNALS_DISPATCH_MODE?: string;
    SIGNALS_WEBHOOK_URL?: string;
    STS_BROKER_CALLER_HMAC_KEY?: string;
  }
}

export {};
