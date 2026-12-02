import type { BundleBinding } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';

declare global {
  interface Env {
    STS?: BundleBinding & NonNullable<WebInternalAuthEnv['STS']>;
  }
}
