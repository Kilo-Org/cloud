import type { BrokerProofEnv, BundleBinding } from '@kilocode/secrets-client';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import type {} from '../worker-configuration.d.ts';

declare global {
  interface Env extends BrokerProofEnv {
    STS: Service & BundleBinding;
    UTS_FEED: Service & UtsFeedBinding;
    TICKET_MINT_RATE_LIMITER: RateLimit;
  }
}
