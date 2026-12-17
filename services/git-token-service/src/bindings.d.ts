import type { BundleBinding } from '@kilocode/secrets-client';
import type {} from '../worker-configuration.d.ts';
import type { MintBinding } from '@kilocode/service-token-client';

declare global {
  interface CloudflareEnv extends Omit<GitTokenServiceBindings, 'STS' | 'UTS_FEED'> {
    /** The STS SecretsBroker entrypoint: the secret bundle and the service-token mint. */
    STS_BROKER_CALLER_HMAC_KEY?: string;
    STS: BundleBinding & MintBinding;
    STS_ISSUER?: string;
    GIT_TOKEN_RPC_AUTH_MODE?: string;
    /** Legacy comma-separated organization UUIDs; remove after the organization flags are enabled. */
    GITHUB_EGRESS_ORG_IDS?: string;
    /** The shared GitHub egress HTTPS origin, required once an organization is enabled. */
    GITHUB_EGRESS_ORIGIN?: string;
  }
}
