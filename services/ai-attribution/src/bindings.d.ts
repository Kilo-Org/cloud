import type { BundleBinding } from '@kilocode/secrets-client';

declare global {
  interface Env {
    STS?: BundleBinding;
  }
}
