import type { O11YBinding } from './o11y-binding.js';
import type { NotificationsBinding } from './notifications-binding.js';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';
import type { TenantConnectionDO } from './dos/TenantConnectionDO';

/**
 * The production profile's bindings, required: `Cloudflare.Env` is the intersection of every
 * profile, so a binding a deployment omits is optional there.
 */
type ProductionBindings = Required<
  Pick<
    Cloudflare.Env,
    | 'USER_EXISTS_CACHE'
    | 'SESSION_INGEST_R2'
    | 'HYPERDRIVE'
    | 'INGEST_QUEUE'
    | 'CONNECTION_TICKET_DO'
    | 'TENANT_CONNECTION_DO'
  >
>;

export type Env = ProductionBindings &
  Omit<
    Cloudflare.Env,
    | 'O11Y'
    | 'NOTIFICATIONS'
    | 'DIRECT_INGEST_PERCENT'
    | 'DIRECT_INGEST_MAX_BYTES'
    | 'SESSION_SHARE_TOKEN_MIN_IAT'
    | 'STS'
    | 'UTS_FEED'
    | 'WORKER_ENV'
    | 'STS_ENVIRONMENT'
    | 'SESSION_INGEST_ACCOUNT_ERASURE_ACCEPT'
    | 'SESSION_INGEST_CALLER_ACCEPT'
    | 'SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT'
    | 'SESSION_INGEST_LIVE_ROSTER'
  > & {
    TENANT_CONNECTION_DO: DurableObjectNamespace<TenantConnectionDO>;
    /**
     * The STS broker: the secret bundle, and the token mint the hosted-lifecycle dual write needs.
     * A profile or fixture that binds only the bundle keeps the PostgreSQL-only behavior.
     */
    STS?: BundleBinding & Partial<Pick<StsBinding, 'mintTokens'>>;
    /** Session Sync's hosted lifecycle (delete, metadata); absent in a deployment that binds none. */
    SESSION_SYNC?: Fetcher;
    O11Y: O11YBinding;
    NOTIFICATIONS: NotificationsBinding;
    DIRECT_INGEST_PERCENT: string;
    DIRECT_INGEST_MAX_BYTES: string;
    SESSION_SHARE_TOKEN_MIN_IAT: string;
    SESSION_INGEST_CALLER_ACCEPT?: string;
    SESSION_INGEST_RPC_CALLER_ACCEPT?: string;
    /**
     * Dormant writer-owned live-roster registration. Unset, `off` or any unknown
     * value leaves the legacy heartbeat path without session-row claims; only `on`
     * claims a verified tenant socket's sessions.
     */
    SESSION_INGEST_LIVE_ROSTER?: string;
    /**
     * `on` admits the runtime Session Ingest token (`src/runtime-ingest.ts`) on its four routes;
     * anything else refuses it.
     */
    SESSION_INGEST_RUNTIME_WRITE?: string;

    WORKER_ENV?: string;
    UTS_FEED?: UtsFeedBinding;
    /**
     * The web routes' service credential (`web-route-auth.ts`): unset or `legacy-only`,
     * `legacy-and-sts`, `sts-only` or `disabled`. The invalidation route has its own guard.
     */
    SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT?: string;
    /** The STS environment for the service credential. */
    STS_ENVIRONMENT?: string;
    SESSION_INGEST_ACCOUNT_ERASURE_ACCEPT?: string;
    /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
    STS_ISSUER?: string;
    /** Optional secondary STS issuer accepted during the dedicated STS zone cutover. */
    STS_ISSUER_SECONDARY?: string;
    /** The hosted-share transcript credential switch (`hosted-share.ts`); default `legacy`. */
    TRANSCRIPT_AUTH?: string;
  };
