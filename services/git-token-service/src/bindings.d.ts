import type { BundleBinding } from '@kilocode/secrets-client';
import type {} from '../worker-configuration.d.ts';
import type { MintBinding } from '@kilocode/service-token-client';
import type { GcpFederatedBinding } from '@kilocode/encryption';

declare global {
  interface CloudflareEnv extends Omit<GitTokenServiceBindings, 'STS' | 'UTS_FEED'> {
    /** The STS SecretsBroker entrypoint: the secret bundle and the service-token mint. */
    STS_BROKER_CALLER_HMAC_KEY?: string;
    STS: BundleBinding & MintBinding;
    STS_ISSUER?: string;
    /** Legacy comma-separated organization UUIDs; remove after the organization flags are enabled. */
    GITHUB_EGRESS_ORG_IDS?: string;
    /** Comma-separated organization UUIDs allowed to share GitHub App installations. */
    GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS?: string;
    /** The shared GitHub egress HTTPS origin, required once an organization is enabled. */
    GITHUB_EGRESS_ORIGIN?: string;
    /** Production-only `federated_credentials` binding for GCP Cloud KMS; absent in dev. */
    KMS_GCP?: GcpFederatedBinding;
  }
}
