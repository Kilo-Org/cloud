import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import type { NotificationChannelDO } from './dos/NotificationChannelDO';
import type {} from './worker-configuration.d.ts';

// Augment the wrangler-generated Env with RPC method signatures for service
// bindings. `worker-configuration.d.ts` types these as plain Fetcher; this
// file layers on the RPC shape so call sites don't need runtime casts. Both
// stay optional, as generated: the closed staging environment binds neither.
declare global {
  interface Env {
    // Read/drain-only: the KV-backed channel `NOTIFICATION_CHANNEL_DO` copied
    // every user's badges out of before it became `NotificationChannelSqlDO`.
    // Optional because a synthetic env (unit tests, the closed staging
    // environment's own blocks) may bind only the SQLite channel.
    LEGACY_NOTIFICATION_CHANNEL_DO?: DurableObjectNamespace<NotificationChannelDO>;
    EVENT_SERVICE?: Fetcher & {
      isUserInContext(userId: string, context: string): Promise<boolean>;
    };
    // `wrangler types` types the cross-Worker entrypoint binding as a plain
    // `Service`; this layers on the `SecretsBroker` RPC shape: the secret
    // bundle and the service-token mint.
    STS?: Service & BundleBinding & MintBinding;
    UTS_FEED?: Service & UtsFeedBinding;
    // The glanceable snapshot request's credential switch
    STS_ISSUER?: string;
    SECRETS_SOURCE?: string;
    // (`lib/glanceable-delivery-deps.ts`, ENVIRONMENT.md): ignored in production, where
    // the request always sends STS; outside production unset means `legacy`.
    GLANCEABLE_SNAPSHOT_SENDER_AUTH?: string;
    // Local dev / E2E push sink mode. Absent from `wrangler.jsonc` (which
    // is single-config production); supplied via `.dev.vars` by
    // `pnpm dev:env`. The runtime check is string equality on `'log'`.
    PUSH_SINK_MODE?: string;
    // Staging push switch (`lib/push-gate.ts`). Read only when
    // `WORKER_ENV` is `staging`; only the exact string `'true'` lets that
    // deployment reach Expo or APNs.
    NOTIFICATIONS_PUSH_ENABLED?: string;
    // Base origin of the web app, used to reach the internal
    // glanceable-agents-snapshot route (see ENVIRONMENT.md). Optional so a
    // missing value degrades to "skip aggregate delivery".
    KILO_WEB_API_BASE_URL?: string;
    // APNs token-based credentials for Live Activity delivery. Optional so a
    // missing credential degrades to "skip the iOS send" with a warning. See
    // ENVIRONMENT.md for the meaning of each name; never log the private key
    // or a device token.
    APNS_TEAM_ID?: string;
    APNS_KEY_ID?: string;
    APNS_PRIVATE_KEY?: SecretsStoreSecret;
    EXPO_ACCESS_TOKEN?: SecretsStoreSecret;
    NEXTAUTH_SECRET?: SecretsStoreSecret;
    INTERNAL_API_SECRET?: SecretsStoreSecret;
    APNS_TOPIC?: string;
  }
}

export type NotificationsEnv = Env;
