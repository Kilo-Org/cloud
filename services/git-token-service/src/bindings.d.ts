import type { BundleBinding } from '@kilocode/secrets-client';
import type {} from '../worker-configuration.d.ts';

declare global {
  interface CloudflareEnv extends Omit<GitTokenServiceBindings, 'STS' | 'UTS_FEED'> {
    STS: BundleBinding;
    /** Comma-separated organization UUIDs enrolled in the shared GitHub egress. */
    GITHUB_EGRESS_ORG_IDS?: string;
  }
}
