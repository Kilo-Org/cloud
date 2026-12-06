import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';

declare global {
  interface CloudflareEnv {
    /** The STS SecretsBroker entrypoint: the secret bundle and the service-token mint. */
    STS: BundleBinding & MintBinding;
    GIT_TOKEN_DEV_SECRET_BINDINGS?: string;
    WORKER_ENV?: string;
    /** Comma-separated organization UUIDs enrolled in the shared GitHub egress. */
    GITHUB_EGRESS_ORG_IDS?: string;
    /** The shared GitHub egress HTTPS origin, required once an organization is enrolled. */
    GITHUB_EGRESS_ORIGIN?: string;
  }
}
