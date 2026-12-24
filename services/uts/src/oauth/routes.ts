import {
  UTS_APPS_PAGE_PATH,
  UTS_AUTHORIZE_PATH,
  UTS_CHALLENGE_PATH,
  UTS_DEVICE_AUTHORIZATION_PATH,
  UTS_DEVICE_DECISION_PATH,
  UTS_DEVICE_SIGN_OUT_PATH,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_END_SESSION_PATH,
  UTS_INTROSPECT_PATH,
  UTS_PAR_PATH,
  UTS_REGISTRATION_PATH,
  UTS_PASSKEY_OPTIONS_PATH,
  UTS_PASSKEY_STEP_UP_PATH,
  UTS_PASSKEY_VERIFY_PATH,
  UTS_PASSKEYS_PAGE_PATH,
  UTS_REVOKE_PATH,
  UTS_SECRET_CRUD_CONFIRM_FINISH_PATH,
  UTS_SECRET_CRUD_CONFIRM_PATH,
  UTS_SECRET_CRUD_CONFIRM_START_PATH,
  UTS_SIGNED_IN_PATH,
  UTS_SWITCH_ACCOUNT_PATH,
  UTS_TOKEN_PATH,
  UTS_TICKETS_PATH,
} from '@kilocode/uts-contracts';
import { brokerProofFromEnv } from '@kilocode/sts-contracts';
import type { AccessTokenKeys } from '../account/bearer';
import { shardAccessTokenKeys } from '../signer-keys';
import { type AttestationService, attestationService } from '../attest/gate';
import { attestationAccess } from '../attest/store';
import { handleAttestationChallenge } from '../attest/challenge';
import { type ClientAttesters, clientAttesters } from '../attest/client-attestation';
import { webClientKeys } from '../bff/client-auth';
import type { WebClientDeps } from '../bff/deps';
import { browserSessionWindows } from '../bff/limits';
import { handleBrowserSessionRequest, isBrowserSessionPath } from '../bff/routes';
import { webSessionAccess } from '../bff/store';
import { handleWebClientToken } from '../bff/token';
import type { Env, UtsConfig } from '../env';
import type { ExchangeService } from '../exchange/endpoint';
import { newExchangeWindows } from '../exchange/limits';
import { grantsAccess, identityStoreBinding } from '../grants/binding';
import type { GrantsAccess } from '../grants/store';
import { createIdentityStoreSession, withIdentityStore } from '../db/client';
import { handleHomeWidgetExchange } from '../home-widget/exchange';
import {
  handleClientCredentialsGrant,
  handleIdJagGrant,
  handleWorkloadOidcGrant,
  serviceAccountStatus,
  type WorkloadOidcStoreAccess,
} from '../oidc-exchange/http-handler';
import type { MintOptions } from '../http';
import { delegationPepper, runtimeDelegations } from '../exchange/delegations';
import { type FeedPublish, feedPublisher } from '../revocation/publish';
import type { UtsSecrets } from '../secrets';
import type { ScopeRegistry } from '../scopes/policy';
import { resolvePersonalDomainSsoMode } from '../grants/personal-domain-sso-mode';
import type { SignInDeps } from '../signin/deps';
import type { SignInAccess } from '../signin/store';
import { type DeviceDeps, handleDeviceAuthorization } from '../signin/device/authorization';
import { deviceCodeGrant } from '../signin/device/grant';
import { DEVICE_FLOW_PARAM, isDeviceFlow, newContinuation } from '../signin/device/continuation';
import { normalizeUserCode, userCodeSecret } from '../signin/device/user-code';
import {
  handleDeviceDecision,
  handleDevicePage,
  handleDeviceSignOut,
} from '../signin/device/verification';
import { emailSignIn, platformFetch } from '../signin/email/delivery';
import { turnstileCheck } from '../signin/email/turnstile';
import { handleEmailRequest } from '../signin/email/routes';
import { type SignInMethods, signInChoices } from '../signin/flows';
import { signInLinker, signInResolver, signUpCreator } from '../signin/lazy-import';
import { requestSession, signInHandoff } from '../signin/handoff';
import { anonymousWriteRetryAfter } from '../signin/limits';
import { handleNativeSignInRequest } from '../signin/native/routes';
import {
  appProfileHref,
  messagePage,
  passkeysPage,
  signInPage,
  unavailablePage,
} from '../signin/pages';
import { handlePasskeyOptions, handlePasskeyVerify } from '../signin/passkey/ceremonies';
import { handlePasskeyStepUpPage } from '../signin/passkey-step-up';
import { handleSwitchAccount } from '../signin/switch-account';
import {
  handleSecretCrudConfirmFinish,
  secretCrudChallengeLookup,
  handleSecretCrudConfirmPage,
  handleSecretCrudConfirmStart,
} from '../signin/secret-crud-confirm';
import { logMisconfigured, signInConfigFor } from '../signin/providers/config';
import { ssoConnectionOf, ssoDispatchOf } from '../signin/providers/flow-store';
import { handleProviderRequest } from '../signin/providers/routes';
import { providerSignInAccess } from '../signin/providers/store';
import { handleSsoRequest } from '../signin/sso/routes';
import { signupJa4Access } from '../signin/signup/ja4';
import { handleSignUpRequest } from '../signin/signup/routes';
import { signInAccess } from '../signin/store';
import { type TicketDeps, handleTicketIssue } from '../tickets/routes';
import { ticketAccess } from '../tickets/store';
import {
  type ThirdPartyClients,
  type ThirdPartyClientsDeps,
  thirdPartyClients,
} from '../third-party/clients';
import { clientRegistrationBudget, handleClientRegistration } from '../third-party/register';
import { consentStep, handleAppsPage } from '../third-party/consent';
import { clientMetadataFetchBudget } from '../third-party/metadata';
import { type ThirdPartyAccess, thirdPartyAccess } from '../third-party/store';
import { memoizeOrgsDirectory, memoizeSsoAuthority } from '../sso-authority/cache';
import { ssoAuthorityForConnection, type AuthorityPorts } from '../sso-authority/ports';
import {
  stsOrgsDirectory,
  stsServiceAccountCreator,
  stsSignInOrgAdmission,
  stsSsoAuthority,
} from '../sso-authority/sts';
import {
  type IdTokenSignerAccess,
  type LogoutTokenSignerAccess,
  type SignWithIdTokenAccess,
  type SignerAccess,
  idTokenSignerAccess,
  logoutTokenSignerAccess,
  signerAccess,
  signerWithIdTokenAccess,
} from '../token/mint';
import {
  securityPrincipalResolver,
  workGrantLinkValidator,
} from '../workflow-grants/security-principal';
import { workSources } from '../workflow-grants/work-source-store';
import { classifyFailure, temporarilyUnavailable } from './errors';
import { type AuthorizationHandoff, handleAuthorize } from './authorize';
import {
  type BackchannelLogoutKickDeps,
  type BackchannelLogoutOutboxAccess,
  backchannelLogoutOutboxAccess,
} from './backchannel-logout-outbox';
import { handleEndSession } from './end-session';
import { handleIntrospect } from './introspect';
import { handlePushedAuthorization } from './par';
import type { SealKey } from './pushed-request';
import { handleRevoke } from './revoke';
import { type DeviceCodeGrant, handleToken } from './token-endpoint';
import {
  type DpopNonceRead,
  type DpopNonceState,
  readDpopNonce,
  withDpopNonce,
} from './dpop-nonce';
import { type TokenRefusals, tokenRefusalWriter } from './refusals';

/**
 * The RFC 8628 device grant: its token-endpoint hook and its pages where the user-code secret is
 * set (`served`). Where the secret is unset (`off`) or malformed (`misconfigured`) the grant is not
 * served and every other route works as before; where STS gave no usable bundle (`unavailable`)
 * its routes answer a retryable 503.
 */
export type DeviceService =
  | { status: 'served'; grant: DeviceCodeGrant; pages: DeviceDeps }
  | { status: 'off' | 'misconfigured' | 'unavailable' };

type ServedDevice = Extract<DeviceService, { status: 'served' }>;

/**
 * What reads the runtime secrets (src/secrets.ts): the sign-in methods and the pages that list
 * them, the device grant and the attestation of `kilo-mobile`.
 */
export type SecretDeps = {
  handoff: AuthorizationHandoff;
  device: DeviceService;
  signIn: SignInDeps;
  /** Device attestation of `kilo-mobile` (src/attest/gate.ts). */
  attestation: AttestationService;
};

/**
 * What an OAuth or sign-in request needs; the runtime tests pass their own stores, `scopes` and
 * `publish`.
 */
export type OAuthDeps = {
  config: UtsConfig;
  /** The memoized live authority and organization ports every org-bound statement reads. */
  ports: AuthorityPorts;
  grants: GrantsAccess;
  /** The denied rows of refused grants (`src/oauth/refusals.ts`). */
  refusals: TokenRefusals;
  sign: SignerAccess;
  /**
   * Signs an OIDC ID Token with the grant's signer object. Absent only in a test that wires no
   * signer for it: an OIDC code exchange then fails closed.
   */
  signIdToken?: IdTokenSignerAccess;
  /** Signs the access tokens and OIDC ID token of an authorization_code exchange in one RPC. */
  signWithIdToken?: SignWithIdTokenAccess;
  /** Signs OIDC Back-Channel Logout Tokens (`logout+jwt`) on session end. */
  signLogoutToken?: LogoutTokenSignerAccess;
  /** Durable outbox access for immediate post-logout delivery kicks. */
  backchannelOutbox?: BackchannelLogoutOutboxAccess;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** The signer key set, which checks the `id_token_hint` of `/logout` (src/oauth/end-session). */
  signerKeys: AccessTokenKeys;
  /** The scope registry the endpoints enforce: `UTS_SCOPE_REGISTRY` in every deployed Worker. */
  scopes: ScopeRegistry;
  recordMintCompletion?: MintOptions['recordMintCompletion'];
  /** Writes a committed statement's feed entries to the feed objects (src/revocation/publish.ts). */
  publish: FeedPublish;
  tickets: TicketDeps;
  /** The web BFF `kilo-web`: its token grants and the browser-session API (src/bff/). */
  web: WebClientDeps;
  /** The trusted attesters of `UTS_CLIENT_ATTESTERS` (src/attest/client-attestation.ts). */
  clientAttesters?: () => ClientAttesters;
  /** Third-party clients by their Client ID Metadata Document (src/third-party/clients.ts). */
  clients: ThirdPartyClients;
  /** The consents of the apps page (src/third-party/consent.ts). */
  thirdParty: ThirdPartyAccess;
  /** The RFC 8693 broker exchange; null until an STS token verifier is wired. */
  exchange: ExchangeService | null;
  /** Optional identity-store access for Workload OIDC token exchange. */
  workloadOidc?: WorkloadOidcStoreAccess;
  /**
   * The secret-reading deps, built on first use in the request, so the refresh, revocation,
   * introspection, ticket and browser-session routes never wait for STS.
   */
  secretDeps: () => Promise<SecretDeps>;
  /**
   * The DPoP server-nonce handling of `/token`, `/introspect` and `/tickets`, read on first use in
   * the request (src/oauth/dpop-nonce.ts). Absent in a test that wires none: nonces are off.
   */
  dpopNonce?: DpopNonceRead;
  /**
   * The sign-in store alone, for the passkey-options route, which reads the secret-built
   * sign-in methods only for the device step-up's `no_passkey` answer and so loads them lazily.
   */
  signInStore: SignInAccess;
  /**
   * Runs a POST /token grant handler in the request's identity-store reuse scope so consecutive
   * statements share one pg.Client. Absent for standalone callers.
   */
  withStoreScope?: <Result>(work: () => Promise<Result>) => Promise<Result>;
  /** Ends the request's held identity-store connection before an external HTTP or DO RPC call. */
  releaseStore?: () => void;
};

/** The OAuth endpoints are served only where the identity store is bound. */
export type OAuthService = { kind: 'unprovisioned' } | { kind: 'ready'; deps: OAuthDeps };

/**
 * Turns the sign-in pages' hand-off into the one the authorization endpoint uses. The deployed
 * entry uses it as is; only the development entry wraps it (src/dev.ts).
 */
export type HandoffChoice = (signInPages: AuthorizationHandoff) => AuthorizationHandoff;

/**
 * Per isolate: the client ids whose metadata fetch failed in the last minute
 * (src/third-party/clients.ts) and the broker exchange's rate windows (src/exchange/limits.ts).
 */
const metadataFailures: ThirdPartyClientsDeps['failures'] = new Map();
const metadataBudget = clientMetadataFetchBudget();
const registrationBudget = clientRegistrationBudget();
const exchangeWindows = newExchangeWindows();

/** Per isolate: the denied-row times of refused token grants (src/oauth/refusals.ts). */
const tokenRefusalWindows = new Map<string, number>();

/**
 * `options.signer` null uses the grant's signer object; only the development entry passes another
 * one, to show a signing failure in the local end-to-end run (src/dev.ts). `options.scopes` is the
 * scope registry (`utsScopeEntry`) in every deployed entry; the development entry adds its fixture
 * scopes. `options.recordingMailer` is the development entry's mail port; every other entry
 * passes null, so the email sign-in is offered only where the mail settings are on
 * (src/signin/email/delivery.ts). `options.stsCallers` verifies the broker exchange's STS tokens:
 * `@kilocode/verify` in the deployed entry; null only in a development run without a stand-in STS,
 * where the exchange is not offered. `secrets` is the request's one secrets read (`requestSecrets`).
 */
export function oauthService(
  env: Env,
  ctx: ExecutionContext,
  config: UtsConfig,
  options: MintOptions,
  secrets: () => Promise<UtsSecrets>
): OAuthService {
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return binding;
  const session = createIdentityStoreSession(binding.connectionString, ctx);
  const scopes = options.scopes;
  const signer = options.signer ?? signerAccess(env, config, ctx);
  // The live organization authority and list, read from Web under this environment's STS scopes.
  // The hint paths take a memoized answer; the paths that show, confirm, start or complete a
  // WorkOS flow read `liveSso` so a change on Web's side is observed at once.
  const liveSso =
    options.ssoAuthority ??
    stsSsoAuthority(env.STS, config, ctx, () => brokerProofFromEnv(env, 'uts', config.environment));
  // Every authorization decision reads this memo, so a failed read is the answer: no stale
  // authority serves a mint, refresh, exchange, ticket or consent.
  const sso = memoizeSsoAuthority(liveSso);
  const freshOrgs =
    options.orgsDirectory ??
    stsOrgsDirectory(env.STS, config, ctx, () =>
      brokerProofFromEnv(env, 'uts', config.environment)
    );
  const orgs = memoizeOrgsDirectory(freshOrgs);
  const ports: AuthorityPorts = { orgs, sso };
  const thirdParty = thirdPartyAccess(binding.connectionString, ctx, freshOrgs, sso, session);
  const personalDomainSsoMode = resolvePersonalDomainSsoMode(config.personalDomainSsoMode);
  const signInOptions = {
    freshSso: liveSso,
    freshOrgs,
    personalDomainSsoMode,
  };
  const signInStore = signInAccess(binding.connectionString, ctx, sso, signInOptions, session);
  const methodStore = providerSignInAccess(
    binding.connectionString,
    ctx,
    sso,
    {
      freshSso: liveSso,
      orgs: freshOrgs,
      ...(options.orgsDirectory === undefined
        ? {
            signInOrgAdmission: stsSignInOrgAdmission(env.STS, config, ctx, () =>
              brokerProofFromEnv(env, 'uts', config.environment)
            ),
          }
        : {}),
    },
    session
  );

  const signupJa4 = signupJa4Access(binding.connectionString, ctx, session);
  const handoff = options.authorizationHandoff;
  const publish = feedPublisher(env, config, ctx);
  const buildSecretDeps = async (): Promise<SecretDeps> => {
    const read = await secrets();
    const settings = signInConfigFor(env, read, config);
    const geoHashKey = read.status === 'read' ? read.values.CLIENT_GEO_HASH_KEY : undefined;
    const resolve = signInResolver(env.STS, config, ctx, () =>
      brokerProofFromEnv(env, 'uts', config.environment)
    );
    const create = signUpCreator(env.STS, config, ctx, () =>
      brokerProofFromEnv(env, 'uts', config.environment)
    );
    const link = signInLinker(env.STS, config, ctx, () =>
      brokerProofFromEnv(env, 'uts', config.environment)
    );
    const signIn: SignInDeps = {
      config,
      signIn: signInStore,
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
      secretCrudChallenge: secretCrudChallengeLookup(env.STS, () =>
        brokerProofFromEnv(env, 'uts', config.environment)
      ),
      methods: {
        config,
        settings,
        store: methodStore,
        background: work => ctx.waitUntil(session.track(work)),
        signupJa4,
        resolve,
        create,
        link,
        // A live read, bounded to one authority call and no database connection: the device
        // approval page asks it only where it will offer the SSO recovery.
        ssoStartAvailable: async domain => (await ssoConnectionOf(liveSso, domain)) !== undefined,
        ssoDispatchOf: domain => ssoDispatchOf(sso, domain),
        ssoAuthorityOf: connectionId => ssoAuthorityForConnection(liveSso, connectionId),
        ...(geoHashKey === undefined ? {} : { clientGeoHashKey: geoHashKey }),
        ...(settings.mail.status === 'on'
          ? {
              turnstile: turnstileCheck(
                settings.mail.turnstile,
                new URL(config.endpoints.issuer).hostname,
                platformFetch
              ),
            }
          : {}),
        ...(settings.emailHashKey.status === 'on'
          ? { emailHashKey: settings.emailHashKey.hashKey }
          : {}),
        email: emailSignIn(
          settings,
          config.endpoints.issuer,
          options.recordingMailer,
          platformFetch
        ),
      },
    };
    const secret = userCodeSecret(read);
    const createServiceAccount =
      env.STS !== undefined
        ? stsServiceAccountCreator(env.STS, config, ctx, () =>
            brokerProofFromEnv(env, 'uts', config.environment)
          )
        : undefined;
    const signInPages = signInHandoff(
      signIn,
      consentStep(
        {
          config,
          thirdParty,
          scopes,
          orgs: ports.orgs,
          ...(createServiceAccount === undefined ? {} : { createServiceAccount }),
        },
        signIn.methods
      )
    );
    return {
      signIn,
      handoff: handoff === null ? signInPages : handoff(signInPages),
      device:
        secret.status === 'on'
          ? {
              status: 'served',
              grant: deviceCodeGrant(service.deps, signInStore, service.deps.clients),
              pages: {
                ...signIn,
                userCodeSecret: secret.secret,
                scopes,
                thirdParty: { clients: service.deps.clients, store: thirdParty },
                grants: service.deps.grants,
                clientAttesters: service.deps.clientAttesters,
                dpopNonce: service.deps.dpopNonce,
              },
            }
          : { status: secret.status },
      attestation: attestationService(
        env,
        read,
        config,
        attestationAccess(binding.connectionString, ctx, session)
      ),
    };
  };
  let secretDeps: Promise<SecretDeps> | null = null;
  let dpopNonceState: Promise<DpopNonceState> | null = null;
  const dpopNonce: DpopNonceRead = () => {
    dpopNonceState ??= readDpopNonce(env, config);
    return dpopNonceState;
  };
  const grantOptions = { personalDomainSsoMode };
  const service: Extract<OAuthService, { kind: 'ready' }> = {
    kind: 'ready',
    deps: {
      config,
      ports,
      withStoreScope: work => session.scope(work),
      releaseStore: () => session.release(),
      grants: grantsAccess(binding.connectionString, ctx, ports, grantOptions, session),
      refusals: {
        write: tokenRefusalWriter(session.access),
        background: work => ctx.waitUntil(session.track(work)),
        windows: tokenRefusalWindows,
        now: Date.now,
      },
      sign: signer,
      signIdToken: idTokenSignerAccess(env, config, ctx),
      ...(options.signer === null
        ? { signWithIdToken: signerWithIdTokenAccess(env, config, ctx) }
        : {}),
      signLogoutToken: logoutTokenSignerAccess(env, config, ctx),
      backchannelOutbox: backchannelLogoutOutboxAccess(binding.connectionString, ctx),
      waitUntil: promise => ctx.waitUntil(promise),
      signerKeys: shardAccessTokenKeys(env, config),
      scopes,
      publish,
      workloadOidc: work => withIdentityStore(binding.connectionString, ctx, work),
      tickets: {
        config,
        tickets: ticketAccess(binding.connectionString, ctx, ports, personalDomainSsoMode),
        dpopNonce,
      },
      clientAttesters: () => clientAttesters(env),
      web: {
        config,
        keys: () => webClientKeys(env),
        sessions: webSessionAccess(binding.connectionString, ctx, ports, {
          personalDomainSsoMode,
        }),
        sign: signer,
        scopes,
        publish,
        windows: browserSessionWindows,
        now: Date.now,
        // Only `method-add` reads it, so every other browser-session call never waits for STS.
        sealKey: async () => sealKeyOf((await service.deps.secretDeps()).signIn.methods),
      },
      clients: thirdPartyClients({
        store: thirdParty,
        fetcher: options.metadataFetcher,
        now: Date.now,
        failures: metadataFailures,
        budget: metadataBudget,
        fetchRetryAfter: address => anonymousWriteRetryAfter(address, 'client_metadata_fetch'),
        publish,
        releaseStore: () => session.release(),
      }),
      thirdParty,
      exchange:
        options.stsCallers === null
          ? null
          : {
              callers: options.stsCallers,
              keys: shardAccessTokenKeys(env, config, {
                freshMs: 5 * 60_000,
                recheckMs: 10_000,
                failureHoldMs: 60 * 60_000,
              }),
              windows: exchangeWindows,
              now: Date.now,
              get work() {
                return {
                  store: workSources(binding.connectionString, ctx, ports, {
                    personalDomainSsoMode,
                  }),
                  resolvePrincipal: securityPrincipalResolver(env.STS, config, ctx, () =>
                    brokerProofFromEnv(env, 'uts', config.environment)
                  ),
                  validateLink: workGrantLinkValidator(env.STS, config, ctx, () =>
                    brokerProofFromEnv(env, 'uts', config.environment)
                  ),
                };
              },
              runtime: {
                store: runtimeDelegations(binding.connectionString, ctx, ports, {
                  personalDomainSsoMode,
                }),
                pepper: (id: string) => delegationPepper(secrets, id),
                publish,
              },
            },
      secretDeps: () => {
        secretDeps ??= buildSecretDeps();
        return secretDeps;
      },
      dpopNonce,
      signInStore,
    },
  };
  if (options.recordMintCompletion !== undefined) {
    service.deps.recordMintCompletion = options.recordMintCompletion;
  }
  return service;
}

/** A read-only page's answer to any other method, before any session is read or renewed. */
function pageMethodNotAllowed(path: string): Response {
  const response = messagePage('Sign in to Kilo', 'This page takes GET.', 405, path);
  response.headers.set('Allow', 'GET, HEAD');
  return response;
}

/** GET /signin/passkeys: the add-a-passkey page for a signed-in user, else the sign-in page. */
async function handlePasskeysPage(request: Request, deps: SignInDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return pageMethodNotAllowed(UTS_PASSKEYS_PAGE_PATH);
  }
  try {
    const session = await requestSession(request, deps);
    if (session === null) {
      return signInPage(signInChoices(deps.methods, request, UTS_PASSKEYS_PAGE_PATH));
    }
    const { rpId } = deps.config.relyingParty;
    const signal = await deps.signIn(store => store.readPasskeySignal(session.accountId, rpId));
    return passkeysPage(rpId, appProfileHref(deps.config.environment), signal);
  } catch (error) {
    return unavailablePage(
      classifyFailure(error, 'passkeys_page') === 'retryable',
      UTS_PASSKEYS_PAGE_PATH
    );
  }
}

/** GET /signin/done: where a sign-in without another destination lands. */
async function handleSignedInPage(request: Request, deps: SignInDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return pageMethodNotAllowed(UTS_SIGNED_IN_PATH);
  }
  try {
    return (await requestSession(request, deps)) === null
      ? signInPage(signInChoices(deps.methods, request, UTS_SIGNED_IN_PATH))
      : messagePage('Signed in', 'You are signed in to Kilo. You can close this page.', 200, null);
  } catch (error) {
    return unavailablePage(
      classifyFailure(error, 'signed_in_page') === 'retryable',
      UTS_SIGNED_IN_PATH
    );
  }
}

/**
 * The device grant for a device page, `unavailable` (the route answers 503), or null (the page is
 * not served). A malformed secret is logged once per request that reaches a device page, by name
 * only.
 */
function servedDevice(device: DeviceService): ServedDevice | 'unavailable' | null {
  if (device.status === 'misconfigured') logMisconfigured('device', ['DEVICE_USER_CODE_KEY']);
  if (device.status === 'unavailable') return 'unavailable';
  return device.status === 'served' ? device : null;
}

/**
 * The sign-in pages, their JSON calls, the provider, SSO and email routes, the authorization and
 * pushed authorization request endpoints and the device pages: the routes that read the runtime
 * secrets before they answer.
 */
function readsSecrets(pathname: string): boolean {
  return (
    pathname.startsWith('/signin/') ||
    pathname.startsWith('/confirm/') ||
    pathname === UTS_AUTHORIZE_PATH ||
    pathname === UTS_PAR_PATH ||
    pathname === UTS_DEVICE_AUTHORIZATION_PATH ||
    pathname === UTS_DEVICE_VERIFICATION_PATH ||
    pathname === UTS_DEVICE_DECISION_PATH ||
    pathname === UTS_DEVICE_SIGN_OUT_PATH
  );
}

export function isOAuthPath(pathname: string): boolean {
  return (
    pathname === UTS_TOKEN_PATH ||
    pathname === UTS_REVOKE_PATH ||
    pathname === UTS_INTROSPECT_PATH ||
    pathname === UTS_REGISTRATION_PATH ||
    pathname === UTS_CHALLENGE_PATH ||
    pathname === UTS_TICKETS_PATH ||
    pathname === UTS_END_SESSION_PATH ||
    isBrowserSessionPath(pathname) ||
    readsSecrets(pathname)
  );
}

/**
 * The server seal key of `/authorize`, `/par` and the `method-add` handoff: absent only where it
 * is not configured; while STS gave no usable bundle it is `unavailable`, and each answers a
 * retryable 503.
 */
function sealKeyOf(methods: SignInMethods): SealKey | undefined {
  if (methods.emailHashKey !== undefined) return { status: 'on', key: methods.emailHashKey };
  return methods.settings.emailHashKey.status === 'unavailable'
    ? { status: 'unavailable' }
    : undefined;
}

/** The response for an endpoint, or null when `pathname` names none that is served. */
export async function handleOAuthRequest(
  request: Request,
  pathname: string,
  deps: OAuthDeps
): Promise<Response | null> {
  const dpopEndpoint = await handleDpopEndpoint(request, pathname, deps);
  if (dpopEndpoint !== null) {
    // RFC 9449 section 8: every answer of a DPoP endpoint hands the client a fresh nonce.
    if (deps.dpopNonce === undefined) return dpopEndpoint;
    const nowSeconds = Math.floor(Date.now() / 1000);
    return await withDpopNonce(dpopEndpoint, await deps.dpopNonce(), nowSeconds);
  }
  return await handleOtherOAuthRequest(request, pathname, deps);
}

/** The endpoints that verify a first-party DPoP proof; null for any other path. */
async function handleDpopEndpoint(
  request: Request,
  pathname: string,
  deps: OAuthDeps
): Promise<Response | null> {
  switch (pathname) {
    case UTS_TOKEN_PATH:
      return await handleToken(request, {
        ...deps,
        deviceCodeGrant: async () => (await deps.secretDeps()).device,
        attestation: async () => (await deps.secretDeps()).attestation,
        webClient: (tokenRequest, grantType, params, authenticated) =>
          handleWebClientToken(tokenRequest, grantType, params, deps.web, authenticated),
        homeWidgetGrant: (tokenRequest, params) =>
          handleHomeWidgetExchange(tokenRequest, params, deps),
        ...(deps.workloadOidc
          ? {
              workloadOidcGrant: (tokenRequest, params) =>
                handleWorkloadOidcGrant(
                  tokenRequest,
                  params,
                  deps,
                  deps.workloadOidc as WorkloadOidcStoreAccess
                ),
              idJagGrant: (tokenRequest, params) =>
                handleIdJagGrant(
                  tokenRequest,
                  params,
                  deps,
                  deps.workloadOidc as WorkloadOidcStoreAccess
                ),
              clientCredentialsGrant: (tokenRequest, params) =>
                handleClientCredentialsGrant(
                  tokenRequest,
                  params,
                  deps,
                  deps.workloadOidc as WorkloadOidcStoreAccess
                ),
              workloadOidcExchange: {
                withStore: deps.workloadOidc as WorkloadOidcStoreAccess,
                isServiceAccountActive: serviceAccountStatus(deps),
              },
            }
          : {}),
      });
    case UTS_INTROSPECT_PATH:
      return await handleIntrospect(request, deps);
    case UTS_TICKETS_PATH:
      return await handleTicketIssue(request, deps.tickets);
    default:
      return null;
  }
}

async function handleOtherOAuthRequest(
  request: Request,
  pathname: string,
  deps: OAuthDeps
): Promise<Response | null> {
  if (pathname === UTS_REVOKE_PATH) return await handleRevoke(request, deps);
  if (pathname === UTS_CHALLENGE_PATH) {
    return await handleAttestationChallenge(request, {
      clientAttesters: deps.clientAttesters,
      dpopNonce: deps.dpopNonce,
    });
  }
  if (pathname === UTS_REGISTRATION_PATH) {
    return await handleClientRegistration(request, {
      store: deps.thirdParty,
      budget: registrationBudget,
    });
  }
  const backchannel: BackchannelLogoutKickDeps = {
    ...(deps.signLogoutToken !== undefined ? { signLogoutToken: deps.signLogoutToken } : {}),
    ...(deps.backchannelOutbox !== undefined ? { backchannelOutbox: deps.backchannelOutbox } : {}),
    ...(deps.waitUntil !== undefined ? { waitUntil: deps.waitUntil } : {}),
  };
  if (pathname === UTS_END_SESSION_PATH) {
    return await handleEndSession(request, {
      config: deps.config,
      keys: deps.signerKeys,
      clients: deps.clients,
      signInStore: deps.signInStore,
      publish: deps.publish,
      ...backchannel,
    });
  }
  if (!readsSecrets(pathname)) {
    return await handleBrowserSessionRequest(request, pathname, deps.web);
  }
  // A passkey-options request needs only the challenge store: its handler reads the sign-in
  // methods solely for a device step-up `no_passkey` recovery (src/signin/passkey/ceremonies.ts),
  // so the secret deps load only there.
  if (pathname === UTS_PASSKEY_OPTIONS_PATH) {
    return await handlePasskeyOptions(request, {
      config: deps.config,
      signIn: deps.signInStore,
      methods: () => deps.secretDeps().then(secret => secret.signIn.methods),
    });
  }
  const secret = await deps.secretDeps();
  const { signIn } = secret;
  const native = await handleNativeSignInRequest(request, pathname, {
    config: deps.config,
    grants: deps.grants,
    scopes: deps.scopes,
    signIn: signIn.signIn,
    methods: signIn.methods,
    attestation: secret.attestation,
    ...(signIn.withStoreScope === undefined ? {} : { withStoreScope: signIn.withStoreScope }),
    ...(signIn.releaseStore === undefined ? {} : { releaseStore: signIn.releaseStore }),
  });
  if (native !== null) return native;
  const signInMethod =
    (await handleProviderRequest(request, pathname, signIn.methods)) ??
    (await handleSsoRequest(request, pathname, signIn.methods)) ??
    (await handleEmailRequest(request, pathname, signIn.methods)) ??
    (await handleSignUpRequest(request, pathname, signIn.methods));
  if (signInMethod !== null) return signInMethod;
  const sealKey = sealKeyOf(signIn.methods);
  switch (pathname) {
    case UTS_SIGNED_IN_PATH:
      return await handleSignedInPage(request, signIn);
    case UTS_AUTHORIZE_PATH: {
      const authorize = () =>
        handleAuthorize(request, {
          ...deps,
          ...secret,
          ...(sealKey === undefined ? {} : { sealKey }),
        });
      // Only a GET may reuse the request's connection across the hand-off and issueCode phases:
      // a POST consent form makes outbound STS/Web calls (organization membership,
      // service-account creation, SSO starts) with no release hook, so it keeps dedicated
      // per-operation connections.
      return await (request.method === 'GET' && deps.withStoreScope !== undefined
        ? deps.withStoreScope(authorize)
        : authorize());
    }
    case UTS_PAR_PATH:
      return await handlePushedAuthorization(request, {
        ...deps,
        ...secret,
        ...(sealKey === undefined ? {} : { sealKey }),
      });
    case UTS_PASSKEY_VERIFY_PATH:
      return await handlePasskeyVerify(request, signIn);
    case UTS_PASSKEY_STEP_UP_PATH:
      return await handlePasskeyStepUpPage(request, signIn);
    case UTS_SWITCH_ACCOUNT_PATH:
      return await handleSwitchAccount(request, signIn, deps.publish, backchannel);
    case UTS_PASSKEYS_PAGE_PATH:
      return await handlePasskeysPage(request, signIn);
    case UTS_SECRET_CRUD_CONFIRM_PATH:
      return await handleSecretCrudConfirmPage(request, signIn);
    case UTS_SECRET_CRUD_CONFIRM_START_PATH:
      return await handleSecretCrudConfirmStart(request, signIn);
    case UTS_SECRET_CRUD_CONFIRM_FINISH_PATH:
      return await handleSecretCrudConfirmFinish(request, signIn);
    case UTS_APPS_PAGE_PATH:
      return await handleAppsPage(request, {
        config: deps.config,
        thirdParty: deps.thirdParty,
        scopes: deps.scopes,
        methods: signIn.methods,
        publish: deps.publish,
      });
    case UTS_DEVICE_AUTHORIZATION_PATH: {
      const device = servedDevice(secret.device);
      if (device === 'unavailable') return temporarilyUnavailable();
      return device === null ? null : await handleDeviceAuthorization(request, device.pages);
    }
    case UTS_DEVICE_VERIFICATION_PATH: {
      const device = servedDevice(secret.device);
      if (device === 'unavailable') {
        if (request.method === 'GET') {
          const url = new URL(request.url);
          const rawCode = url.searchParams.get('user_code');
          const withReferrer = (response: Response): Response => {
            if (rawCode !== null) response.headers.set('Referrer-Policy', 'no-referrer');
            return response;
          };
          // A legacy admitted `user_code` wins over a flow code, as on the healthy path: mint
          // its continuation (no secret needed) so the raw code never appears in the page, its
          // retry URL, or asset Referer headers.
          const site = request.headers.get('Sec-Fetch-Site');
          const normalized = rawCode === null ? null : normalizeUserCode(rawCode);
          if (normalized !== null && (site === 'none' || site === 'same-origin')) {
            const next = newContinuation(normalized);
            return new Response(null, {
              status: 303,
              headers: {
                Location: next.location,
                'Set-Cookie': next.cookie,
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
              },
            });
          }
          const flow = url.searchParams.get(DEVICE_FLOW_PARAM);
          if (flow !== null && isDeviceFlow(flow)) {
            return withReferrer(
              unavailablePage(true, `${UTS_DEVICE_VERIFICATION_PATH}?${DEVICE_FLOW_PARAM}=${flow}`)
            );
          }
          return withReferrer(unavailablePage(true, UTS_DEVICE_VERIFICATION_PATH));
        }
        return unavailablePage(true, UTS_DEVICE_VERIFICATION_PATH);
      }
      return device === null ? null : await handleDevicePage(request, device.pages);
    }
    case UTS_DEVICE_DECISION_PATH: {
      const device = servedDevice(secret.device);
      if (device === 'unavailable') return temporarilyUnavailable();
      return device === null ? null : await handleDeviceDecision(request, device.pages);
    }
    case UTS_DEVICE_SIGN_OUT_PATH:
      return await handleDeviceSignOut(request, signIn, deps.publish, backchannel);
    default:
      return null;
  }
}
