import type { BrokerProofEnv, BundleBinding } from '@kilocode/secrets-client';

declare global {
  interface Env extends BrokerProofEnv {
    STS: BundleBinding;
  }
}
