import type { BundleBinding } from '@kilocode/secrets-client';
import {
  isKiloExtensionRedirect,
  UTS_ENDPOINTS,
  UtsEnvironmentSchema,
  type UtsEndpoints,
  type UtsEnvironment,
  type WebhookRuntimeAdmissionBinding,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { AttestEnv } from './attest/config';
import type { UtsAuditRelayDO } from './dos/UtsAuditRelayDO';
import type { UtsKeySetDO } from './dos/UtsKeySetDO';
import type { UtsLoginRotationDO } from './dos/UtsLoginRotationDO';
import type { UtsManagerAuthDO } from './dos/UtsManagerAuthDO';
import type { UtsSignerDO } from './dos/UtsSignerDO';
import type { UtsFeedDO } from './feed/UtsFeedDO';
import type { SignInEnv } from './signin/providers/config';
import type { SecretsEnv } from './secrets';
import type { PrincipalMintBinding } from './workflow-grants/security-principal';

const HostSchema = z
  .string()
  .regex(/^(localhost|([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/);

/** An origin with nothing after it: `https://host[:port]`, or `http://localhost:<port>`. */
const OriginSchema = z.string().refine(value => {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}, 'an origin');

/**
 * Production and staging keep every UTS Durable Object in the `eu` jurisdiction (design 5.7).
 * workerd enforces no residency, so `wrangler dev` and the test pool run unscoped.
 *
 * `PAT_LOOKUP_CONNECTIONS` is the connection limit of the environment's PAT lookup Hyperdrive
 * config, as a decimal string; the per-isolate PAT lookup cap derives from it
 * (`patLookupsInFlight`). Staging and production must set it; development may leave it out.
 */
const EnvVarsSchema = z
  .object({
    UTS_ENVIRONMENT: UtsEnvironmentSchema,
    UTS_EXTENSION_REDIRECT_URIS: z
      .string()
      .transform(value => value.split(','))
      .pipe(z.array(z.string().refine(isKiloExtensionRedirect)).min(1).max(2))
      .optional(),
    /** Registers the released extension builds' callbacks (design 5.5). Off unless `on`. */
    UTS_EXTENSION_RELEASE_CLIENT: z.enum(['on', 'off']).optional(),
    /**
     * Serves the native email sign-in (code send and code settlement). Off unless `on`: the start
     * has no abuse-control proof yet, so a deployment stays closed until one ships.
     */
    UTS_NATIVE_EMAIL_SIGNIN: z.enum(['on', 'off']).optional(),
    /** Admits the extension's selected-organization Cloud Agent grant. Off unless `on`. */
    UTS_EXTENSION_SELECTED_ORG: z.enum(['on', 'off']).optional(),
    DO_JURISDICTION: z.enum(['eu', 'none']),
    PAT_LOOKUP_CONNECTIONS: z
      .string()
      .regex(/^[1-9][0-9]{0,3}$/, 'a connection count from 1 to 9999')
      .transform(Number)
      .optional(),
    WEBAUTHN_RP_ID: HostSchema,
    WEBAUTHN_ORIGINS: z
      .string()
      .transform(value => value.split(','))
      .pipe(z.array(OriginSchema).min(1).max(4)),
    /** The Android signing-certificate origins only the native passkey sign-in accepts. */
    WEBAUTHN_ANDROID_ORIGINS: z
      .string()
      .transform(value => value.split(','))
      .pipe(
        z
          .array(z.string().regex(/^android:apk-key-hash:[A-Za-z0-9_-]{43}$/))
          .min(1)
          .max(8)
      )
      .optional(),
    MANAGER_BASE_URL: OriginSchema.optional(),
    LOGIN_ROTATION: z.enum(['on', 'off']).optional(),
    CLOUDFLARE_API_BASE_URL: OriginSchema.optional(),
    LOGIN_ROTATION_PERIOD_SECONDS: z
      .string()
      .regex(/^[1-9][0-9]{0,7}$/, 'a period from 1 second')
      .transform(seconds => Number(seconds) * 1000)
      .optional(),
  })
  .refine(
    vars => (vars.UTS_ENVIRONMENT === 'development') === (vars.DO_JURISDICTION === 'none'),
    'production and staging pin Durable Objects to the eu jurisdiction; only development runs unscoped'
  )
  .refine(
    vars =>
      vars.UTS_ENVIRONMENT === 'development' || vars.UTS_EXTENSION_REDIRECT_URIS === undefined,
    'only development may enroll browser extension redirects'
  )
  .refine(
    vars => vars.UTS_EXTENSION_RELEASE_CLIENT !== 'on' || vars.UTS_ENVIRONMENT === 'production',
    'only production registers the released browser extension client; staging has no separate identity and development keeps its own'
  )
  .refine(
    vars => vars.UTS_ENVIRONMENT === 'development' || vars.PAT_LOOKUP_CONNECTIONS !== undefined,
    'production and staging set PAT_LOOKUP_CONNECTIONS, the PAT lookup config connection limit'
  )
  .refine(
    vars =>
      vars.UTS_ENVIRONMENT === 'development'
        ? vars.WEBAUTHN_RP_ID === 'localhost' &&
          vars.WEBAUTHN_ORIGINS.every(origin => new URL(origin).hostname === 'localhost')
        : vars.WEBAUTHN_ORIGINS.every(origin => origin.startsWith('https://')),
    'WebAuthn runs on https origins, and on localhost only in development'
  )
  .refine(
    vars => vars.UTS_ENVIRONMENT === 'development' || vars.MANAGER_BASE_URL === undefined,
    'only development names its manager; staging and production use Infisical Cloud'
  )
  .refine(
    vars =>
      vars.UTS_ENVIRONMENT === 'development' ||
      (vars.CLOUDFLARE_API_BASE_URL === undefined &&
        vars.LOGIN_ROTATION_PERIOD_SECONDS === undefined),
    'only development names a Cloudflare API stand-in or a rotation period'
  );

/** 30 days, the period of a deployed rotation, and of development unless it names its own. */
const DEFAULT_ROTATION_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

/** Design 3: at most 100 PAT lookups in flight per mint isolate. */
export const MAX_PAT_LOOKUPS_IN_FLIGHT = 100;

/**
 * The WebAuthn relying party of the sign-in pages (design 5.14). `rpId` is the host whose passkeys
 * users hold: the app host in production, the issuer host in staging and development; `origins` are
 * the pages that run the ceremonies, the issuer origin in a deployed environment, which the
 * production app host lists as a WebAuthn related origin.
 */
export type RelyingParty = {
  rpId: string;
  origins: readonly string[];
  /**
   * The registered Android signing-certificate origins (`android:apk-key-hash:<hash>`). Only the
   * native passkey sign-in accepts them; browser and step-up ceremonies never do. Absent when a
   * deployment registers none.
   */
  androidOrigins?: readonly string[];
};

export type UtsConfig = {
  environment: UtsEnvironment;
  endpoints: UtsEndpoints;
  jurisdiction: 'eu' | 'none';
  relyingParty: RelyingParty;
  extensionRedirectUris?: readonly string[];
  /** Admits the released Chrome and Firefox extension callbacks; only production can set it. */
  extensionReleaseClient: boolean;
  /** Admits the extension's selected-organization Cloud Agent grant; absent is personal only. */
  extensionSelectedOrg?: true;
  /** Serves the native email sign-in; absent until an abuse-control proof ships for the start. */
  nativeEmailSignin?: true;
  /** Serves the `kilo-web` authorization without creating UTS-only accounts. */
  webBrowserSignIn?: true;
  /** Development only: the stand-in manager's origin (src/manager/config.ts). */
  managerBaseUrl: string | null;
  /** The identity-store login rotation switch (src/rotation/config.ts); off unless `LOGIN_ROTATION=on`. */
  loginRotation:
    | { status: 'off' }
    | {
        status: 'on';
        /** Development only: a stand-in Cloudflare API origin; null elsewhere. */
        cloudflareBaseUrl: string | null;
        /** The rotation period; only development sets one other than 30 days. */
        periodMs: number;
      };
};

export type Env = {
  UTS_ENVIRONMENT: string;
  /** `true` lets UTS mint the personal Cloud Agent history hydrate scope; absent is off. */
  UTS_HISTORY_HYDRATE_ISSUANCE?: string;
  DO_JURISDICTION: string;
  /** Exact browser-owned callbacks from the installed local proof extensions. */
  UTS_EXTENSION_REDIRECT_URIS?: string;
  /** `on` registers the released extension builds' callbacks; absent is off. */
  UTS_EXTENSION_RELEASE_CLIENT?: string;
  /** `on` admits the extension's selected-organization Cloud Agent grant; absent is off. */
  UTS_EXTENSION_SELECTED_ORG?: string;
  /** Required in staging and production (`EnvVarsSchema`). */
  PAT_LOOKUP_CONNECTIONS?: string;
  UTS_SIGNER_DO: DurableObjectNamespace<UtsSignerDO>;
  UTS_KEY_SET_DO: DurableObjectNamespace<UtsKeySetDO>;
  /** One audit outbox relay object per audit shard (src/audit/relay.ts). */
  UTS_AUDIT_RELAY_DO: DurableObjectNamespace<UtsAuditRelayDO>;
  /** The environment's UTS audit queue, which only UTS produces to and the audit relay consumes. */
  AUDIT_QUEUE: Queue;
  /**
   * The two revocation-feed objects. Only this Worker binds them, so only it writes entries; the
   * feed Worker reads heads and lists through the `FeedReads` entrypoint (src/feed/reads.ts).
   */
  UTS_FEED_DO: DurableObjectNamespace<UtsFeedDO>;
  /** The one object that holds the manager login key (src/dos/UtsManagerAuthDO.ts). */
  UTS_MANAGER_AUTH_DO: DurableObjectNamespace<UtsManagerAuthDO>;
  /** The one identity-store login rotation object (src/dos/UtsLoginRotationDO.ts). */
  UTS_LOGIN_ROTATION_DO: DurableObjectNamespace<UtsLoginRotationDO>;
  STS_ROTATION?: BundleBinding;
  UTS_LOCAL_ROTATION_SECRETS?: string;
  /** `on` runs the login rotation job from the cron; absent or `off` keeps it off. */
  LOGIN_ROTATION?: string;
  /** `on` admits account import and authority sync; every other value leaves them paused. */
  UTS_AUTHORITY_SYNC_MODE?: string;
  /** `on` admits Web's ensure of the fixed internal bots; every other value answers 404. */
  UTS_INTERNAL_BOT_ENSURE_MODE?: string;
  /** `on` additionally admits Web credential removals; absent or `off` keeps them paused. */
  UTS_CREDENTIAL_REMOVAL_SYNC_MODE?: string;
  /** `on` lets Web prepare and resolve a durable subject authority hold. */
  UTS_AUTHORITY_HOLD_MODE?: string;
  UTS_ORGANIZATION_AUTHORITY_HOLD_MODE?: string;
  /** `on` admits the Web lifecycle scopes at UTS; STS grants remain independent. */
  UTS_WEB_AUTHORITY_CALLERS?: string;
  UTS_MCP_ORG_PENDING_INTERACTIONS_MODE?: string;
  UTS_MOBILE_ORG_PENDING_INTERACTIONS_MODE?: string;
  UTS_WORK_SOURCES?: string;
  UTS_SECURITY_WORK_GRANTS?: string;
  UTS_BOT_RUNTIME_DELEGATIONS?: string;
  UTS_AUTOMATION_RUNTIME_DELEGATIONS?: string;
  WEBHOOK_RUNTIME_ADMISSION?: WebhookRuntimeAdmissionBinding;
  UTS_WORKTREE_RUNTIME_GRANTS?: string;
  UTS_WORKSPACE_SIDEBAR_GRANTS?: string;
  UTS_DISCORD_RUN_STREAMS?: string;
  STS?: SecretsEnv['STS'] & Partial<PrincipalMintBinding>;
  /** `on` serves the sandbox grant issue and broker mint routes; every other value keeps them 404. */
  UTS_SANDBOX_GRANT_ROUTES?: string;
  /** `on` serves the runtime Session Ingest mint (src/session-ingest-runtime/); else 404. */
  UTS_SESSION_INGEST_RUNTIME_MINT?: string;
  UTS_PREVIEW_SESSION_ROUTES?: string;
  /**
   * `on` serves Cloud Agent runtime delegation: its exchange, renew and revoke routes, and its cron
   * step. Absent or `off` answers before any SQL.
   */
  UTS_RUNTIME_DELEGATION_MODE?: string;
  UTS_ACCOUNT_IMPORT_BULK_RECEIVER?: string;
  UTS_WEB_ACCOUNT_COPY?: string;
  UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS?: string;
  /** `on` enforces the synced SSO domain policy at the account import boundary. */
  UTS_ACCOUNT_IMPORT_SSO_POLICY_MODE?: string;
  /** Exact production registration pairs with approved owned-account evidence. Unset disables continuity. */
  UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS?: string;
  /** Digests of the reviewed registration evidence for the registrations this Worker serves. */
  UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS?: string;
  /**
   * The one app user id the production account read and import admit.
   * This is the same `UTS_ACCOUNT_IMPORT_CANARY_ID` Web uses.
   */
  UTS_ACCOUNT_IMPORT_CANARY_ID?: string;
  /**
   * `on` serves the `kilo-web` browser sign-in;
   * anything else leaves the `kilo-web` authorization unavailable. Web reads the same name.
   */
  UTS_BROWSER_SESSIONS?: string;
  /** Development only: origin of a stand-in Cloudflare API for the local end-to-end run. */
  CLOUDFLARE_API_BASE_URL?: string;
  /** Development only: the rotation period in seconds. */
  LOGIN_ROTATION_PERIOD_SECONDS?: string;
  /**
   * The identity store's primary Hyperdrive config, bound once the environment's identity store is
   * provisioned. `identityStoreBinding` (src/grants/binding.ts) is the only reader.
   */
  IDENTITY_STORE?: Hyperdrive;
  /** Dedicated primary Hyperdrive for the account-import route. Never falls back to IDENTITY_STORE. */
  IDENTITY_STORE_IMPORT?: Hyperdrive;
  /**
   * The identity store's PAT lookup Hyperdrive config (login `uts_pat`), bound once the
   * environment's identity store is provisioned; it serves PAT lookups only (design 5.2).
   * `patStoreBinding` (src/pat/lookup.ts) is the only reader.
   */
  IDENTITY_STORE_PAT?: Hyperdrive;
  /**
   * The identity store's read-replica Hyperdrive config (login `uts_reader`, views in `uts_read`),
   * bound once the environment's identity store is provisioned; it serves read-only account views
   * such as the security view (design 5.2).
   */
  IDENTITY_STORE_REPLICA?: Hyperdrive;
  WEBAUTHN_RP_ID: string;
  WEBAUTHN_ORIGINS: string;
  /** Development only: origin of a stand-in secrets manager for the local end-to-end run. */
  MANAGER_BASE_URL?: string;
  /**
   * The public keys of the web BFF `kilo-web` (`KiloWebClientJwksSchema`): one or two Ed25519
   * JWKs as JSON. `kilo-web` is served only where it is set (src/bff/client-auth.ts).
   */
  KILO_WEB_CLIENT_JWKS?: string;
  /**
   * The public keys of the legacy bridge's subject tokens (`KiloBridgeJwksSchema`): one or two
   * Ed25519 JWKs as JSON, never a `KILO_WEB_CLIENT_JWKS` key. The bridge serves only where both
   * this and `LEGACY_BRIDGE_ENABLED` are set (src/bff/client-auth.ts).
   */
  KILO_WEB_BRIDGE_JWKS?: string;
  /** `true` turns on the `kilo-web` legacy bridge (src/bff/token.ts); anything else keeps it off. */
  LEGACY_BRIDGE_ENABLED?: string;
  /**
   * `true` offers the home-widget exchange at the token endpoint (src/home-widget/exchange.ts);
   * absent keeps it off, and any other value keeps it off and is logged.
   */
  HOME_WIDGET_GRANT_ENABLED?: string;
  /**
   * The bot-token mint's policies (src/bot-token/policy.ts): a JSON array per environment. Absent
   * or empty keeps the mint off; a value that breaks a rule keeps it off and is logged.
   */
  BOT_TOKEN_POLICIES?: string;
  /**
   * The workflow-token policies (src/workflow-grants/policy.ts): a JSON array per environment.
   * Absent or empty keeps the consent and mint routes off; a value that breaks a rule keeps them
   * off and is logged.
   */
  WORKFLOW_TOKEN_POLICIES?: string;
} & SignInEnv &
  AttestEnv &
  SecretsEnv;

/**
 * The feed Worker's deployed name in each environment. It is the only caller the `SignerKeys`
 * entrypoint answers, and the `props.caller` its binding carries.
 */
export const FEED_DEPLOYMENTS: Readonly<Record<UtsEnvironment, string>> = {
  production: 'uts-feed',
  staging: 'uts-feed-staging',
  development: 'uts-feed-local',
};

/** Validates every plain configuration var. Called at the start of each entry. */
export function readConfig(env: Env): UtsConfig {
  const vars = EnvVarsSchema.parse(env);
  return {
    environment: vars.UTS_ENVIRONMENT,
    endpoints: UTS_ENDPOINTS[vars.UTS_ENVIRONMENT],
    ...(env.UTS_BROWSER_SESSIONS === 'on' ? { webBrowserSignIn: true as const } : {}),
    jurisdiction: vars.DO_JURISDICTION,
    relyingParty: {
      rpId: vars.WEBAUTHN_RP_ID,
      origins: vars.WEBAUTHN_ORIGINS,
      androidOrigins: vars.WEBAUTHN_ANDROID_ORIGINS ?? [],
    },
    ...(vars.UTS_EXTENSION_REDIRECT_URIS === undefined
      ? {}
      : { extensionRedirectUris: vars.UTS_EXTENSION_REDIRECT_URIS }),
    extensionReleaseClient: vars.UTS_EXTENSION_RELEASE_CLIENT === 'on',
    ...(vars.UTS_EXTENSION_SELECTED_ORG === 'on' ? { extensionSelectedOrg: true as const } : {}),
    ...(vars.UTS_NATIVE_EMAIL_SIGNIN === 'on' ? { nativeEmailSignin: true as const } : {}),
    managerBaseUrl: vars.MANAGER_BASE_URL ?? null,
    loginRotation:
      vars.LOGIN_ROTATION === 'on'
        ? {
            status: 'on',
            cloudflareBaseUrl: vars.CLOUDFLARE_API_BASE_URL ?? null,
            periodMs: vars.LOGIN_ROTATION_PERIOD_SECONDS ?? DEFAULT_ROTATION_PERIOD_MS,
          }
        : { status: 'off' },
  };
}

/**
 * The per-isolate cap on PAT lookups in flight (design 3): min(100, 3 × `PAT_LOOKUP_CONNECTIONS`),
 * so one isolate never queues more than 3 lookups per PAT config connection. Development without
 * the var uses 100.
 */
export function patLookupsInFlight(env: Env): number {
  const connections = EnvVarsSchema.parse(env).PAT_LOOKUP_CONNECTIONS;
  return connections === undefined
    ? MAX_PAT_LOOKUPS_IN_FLIGHT
    : Math.min(MAX_PAT_LOOKUPS_IN_FLIGHT, 3 * connections);
}

export function runtimeDelegationSurface(
  env: Pick<
    Env,
    'UTS_RUNTIME_DELEGATION_MODE' | 'UTS_BOT_RUNTIME_DELEGATIONS' | 'UTS_WORK_SOURCES'
  >,
  environment: UtsConfig['environment']
) {
  const runtime = env.UTS_RUNTIME_DELEGATION_MODE === 'on';
  const botStore = env.UTS_BOT_RUNTIME_DELEGATIONS === 'on' && environment !== 'staging';
  return {
    runtime,
    botStore,
    botIssue: botStore && runtime && env.UTS_WORK_SOURCES === 'on',
    // Keep Stop and its cleanup available when workspace issuance is rolled back.
    workspaceRevoke: environment !== 'staging' && (runtime || botStore),
  };
}
