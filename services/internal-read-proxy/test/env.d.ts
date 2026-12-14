import type { Env as ProxyEnv } from '../src/env';

declare global {
  namespace Cloudflare {
    // oxlint-disable-next-line typescript/no-empty-object-type
    interface Env extends ProxyEnv {}
  }
}
