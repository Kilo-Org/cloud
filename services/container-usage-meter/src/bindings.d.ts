import type { BrokerProofEnv, BundleBinding } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import type {} from '../worker-configuration.d.ts';

declare global {
  namespace Cloudflare {
    interface Env extends BrokerProofEnv {
      STS: Service & BundleBinding & NonNullable<WebInternalAuthEnv['STS']>;
    }
  }
  interface Env extends BrokerProofEnv {
    STS: Service & BundleBinding & NonNullable<WebInternalAuthEnv['STS']>;
  }
}
