// The DO and metadata tests import `../../notifications/src`, whose modules read
// their bindings off a global `Env`. This package has no global `Env` (its
// `wrangler types` output names the interface `CloudflareBindings`), and
// notifications' own output cannot be included here because it embeds a whole
// workerd runtime that collides with `@cloudflare/workers-types`. So declare the
// global `Env` those modules expect: this package's bindings plus the
// notifications-only ones they touch.
//
// `CloudflareBindings` types a service binding as a plain `Service`; notifications
// reads the STS and UTS-feed RPC methods, so those two keep the source-owned types.
import type { NotificationChannelSqlDO } from '../../notifications/src/index';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';

declare global {
  type Env = Omit<CloudflareBindings, 'STS' | 'UTS_FEED' | 'HYPERDRIVE'> & {
    HYPERDRIVE: Hyperdrive;
    WORKER_ENV: string;
    KILO_WEB_API_BASE_URL: string;
    NEXTAUTH_SECRET: SecretsStoreSecret;
    INTERNAL_API_SECRET: SecretsStoreSecret;
    EXPO_ACCESS_TOKEN: SecretsStoreSecret;
    RECEIPTS_QUEUE: Queue;
    NOTIFICATION_CHANNEL_DO: DurableObjectNamespace<NotificationChannelSqlDO>;
    EVENT_SERVICE: Fetcher & {
      isUserInContext(userId: string, context: string): Promise<boolean>;
    };
    STS?: BundleBinding & {
      mintTokens(request: MintRequest): Promise<MintResult>;
    };
    UTS_FEED?: UtsFeedBinding;
    PUSH_SINK_MODE?: string;
    STS_ISSUER?: string;
    SECRETS_SOURCE?: string;
    APNS_TEAM_ID?: string;
    APNS_KEY_ID?: string;
    APNS_TOPIC?: string;
    APNS_PRIVATE_KEY?: SecretsStoreSecret;
  };
}
