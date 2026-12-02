import type { BundleBinding } from '@kilocode/secrets-client';

declare global {
  interface CloudflareEnv {
    STS?: BundleBinding;
  }
}
