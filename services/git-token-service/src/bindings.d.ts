import type { BundleBinding } from '@kilocode/secrets-client';

declare global {
  interface CloudflareEnv {
    STS: BundleBinding;
    GIT_TOKEN_DEV_SECRET_BINDINGS?: string;
    WORKER_ENV?: string;
    /** Comma-separated organization UUIDs enrolled in the shared GitHub egress. */
    GITHUB_EGRESS_ORG_IDS?: string;
  }
}
