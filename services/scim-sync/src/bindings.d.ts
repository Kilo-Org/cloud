import type { BundleBinding } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import type {} from '../worker-configuration.d.ts';

declare global {
  /**
   * The generated binding table types a service binding as a plain `Service`, which carries no
   * SecretsBroker RPC. Keep the source-owned bundle type beside it, and keep the plain
   * `wrangler secret put` bypass that `wrangler.jsonc` cannot declare. The `Service` arm keeps the
   * shape assignable to `Cloudflare.Env`, so the Durable Object stays a `DurableObject`.
   */
  type Env = Omit<ScimSyncBindings, 'STS'> & {
    SCIM_PROTECTION_BYPASS?: string;
    STS_BROKER_CALLER_HMAC_KEY?: string;
    STS?: Service & BundleBinding & NonNullable<WebInternalAuthEnv['STS']>;
  };
}
