import type { BundleBinding } from '@kilocode/secrets-client';
import {
  isKiloExtensionRedirect,
  readSandboxV1Allowlist,
  type SandboxV1Allowlist,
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
import type { SecretCrudChallengeBinding } from './signin/secret-crud-confirm';
import type { PrincipalMintBinding } from './workflow-grants/security-principal';
import { DEFAULT_ROTATION_PERIOD_MS } from './rotation/config';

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
 * Production keeps every UTS Durable Object in the `eu` jurisdiction (design 5.7).
 * workerd enforces no residency, so `wrangler dev` and the test pool run unscoped.
 *
 * `PAT_LOOKUP_CONNECTIONS` is the connection limit of the environment's PAT lookup Hyperdrive
 * config, as a decimal string; the per-isolate PAT lookup cap derives from it
 * (`patLookupsInFlight`). Production must set it; development may leave it out.
 */
const EnvVarsSchema = z
  .object({
    UTS_ENVIRONMENT: UtsEnvironmentSchema,
    UTS_EXTENSION_REDIRECT_URIS: z
      .string()
      .transform(value => value.split(','))
      .pipe(z.array(z.string().refine(isKiloExtensionRedirect)).min(1).max(2))
      .optional(),
    /** Each switch reads `on` to serve its route; absent or `off` keeps it off. */
    UTS_MCP_ORG_PENDING_INTERACTIONS_MODE: z.enum(['on', 'off']).optional(),
    UTS_MOBILE_ORG_PENDING_INTERACTIONS_MODE: z.enum(['on', 'off']).optional(),
    /**
     * Personal grants whose primary-email domain requires SSO they do not prove:
     * `observe` (the default) only logs the cohort, `enforce` refuses the grant.
     */
    UTS_PERSONAL_DOMAIN_SSO_MODE: z.enum(['observe', 'enforce']).optional(),
    UTS_ACCOUNT_IMPORT_BULK_RECEIVER: z.enum(['on', 'off']).optional(),
    UTS_ACCOUNT_IMPORT_SSO_POLICY_MODE: z.enum(['on', 'off']).optional(),
    /** The one app user id production's account import and read admit; the same one Web pins. */
    UTS_ACCOUNT_IMPORT_CANARY_ID: z.string().min(1).optional(),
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
    /**
     * The app accounts on the platform-admin staff list, comma separated. It gates both staff-only
     * routes — emergency signing-key removal (`uts:keys.revoke-kid`) and credential-recovery clear
     * — and minting of staff-only scopes; an absent or empty list refuses every staff mint and
     * both routes, so the break-glass routes are armed only by naming their operators.
     */
    UTS_STAFF_ACCOUNT_IDS: z
      .string()
      .transform(value => value.split(',').filter(id => id.length > 0))
      .pipe(z.array(z.string().min(1).max(255)).max(100))
      .optional(),
    LOGIN_ROTATION: z.enum(['on', 'off']).optional(),
    /**
     * Emits the SSO sign-in's WorkOS organization as the `sso_org` access-token claim. Off unless
     * `on`, so a rollout never hands an older `@kilocode/verify` a claim it would refuse.
     */
    UTS_EMIT_SSO_ORG_CLAIM: z.enum(['on', 'off']).optional(),
    /**
     * RFC 9449 section 8 server nonces. `expand` (the default) issues `DPoP-Nonce` and checks a
     * proof's nonce only when it carries one; `strict` also refuses a proof without one.
     */
    UTS_DPOP_NONCE_MODE: z.enum(['expand', 'strict']).optional(),
    /**
     * RFC 9449 section 6.1 sender-constrained access tokens. `on` emits `cnf.jkt` and
     * `token_type: 'DPoP'` on access tokens minted with a verified DPoP proof; absent or `off`
     * (default) emits Bearer access tokens. Before enabling `on`, every target resource server
     * must pass the `Request` (or `ctx.dpop`) into `@kilocode/verify` and accept `Authorization:
     * DPoP`, and first-party clients must present `Authorization: DPoP` with a `DPoP` proof.
     */
    UTS_BIND_DPOP_ACCESS_TOKENS: z.enum(['on', 'off']).optional(),
    /**
     * `on` admits only a device-bound passkey (created without the backup-eligible flag) to a
     * passkey step-up. Absent or `off` (the default) admits every passkey of the account.
     */
    UTS_STEP_UP_REQUIRE_HARDWARE_PASSKEY: z.enum(['on', 'off']).optional(),
    CLOUDFLARE_API_BASE_URL: OriginSchema.optional(),
    LOGIN_ROTATION_PERIOD_SECONDS: z
      .string()
      .regex(/^[1-9][0-9]{0,7}$/, 'a period from 1 second')
      .transform(seconds => Number(seconds) * 1000)
      .optional(),
    /**
     * Who may mint a `/v1` Sandbox API personal access token, comma separated: account ids,
     * organization ids, or `*`. Absent or empty keeps the `/v1` sandbox credentials off, so no
     * direct UTS or CLI mint can hand out sandbox access before the Worker serves it.
     */
    SANDBOX_V1_ENABLED_IDS: z
      .string()
      .transform(value => value.trim())
      .optional(),
  })
  .refine(
    vars => (vars.UTS_ENVIRONMENT === 'development') === (vars.DO_JURISDICTION === 'none'),
    'production pins Durable Objects to the eu jurisdiction; only development runs unscoped'
  )
  .refine(
    vars =>
      vars.UTS_ENVIRONMENT === 'development' || vars.UTS_EXTENSION_REDIRECT_URIS === undefined,
    'only development may enroll browser extension redirects'
  )
  .refine(
    vars => vars.UTS_ENVIRONMENT === 'development' || vars.PAT_LOOKUP_CONNECTIONS !== undefined,
    'production sets PAT_LOOKUP_CONNECTIONS, the PAT lookup config connection limit'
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
    'only development names its manager; production uses Infisical Cloud'
  )
  .refine(
    vars =>
      vars.UTS_ENVIRONMENT === 'development' ||
      (vars.CLOUDFLARE_API_BASE_URL === undefined &&
        vars.LOGIN_ROTATION_PERIOD_SECONDS === undefined),
    'only development names a Cloudflare API stand-in or a rotation period'
  );

/** Design 3: at most 100 PAT lookups in flight per mint isolate. */
export const MAX_PAT_LOOKUPS_IN_FLIGHT = 100;

/**
 * The WebAuthn relying party of the sign-in pages (design 5.14). `rpId` is the host whose passkeys
 * users hold: the app host in production, the issuer host in development; `origins` are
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
  /** Serves the MCP organization pending-interactions scopes; absent keeps them unserved. */
  mcpOrgPendingInteractions?: true;
  /** Serves the mobile organization pending-interactions scope; absent keeps it unserved. */
  mobileOrgPendingInteractions?: true;
  /** Personal-grant domain-SSO handling; absent means `observe` (log only, never refuse). */
  personalDomainSsoMode?: 'observe' | 'enforce';
  /** Admits mirror imports through the bulk writer; absent keeps the on-demand writer. */
  accountImportBulkReceiver?: true;
  /** Enforces the synced SSO domain policy at the account import boundary. */
  accountImportSsoPolicy?: true;
  /** Production's one admitted app user id; absent refuses every id there. */
  accountImportCanaryId?: string;
  /**
   * The platform-admin staff accounts the staff-only routes (emergency key removal and
   * credential-recovery clear) and staff-only scope mints admit; absent refuses all.
   */
  staffAccountIds?: ReadonlySet<string>;
  /**
   * Emits an SSO sign-in's `sso_org` claim on interactive access tokens. Absent keeps it off, so
   * the deploy order cannot hand an older verifier a claim it refuses.
   */
  emitSsoOrgClaim?: true;
  /**
   * Refuses a first-party DPoP proof without a server nonce (src/oauth/dpop-nonce.ts). Absent
   * issues nonces where the key is readable and checks only the nonces proofs carry.
   */
  dpopNonceStrict?: true;
  /** Emits `cnf.jkt` and `token_type: 'DPoP'` on access tokens minted with a verified DPoP proof. */
  bindDpopAccessTokens?: true;
  /**
   * Admits only device-bound passkeys to every passkey step-up (src/signin/passkey/hardware.ts).
   * Absent admits every passkey of the account, synced or not.
   */
  stepUpRequireHardwarePasskey?: true;
  /** Who may mint a `/v1` sandbox PAT; absent or empty admits nobody. */
  sandboxV1EnabledIds?: SandboxV1Allowlist;
  patLookupConnections?: number;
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
  DO_JURISDICTION: string;
  /** Exact browser-owned callbacks from the installed local proof extensions. */
  UTS_EXTENSION_REDIRECT_URIS?: string;
  /** Required in production (`EnvVarsSchema`). */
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
  /** `on` emits the `sso_org` access-token claim; absent or `off` keeps it out. */
  UTS_EMIT_SSO_ORG_CLAIM?: string;
  /** `strict` refuses a DPoP proof without a server nonce; absent or `expand` admits it. */
  UTS_DPOP_NONCE_MODE?: string;
  /** `on` emits `cnf.jkt` + `token_type: 'DPoP'` on DPoP-minted access tokens; absent or `off` emits Bearer. */
  UTS_BIND_DPOP_ACCESS_TOKENS?: string;
  /** `on` admits only device-bound passkeys to a step-up; absent or `off` admits every passkey. */
  UTS_STEP_UP_REQUIRE_HARDWARE_PASSKEY?: string;
  /** `on` admits the MCP organization pending-interactions scopes; absent keeps them unserved. */
  UTS_MCP_ORG_PENDING_INTERACTIONS_MODE?: string;
  /** `on` admits the mobile organization pending-interactions scope; absent keeps it unserved. */
  UTS_MOBILE_ORG_PENDING_INTERACTIONS_MODE?: string;
  /** `observe` (default) logs personal domain-SSO mismatches only; `enforce` refuses them. */
  UTS_PERSONAL_DOMAIN_SSO_MODE?: string;
  WEBHOOK_RUNTIME_ADMISSION?: WebhookRuntimeAdmissionBinding;
  STS?: SecretsEnv['STS'] & Partial<PrincipalMintBinding> & Partial<SecretCrudChallengeBinding>;
  /**
   * This Worker's per-workload `SecretsBroker` caller HMAC key (caller `uts`), held as its own
   * Worker secret. Required when calling the broker.
   */
  STS_BROKER_CALLER_HMAC_KEY?: string;
  /**
   * The DO RPC HMAC keys (`src/dos/rpc-auth.ts`) as plain Worker secrets. A valid direct value
   * wins over the STS bundle and needs no bundle read; a malformed direct value fails closed.
   * Absent until provisioned with `wrangler secret put`; the bundle then stays the source.
   */
  UTS_DO_RPC_HMAC_KEY?: string;
  UTS_DO_RPC_HMAC_KEY_PREVIOUS?: string;
  /** Dedicated direct Worker secrets for calls from uts-feed, never read from the STS bundle. */
  UTS_FEED_RPC_HMAC_KEY?: string;
  UTS_FEED_RPC_HMAC_KEY_PREVIOUS?: string;
  STS_ISSUER?: string;
  STS_URL?: string;
  UTS_ACCOUNT_IMPORT_BULK_RECEIVER?: string;
  UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS?: string;
  /** `on` enforces the synced SSO domain policy at the account import boundary. */
  UTS_ACCOUNT_IMPORT_SSO_POLICY_MODE?: string;
  /**
   * Exact production registration pairs with approved owned-account evidence, inline JSON or the
   * `bundled:production` selector derived from `import-continuity-evidence.json`. Unset disables
   * continuity.
   */
  UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS?: string;
  /**
   * Digests of the reviewed registration evidence for the registrations this Worker serves, inline
   * JSON or `bundled:production`.
   */
  UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS?: string;
  /**
   * The one app user id the production account read and import admit.
   * This is the same `UTS_ACCOUNT_IMPORT_CANARY_ID` Web uses.
   */
  UTS_ACCOUNT_IMPORT_CANARY_ID?: string;
  /** Development only: origin of a stand-in Cloudflare API for the local end-to-end run. */
  CLOUDFLARE_API_BASE_URL?: string;
  /** Development only: the rotation period in seconds. */
  LOGIN_ROTATION_PERIOD_SECONDS?: string;
  /**
   * The identity store's primary Hyperdrive config, bound once the environment's identity store is
   * provisioned. `identityStoreBinding` (src/grants/binding.ts) is the shared reader; some modules
   * also read `env.IDENTITY_STORE` directly.
   */
  IDENTITY_STORE?: Hyperdrive;
  /** Dedicated primary Hyperdrive for the account-import route. Never falls back to IDENTITY_STORE. */
  IDENTITY_STORE_IMPORT?: Hyperdrive;
  /**
   * The identity store's operator Hyperdrive config (logins `uts_kid_revoker_a`/`_b` inheriting
   * the `uts_kid_revoker` capability role of 0048 — never `uts_owner`, which is NOLOGIN), bound once the
   * environment provisions it; it serves the emergency signing-key revocation write
   * (`uts.revoke_signing_key`) and credential-recovery quarantine clear
   * (`uts.clear_credential_recovery`) (design 5.7), and never falls back to IDENTITY_STORE.
   * `operatorStoreBinding` (src/grants/binding.ts) is the only reader; both staff routes fail
   * closed while it is absent.
   */
  IDENTITY_STORE_OPERATOR?: Hyperdrive;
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
   * The public keys of the web BFF `kilo-web` (`KiloWebClientJwksSchema`): one or two Ed25519 or P-384
   * JWKs as JSON. `kilo-web` is served only where it is set (src/bff/client-auth.ts).
   */
  KILO_WEB_CLIENT_JWKS?: string;
  /**
   * Trusted client attesters (src/attest/client-attestation.ts): a JSON object from each attester
   * `iss` to its public JWKS. Unset or invalid keeps `attest_jwt_client_auth` off.
   */
  UTS_CLIENT_ATTESTERS?: string;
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
  /**
   * The trusted OpenID Shared Signals transmitters (src/ssf/config.ts): a JSON array of
   * `{ issuer, provider, workosConnectionId? }`, where a `workos` transmitter must name its
   * `workosConnectionId` and no other may. Absent, empty or malformed keeps the SSF receiver off.
   */
  SSF_TRANSMITTERS?: string;
} & SignInEnv &
  AttestEnv &
  SecretsEnv;

const configByEnv = new WeakMap<object, UtsConfig>();

/** Validates the plain configuration once per environment binding object. */
export function readConfig(env: Env): UtsConfig {
  const held = configByEnv.get(env);
  if (held !== undefined) return held;
  const vars = EnvVarsSchema.parse(env);
  const config: UtsConfig = {
    ...(vars.PAT_LOOKUP_CONNECTIONS === undefined
      ? {}
      : { patLookupConnections: vars.PAT_LOOKUP_CONNECTIONS }),
    environment: vars.UTS_ENVIRONMENT,
    endpoints: UTS_ENDPOINTS[vars.UTS_ENVIRONMENT],
    jurisdiction: vars.DO_JURISDICTION,
    relyingParty: {
      rpId: vars.WEBAUTHN_RP_ID,
      origins: vars.WEBAUTHN_ORIGINS,
      androidOrigins: vars.WEBAUTHN_ANDROID_ORIGINS ?? [],
    },
    ...(vars.UTS_EXTENSION_REDIRECT_URIS === undefined
      ? {}
      : { extensionRedirectUris: vars.UTS_EXTENSION_REDIRECT_URIS }),
    ...(vars.UTS_MCP_ORG_PENDING_INTERACTIONS_MODE === 'on'
      ? { mcpOrgPendingInteractions: true as const }
      : {}),
    ...(vars.UTS_MOBILE_ORG_PENDING_INTERACTIONS_MODE === 'on'
      ? { mobileOrgPendingInteractions: true as const }
      : {}),
    personalDomainSsoMode: vars.UTS_PERSONAL_DOMAIN_SSO_MODE ?? 'observe',
    ...(vars.UTS_ACCOUNT_IMPORT_BULK_RECEIVER === 'on'
      ? { accountImportBulkReceiver: true as const }
      : {}),
    ...(vars.UTS_ACCOUNT_IMPORT_SSO_POLICY_MODE === 'on'
      ? { accountImportSsoPolicy: true as const }
      : {}),
    ...(vars.UTS_ACCOUNT_IMPORT_CANARY_ID === undefined
      ? {}
      : { accountImportCanaryId: vars.UTS_ACCOUNT_IMPORT_CANARY_ID }),
    staffAccountIds: new Set(vars.UTS_STAFF_ACCOUNT_IDS ?? []),
    ...(vars.UTS_EMIT_SSO_ORG_CLAIM === 'on' ? { emitSsoOrgClaim: true as const } : {}),
    ...(vars.UTS_DPOP_NONCE_MODE === 'strict' ? { dpopNonceStrict: true as const } : {}),
    ...(vars.UTS_BIND_DPOP_ACCESS_TOKENS === 'on' ? { bindDpopAccessTokens: true as const } : {}),
    ...(vars.UTS_STEP_UP_REQUIRE_HARDWARE_PASSKEY === 'on'
      ? { stepUpRequireHardwarePasskey: true as const }
      : {}),
    sandboxV1EnabledIds: readSandboxV1Allowlist(vars.SANDBOX_V1_ENABLED_IDS),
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
  configByEnv.set(env, config);
  return config;
}

/**
 * The per-isolate cap on PAT lookups in flight (design 3): min(100, 3 × `PAT_LOOKUP_CONNECTIONS`),
 * so one isolate never queues more than 3 lookups per PAT config connection. Development without
 * the var uses 100.
 */
export function patLookupsInFlight(config: UtsConfig): number {
  const connections = config.patLookupConnections;
  return connections === undefined
    ? MAX_PAT_LOOKUPS_IN_FLIGHT
    : Math.min(MAX_PAT_LOOKUPS_IN_FLIGHT, 3 * connections);
}
