import type { BundleBinding } from '@kilocode/secrets-client';

// `worker-configuration.d.ts` cannot type an RPC service binding, so the reader's contract adds
// the `SecretsBroker` handle the Worker's `STS` binding serves.
declare global {
  interface Env {
    STS?: BundleBinding;
  }
}

export {};
