import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import type {} from './worker-configuration.d.ts';

// Augment the wrangler-generated Env with RPC method signatures for service
// bindings. `worker-configuration.d.ts` types these as plain Fetcher; this
// file layers on the RPC shape so call sites don't need runtime casts. Both
// stay optional, as generated: the closed staging environment binds neither.
declare global {
  interface Env {
    EVENT_SERVICE?: Fetcher & {
      isUserInContext(userId: string, context: string): Promise<boolean>;
    };
    // `wrangler types` types the cross-Worker entrypoint binding as a plain
    // `Service`; this layers on the `SecretsBroker` RPC shape: the secret
    // bundle and the service-token mint.
    STS?: Service & BundleBinding & MintBinding;
    // The glanceable snapshot request's credential switch
    // (`lib/glanceable-snapshot-auth.ts`, ENVIRONMENT.md): unset means `legacy`.
    GLANCEABLE_SNAPSHOT_SENDER_AUTH?: string;
    // The gateway low-balance dispatch contract's own switch (`src/index.ts`). Absent from
    // `wrangler.jsonc` (single-config production); a production-only overlay sets
    // `legacy-and-sts` to admit `notifications:low-balance.dispatch` from `ai-gateway` on
    // POST /internal/v1/dispatch (kind `low_balance` only) and to advertise it in discovery.
    LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT?: string;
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
    APNS_TOPIC?: string;
  }
}

export type NotificationsEnv = Env;
