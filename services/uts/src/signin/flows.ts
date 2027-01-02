import {
  SubjectSchema,
  UTS_APPS_PAGE_PATH,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_METHOD_ADD_DEFAULT_RETURN_PATH,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_OAUTH_PROVIDERS,
  UTS_PASSKEYS_PAGE_PATH,
  UTS_SIGN_IN_FLOW_LIFETIME_SECONDS,
  UTS_SIGNED_IN_PATH,
  UTS_SIGNUP_PATH,
  UTS_SSO_CALLBACK_PATH,
  UtsOAuthProviderSchema,
  firstPartyClient,
  type UtsOAuthProvider,
  type UtsSignInLinkResponse,
  type UtsSignInRefusalReason,
} from '@kilocode/uts-contracts';
import {
  PENDING_LINK_FAILURES,
  SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
} from '@kilocode/app-shared/auth';
import { z } from 'zod';
import type { UtsConfig } from '../env';
import { readMediaBody } from '../request-body';
import { classifyFailure } from '../oauth/errors';
import { base64url, isRandomCredential, randomCredential, sha256 } from '../token/credentials';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { uniqueCookie } from './cookies';
import {
  cliOrgSsoReturnTo,
  readCliOrgSsoBinder,
  type CliOrgSsoBinding,
} from './cli-org-continuation';
import type { EmailSignIn } from './email/delivery';
import { CLEARED_MAILBOX_PROOF, issueMailboxRecovery, readMailboxProof } from './email/recovery';
import type { TurnstileCheck } from './email/turnstile';
import { clientGeoContext, type ClientGeoContext } from '@kilocode/worker-utils/client-geo';
import { mailAddress, maskedAddress } from './email/address';
import {
  type DeviceRenewalBinding,
  DEVICE_FLOW_PARAM,
  approvalSession,
  continuedReturnPath,
  isDeviceFlow,
  plainReturnPath,
  readDeviceRenewal,
  ssoReturnPath,
} from './device/continuation';
import { clientReturnOrigin } from './form-action';
import { ssoDomain } from './identity-settlement';
import { anonymousWriteRetryAfter, type AnonymousWrite } from './limits';
import { requestNetwork } from './network';
import { SIGN_IN_RETURN_PATH_MAX_LENGTH } from './return-path';
import {
  PROVIDER_TILES,
  appOriginOf,
  appSignInHref,
  type SignInChoices,
  continuePage,
  emailRecoveryPage,
  existingMethodsPage,
  messagePage,
  ssoContinuationPage,
  unavailablePage,
} from './pages';
import type { SignInCreator, SignInLinker, SignInResolver } from './lazy-import';
import { appLinkReturnTo, appLinkUrl, openLinkHandoff, readAppLinkReturnTo } from './link-handoff';
import type { SignInConfig, SsoConfig } from './providers/config';
import { provesReauthentication } from './providers/specs';
import { requiresReauthentication } from './reauthentication';
import { type FlowValues, type IdentityResult, workosAuthorizationUrl } from './providers/exchange';
import type { SsoConnectionCard, SsoDispatch } from './providers/flow-store';
import type {
  ClaimWebLinkResult,
  CompleteFlowInput,
  FlowIntent,
  FlowProvider,
  ProviderIdentity,
  ProviderSignInAccess,
  StartFlowResult,
} from './providers/store';
import { type LastMethod, lastMethodCookie, lastMethodOf } from './last-method';
import { replacedSession, sessionCookie, sessionCookieValue } from './session';
import { signUpCookie } from './signup/cookie';
import { type SignupJa4BrowserAccess, signupJa4ForProof } from './signup/ja4';

/**
 * The provider, SSO and email sign-in of one environment: its configuration, its statements and
 * its email sign-in (`off` where no sender is wired, so email sign-in is not offered).
 */
export type SignInMethods = {
  config: UtsConfig;
  settings: SignInConfig;
  store: ProviderSignInAccess;
  email: EmailSignIn;
  /** Hands non-fatal work to the request's tracked background runner. */
  background?: (work: Promise<unknown>) => void;
  resolve?: SignInResolver;
  /**
   * Whether an address's domain can start a domain SSO sign-in now (one live connection). Read
   * only where a page actually offers that recovery, never on an ordinary sign-in, and the route
   * answers without opening a database connection.
   */
  ssoStartAvailable?: (domain: string) => Promise<boolean>;
  ssoDispatchOf?: (domain: string) => Promise<SsoDispatch>;
  ssoConnectionCard?: (connectionId: string) => Promise<SsoConnectionCard | undefined>;
  ssoAuthorityOf?: (connectionId: string) => Promise<OrgAuthority | null>;
  /** The Web create a new account's card calls; absent where the Web API is unreachable. */
  create?: SignInCreator;
  /**
   * The Web link a `kilo-web` link flow of a Web-managed account calls; absent where the Web API
   * is unreachable, so such a link ends on the account-settings refusal.
   */
  link?: SignInLinker;
  signupJa4?: SignupJa4BrowserAccess;
  /** The create card's Turnstile check; absent where the mail settings are off. */
  turnstile?: TurnstileCheck;
  /**
   * The `CLIENT_GEO_HASH_KEY` secret, when the bundle carries it: the key of the privacy-safe
   * client network hash. Absent omits `clientIpHash` rather than using an unkeyed digest.
   */
  clientGeoHashKey?: string;
  /**
   * The `SIGNIN_EMAIL_HASH_KEY` secret, when configured: it opens a sealed device continuation
   * even where mail sending is off, so a pending email sign-up never loses its device code.
   */
  emailHashKey?: Uint8Array;
};

const MAIN_TILES = 5;

/** One line per step-up page or settlement; it names no account, address or subject. */
export function logStepUp(
  event:
    | 'oauth_step_up'
    | 'oauth_step_up_unavailable'
    | 'oauth_step_up_unbound'
    | 'email_in_use_step_up'
    | 'email_in_use_step_up_unavailable'
    | 'mailbox_proof_retry'
    | 'mailbox_proof_refused'
    | 'mailbox_proof_settled',
  provider: FlowProvider | 'email'
): void {
  console.warn(JSON.stringify({ event: `uts.signin.${event}`, provider }));
}

function isTileProvider(settings: SignInConfig, provider: UtsOAuthProvider): boolean {
  return settings.providers[provider].status === 'on';
}

/**
 * The providers Web named for an account that this sign-in page can start, in tile order. An
 * unknown, disabled or repeated name is dropped.
 */
export function offeredStepUpProviders(
  methods: SignInMethods,
  names: readonly string[]
): UtsOAuthProvider[] {
  const offered = new Set<UtsOAuthProvider>();
  for (const name of names) {
    const provider = UtsOAuthProviderSchema.safeParse(name);
    if (provider.success && isTileProvider(methods.settings, provider.data))
      offered.add(provider.data);
  }
  return [...offered].sort(
    (left, right) => PROVIDER_TILES[left].place - PROVIDER_TILES[right].place
  );
}

/** What an authorization request adds to its sign-in page. */
export type SignInChoiceOptions = {
  /** The validated SSO hint: show the address form first, naming its domain. */
  hint?: { domain: string | null };
  mode?: 'signup';
  /** Where the address form returns when the hinted SSO start fails. */
  ssoHintReturnTo?: string;
  /** The validated `login_hint` address the address fields start with. */
  loginHint?: string;
};

/**
 * What the sign-in page offers: every configured method, returning to `returnTo`, and the method
 * the request's browser last signed in with (`lastMethodOf`) for its "Last used" badge. A request
 * for a new authentication leaves out the providers that cannot prove one.
 */
export function signInChoices(
  methods: SignInMethods,
  request: Request,
  returnTo: string,
  { hint, mode, ssoHintReturnTo, loginHint }: SignInChoiceOptions = {}
): SignInChoices {
  const { settings, config } = methods;
  const ssoOn = settings.sso.status === 'on';
  const reauthenticate = requiresReauthentication(returnTo);
  const tiles = UTS_OAUTH_PROVIDERS.filter(provider => {
    const configured = settings.providers[provider];
    return (
      configured.status === 'on' && (!reauthenticate || provesReauthentication(configured.spec))
    );
  })
    .sort((left, right) => PROVIDER_TILES[left].place - PROVIDER_TILES[right].place)
    .map(provider => ({ provider, name: PROVIDER_TILES[provider].name }));
  return {
    returnTo,
    clientOrigin: clientReturnOrigin(returnTo, config.environment),
    rpId: config.relyingParty.rpId,
    providers: tiles.filter(({ provider }) => PROVIDER_TILES[provider].place < MAIN_TILES),
    otherProviders: tiles.filter(({ provider }) => PROVIDER_TILES[provider].place >= MAIN_TILES),
    email:
      methods.email.status !== 'on'
        ? null
        : {
            turnstileSiteKey:
              methods.email.delivery.kind === 'mailgun' ? methods.email.delivery.siteKey : null,
          },
    sso: ssoOn,
    ...(loginHint === undefined ? {} : { loginHint }),
    ...(hint !== undefined && ssoOn ? { ssoHint: { domain: hint.domain } } : {}),
    ...(hint !== undefined && ssoOn && ssoHintReturnTo !== undefined ? { ssoHintReturnTo } : {}),
    device: null,
    lastUsed: lastMethodOf(request),
    ...(mode === undefined ? {} : { mode }),
  };
}

/**
 * What every provider and SSO flow shares (design 5.1, 5.2): the `state`, the browser binder, the
 * PKCE verifier and nonce, where the user returns, and the answers to a finished flow.
 *
 * * `state` is 32 random bytes sent to the provider; the identity store keeps its SHA-256.
 * * The binder is 32 random bytes in a cookie of the starting browser, named after the state, so
 *   flows in two tabs do not overwrite each other. The identity store keeps its SHA-256, and the
 *   callback must present it: a callback carried to another browser (login CSRF) fails.
 * * The PKCE verifier and the OpenID Connect nonce are HMAC-SHA-256 values of the binder under
 *   fixed labels, so no flow secret is stored anywhere but in the browser that started the flow.
 * * The binder cookie is `SameSite=None`: Apple posts its callback from its own site, and a
 *   `Lax` cookie would not come with that post. The state and the binder together protect the
 *   callback, not the cookie's site rule.
 */

/** Where a sign-in may return: only the issuer's own sign-in destinations. */
const RETURN_PATHS = new Set([
  UTS_AUTHORIZE_PATH,
  UTS_APPS_PAGE_PATH,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_PASSKEYS_PAGE_PATH,
  UTS_SIGNED_IN_PATH,
]);
/** An account id a request may name: matches the canonical UTS subject contract (1..255 chars). */
export function isValidAccountParam(value: string): boolean {
  return SubjectSchema.safeParse(value).success;
}

/**
 * The path a sign-in returns to: a relative path to one of the issuer's sign-in destinations, or
 * the signed-in page. Anything else, such as another origin, becomes the signed-in page. An
 * authorization request keeps its query, and the device page keeps only a continuation id: an id
 * is not a secret (the cookie it names is), and a step-up's device flow needs it back. No device
 * code (src/signin/device/continuation.ts) rides in a return path accepted from a request.
 */
export function returnPathOf(value: string | null): string {
  if (value === null || value.length > SIGN_IN_RETURN_PATH_MAX_LENGTH || !value.startsWith('/')) {
    return UTS_SIGNED_IN_PATH;
  }
  let url: URL;
  try {
    url = new URL(value, 'https://issuer.invalid');
  } catch {
    return UTS_SIGNED_IN_PATH;
  }
  if (url.origin !== 'https://issuer.invalid' || !RETURN_PATHS.has(url.pathname)) {
    return UTS_SIGNED_IN_PATH;
  }
  // The parsed form, so no backslash or dot segment survives.
  if (url.pathname === UTS_DEVICE_VERIFICATION_PATH) {
    const flow = url.searchParams.get(DEVICE_FLOW_PARAM);
    return flow !== null && isDeviceFlow(flow)
      ? `${url.pathname}?${DEVICE_FLOW_PARAM}=${flow}`
      : url.pathname;
  }
  if (url.pathname === UTS_APPS_PAGE_PATH) {
    const accounts = url.searchParams.getAll('account').filter(value => value !== '');
    return accounts.length === 1 && isValidAccountParam(accounts[0])
      ? `${url.pathname}?${new URLSearchParams({ account: accounts[0] }).toString()}`
      : url.pathname;
  }
  return url.pathname === UTS_AUTHORIZE_PATH ? `${url.pathname}${url.search}` : url.pathname;
}

/**
 * Where a completed sign-in returns: the request's sign-in hint (`sso`, `domain`, `login_hint`) is
 * spent, so it is dropped. For a verified named WorkOS flow completing a `confidential_web`
 * authorization, the forced-confirmation `prompt` is spent too; third-party requests and other
 * sign-in methods keep `prompt=consent` intact so they still review consent after signing in. Only
 * completion does this; a failed or cancelled start keeps the original request.
 */
export function completedReturnPath(
  path: string,
  completedWorkosConnectionId?: string | null
): string {
  const url = new URL(path, 'https://issuer.invalid');
  const dropPrompt =
    completedWorkosConnectionId !== undefined &&
    completedWorkosConnectionId !== null &&
    url.searchParams.get('connection_id') === completedWorkosConnectionId &&
    url.searchParams.has('prompt') &&
    firstPartyClient(url.searchParams.get('client_id') ?? '')?.kind === 'confidential_web';
  const hinted = ['sso', 'domain', 'login_hint'].some(name => url.searchParams.has(name));
  if (!hinted && !dropPrompt) return path;
  url.searchParams.delete('sso');
  url.searchParams.delete('domain');
  url.searchParams.delete('login_hint');
  if (dropPrompt) url.searchParams.delete('prompt');
  return `${url.pathname}${url.search}${url.hash}`;
}

export type NewFlow = {
  state: string;
  stateHash: Uint8Array;
  binder: string;
  binderHash: Uint8Array;
};

export async function newFlow(binding?: CliOrgSsoBinding): Promise<NewFlow> {
  const state = randomCredential();
  const nonce = randomCredential();
  const binder =
    binding === undefined
      ? nonce
      : `${nonce}.${binding.sessionId}.${binding.orgId}.${binding.activation}`;
  return { state, stateHash: await sha256(state), binder, binderHash: await sha256(binder) };
}

async function hmac(key: string, label: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return base64url(
    new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(label)))
  );
}

/** The PKCE pair (RFC 7636, S256) and the nonce of a flow, from its binder. */
export async function flowSecrets(
  binder: string
): Promise<{ verifier: string; challenge: string; nonce: string }> {
  const verifier = await hmac(binder, 'kilo-uts-signin-pkce');
  return {
    verifier,
    challenge: base64url(await sha256(verifier)),
    nonce: await hmac(binder, 'kilo-uts-signin-nonce'),
  };
}

/** 16 hexadecimal digits of the state's hash: a flow's cookie suffix. */
function stateHashHex(stateHash: Uint8Array): string {
  return [...stateHash.slice(0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The flow cookie's name: 16 hexadecimal digits of the state's hash. */
export function flowCookieName(stateHash: Uint8Array): string {
  return `__Host-uts_flow_${stateHashHex(stateHash)}`;
}

/** A flow cookie lives as long as the flow. */
const FLOW_MAX_AGE_SECONDS = UTS_SIGN_IN_FLOW_LIFETIME_SECONDS;

export function flowCookie(name: string, binder: string): string {
  return `${name}=${binder}; Path=/; Max-Age=${FLOW_MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=None`;
}

export function clearedFlowCookie(name: string): string {
  return `${name}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None`;
}

/** The binder the request carries for this flow, or null. A repeated cookie is refused. */
export function flowBinder(request: Request, name: string, allowCliOrgSso = false): string | null {
  return cookieHeaderBinder(request.headers.get('Cookie') ?? '', name, allowCliOrgSso);
}

export async function provedSignupJa4(
  request: Request,
  methods: SignInMethods,
  returnTo: string
): Promise<string | undefined> {
  const cookies = request.headers.get('Cookie');
  if (cookies === null) return undefined;
  return signupJa4ForProof(methods.signupJa4, methods.config, returnTo, name =>
    cookieHeaderBinder(cookies, name)
  );
}

/**
 * The binder a `Cookie` request header carries for the flow cookie `name`, or null. The callback
 * reads its request through this; `scripts/provider-start.ts` reads the header a browser would
 * send back from the start's `Set-Cookie` through it too.
 */
export function cookieHeaderBinder(
  header: string,
  name: string,
  allowCliOrgSso = false
): string | null {
  const value = uniqueCookie(header, name);
  return value !== null &&
    (isRandomCredential(value) || (allowCliOrgSso && readCliOrgSsoBinder(value) !== null))
    ? value
    : null;
}

/** Why a finished sign-in was refused; each has its page text. */
export type SignInRefusal =
  | 'invalid_state'
  | 'link_required'
  | 'email_required'
  | 'email_unverified'
  | 'sso_required'
  | 'sso_refused'
  | 'sso_access_denied'
  | 'account_blocked'
  | 'recovery_required'
  | 'account_managed_by_web'
  | 'no_session'
  | 'gate_required'
  | 'method_in_use'
  | 'no_sso_connection'
  | 'invalid_link'
  | 'provider_refused'
  | 'reauthentication_required'
  | 'code_locked'
  | 'codes_stopped'
  | 'network_limited'
  | 'recipient_not_allowed'
  | 'send_limited';

const REFUSALS: Record<SignInRefusal, { status: number; message: string }> = {
  invalid_state: {
    status: 400,
    message: 'This sign-in expired or was already used. Start the sign-in again.',
  },
  link_required: {
    status: 409,
    message:
      'An account with this email address already exists. Sign in with a method that account already uses, including any under "Other sign-in options", then add this one in your account settings.',
  },
  account_managed_by_web: {
    status: 409,
    message: 'Manage sign-in methods from your Kilo account settings.',
  },
  email_required: {
    status: 400,
    message: 'The provider did not share an email address. Use another sign-in method.',
  },
  email_unverified: {
    status: 403,
    message:
      'The provider did not confirm this email address. Sign in with your email address first, then add this method in your account settings.',
  },
  sso_required: {
    status: 403,
    message:
      'Your organization requires single sign-on. Go back and continue with your work email address.',
  },
  sso_refused: {
    status: 403,
    message: 'Single sign-on is not set up for this email address.',
  },
  sso_access_denied: {
    status: 403,
    message:
      'Your organization single sign-on account cannot sign in right now. Contact your organization administrator.',
  },
  account_blocked: { status: 403, message: 'This account cannot sign in.' },
  recovery_required: {
    status: 403,
    message:
      'This account cannot sign in until Kilo support restores its sign-in methods. Contact Kilo support from the email address on the account.',
  },
  no_session: { status: 401, message: 'Sign in first, then add the sign-in method again.' },
  gate_required: {
    status: 403,
    message:
      'Adding a sign-in method needs a fresh confirmation. Confirm the change and try again.',
  },
  method_in_use: { status: 409, message: 'This sign-in method belongs to another account.' },
  no_sso_connection: {
    status: 404,
    message: 'Single sign-on is not set up for this email domain.',
  },
  invalid_link: {
    status: 400,
    message: 'This sign-in link expired or was already used. Request a new email.',
  },
  provider_refused: {
    status: 400,
    message: 'The provider did not complete this sign-in. Start the sign-in again.',
  },
  reauthentication_required: {
    status: 403,
    message:
      'This request needs a new sign-in, and the provider did not confirm one. Go back and use a passkey, your email address or another sign-in method.',
  },
  code_locked: {
    status: 403,
    message: 'Too many wrong codes. This code no longer works; use the link in the email.',
  },
  codes_stopped: {
    status: 429,
    message: 'Too many wrong codes for this address. Use the link in the email.',
  },
  network_limited: {
    status: 429,
    message:
      'Too many wrong codes from your network. Use the link in the email, or try again in an hour.',
  },
  recipient_not_allowed: {
    status: 403,
    message: 'This test environment sends sign-in email only to test addresses.',
  },
  send_limited: {
    status: 429,
    message:
      'Too many sign-in emails for this address. Use the link in an email already sent, or try again in an hour.',
  },
};

/**
 * Why a proven identity has no account and no create card: the provider did not confirm a verified
 * email, or this server has no sign-up (create) configured.
 */
export type LazyImportMissingReason = 'unverified_email' | 'signup_unavailable';

/**
 * The answer to a sign-in the lazy import refused. `emailRecovery` (the email sign-in is on and
 * this was not an email sign-in) puts an email form on the `email_in_use` page. `missingReason`
 * chooses the page for an identity with no account, so an unconfirmed email and an unavailable
 * sign-up never share one message. `refusalReason` is the reason a refused resolve named: a
 * blocked account or one only support can restore gets its own page, never `link_required`, which
 * would send the user round the same sign-in again.
 */
export function lazyImportRefusal(
  outcome:
    | 'missing'
    | 'email_in_use'
    | 'refused'
    | 'mailbox_unverified'
    | 'mailbox_step_up'
    | 'sso_required'
    | 'retry'
    | 'credential',
  returnTo: string,
  email?: string | null,
  emailRecovery = false,
  missingReason: LazyImportMissingReason = 'signup_unavailable',
  /** Whether this server runs the WorkOS SSO start the continuation page posts to. */
  ssoEnabled = false,
  provider?: FlowProvider,
  refusalReason?: UtsSignInRefusalReason
): Response {
  const back = plainReturnPath(returnTo);
  const address = mailAddress(email ?? null);
  if (outcome === 'retry') return unavailablePage(true, back);
  if (outcome === 'sso_required') {
    // UTS holds the address this sign-in proved, so the organization's page opens prefilled
    // instead of sending the user back to type it again. Without SSO on this server there is no
    // start to post to, so the refusal keeps its copy.
    return address === null || !ssoEnabled
      ? refusalPage('sso_required', back)
      : ssoContinuationPage({ email: address, returnTo: ssoReturnPath(returnTo) });
  }
  if (outcome === 'mailbox_unverified') {
    if (!emailRecovery)
      return messagePage(
        'Sign in to Kilo',
        'This sign-in does not prove the email address of your Kilo account, and email sign-in is unavailable on this server. Sign in with another method the account already uses.',
        409,
        back
      );
    return unavailablePage(true, back);
  }
  if (outcome === 'email_in_use') {
    // An email proof already used the address's sign-in email: sending the user back to another
    // email link would loop the same step, so point them at an existing account method instead.
    if (provider === undefined && !emailRecovery)
      return messagePage(
        'Sign in to Kilo',
        'You already have a Kilo account with this email. Sign in with a method that account already uses, then add this email in your account settings.',
        409,
        back
      );
    const message =
      'You already have a Kilo account with this email. Sign in with your existing method or with an email link' +
      (address ? ` to ${maskedAddress(address)}.` : '.');
    // The provider proved this address, so the recovery form opens filled in (still editable);
    // `mailbox_unverified` never does, because that sign-in did not prove the address.
    return emailRecovery
      ? emailRecoveryPage(message, back, address)
      : messagePage('Sign in to Kilo', message, 409, back);
  }
  if (outcome === 'refused') {
    if (refusalReason !== undefined) return refusalPage(refusalReason, back);
    if (provider === 'workos') return refusalPage('sso_access_denied', back);
    return messagePage(
      'Sign in to Kilo',
      'The sign-in was refused. Start sign-in again, or sign in with a method your Kilo account already uses.',
      409,
      back
    );
  }
  if (outcome !== 'missing') {
    return refusalPage('link_required', back);
  }
  if (missingReason === 'unverified_email') {
    return messagePage(
      'Create your Kilo account',
      'This provider did not confirm a verified email address, so we cannot create a Kilo account from this sign-in. Try another sign-in method, or sign in with an email address the provider confirms.',
      409,
      back
    );
  }
  return messagePage(
    'Create your Kilo account',
    'New account sign-up is unavailable on this server right now. Sign in to an existing account, or try again later.',
    503,
    back
  );
}

/** The page of a refused sign-in, with a way back to where the sign-in started. */
export function refusalPage(
  refusal: SignInRefusal,
  returnTo: string | null,
  deviceRecoveryApprovalSession: string | null = null,
  fallbackHref: string | null = null
): Response {
  const { status, message } = REFUSALS[refusal];
  return messagePage(
    'Sign in to Kilo',
    message,
    status,
    returnTo ?? fallbackHref,
    deviceRecoveryApprovalSession
  );
}

/** Too many anonymous sign-in starts from one network: 429 with `Retry-After`, and a way back. */
export function rateLimitedPage(
  retryAfter: number,
  returnTo: string | null,
  deviceRecoveryApprovalSession: string | null = null,
  fallbackHref: string | null = null
): Response {
  // The window is an hour, not the minute the page used to promise: copy that fits both.
  const response = messagePage(
    'Sign in to Kilo',
    'Too many sign-in attempts from your network. Please wait and try again later.',
    429,
    returnTo ?? fallbackHref,
    deviceRecoveryApprovalSession
  );
  response.headers.set('Retry-After', String(retryAfter));
  return response;
}

/**
 * A provider or mail service failed: 503 with `Retry-After` when a retry can succeed, 502 for an
 * upstream answer that cannot be trusted. `retryAfterSeconds` is the wait the failed answer asked
 * for; without one the page asks for two seconds.
 */
export function upstreamFailurePage(
  retryable: boolean,
  returnTo: string | null,
  retryAfterSeconds = 2,
  deviceRecoveryApprovalSession: string | null = null,
  fallbackHref: string | null = null
): Response {
  const response = messagePage(
    'Sign in to Kilo',
    'The sign-in could not be completed. Try again in a moment.',
    retryable ? 503 : 502,
    returnTo ?? fallbackHref,
    deviceRecoveryApprovalSession
  );
  if (retryable) response.headers.set('Retry-After', String(retryAfterSeconds));
  return response;
}

/**
 * A finished sign-in: the session cookie, the cookie that names `method` for the page's "Last
 * used" badge, and back to where the sign-in started.
 */
export function signedInRedirect(
  sessionToken: string,
  returnTo: string,
  method: LastMethod,
  extraCookies: readonly string[] = []
): Response {
  return redirectWithCookies(returnTo, [
    sessionCookie(sessionToken),
    lastMethodCookie(method),
    ...extraCookies,
  ]);
}

/** A redirect that sets or clears cookies, such as a flow's start or a finished link. */
export function redirectWithCookies(location: string, cookies: readonly string[]): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers });
}

/**
 * The card a pending sign-up shows: its id in the page URL and the binder secret in a
 * `__Host-` cookie the card's POST presents. The id alone names nothing. A sign-in the provider
 * logged out meanwhile (null) has no card: the page asks for a new sign-in and links to `back`.
 */
export function signUpRedirect(
  pending: { id: string; secret: string } | null,
  back: string | null
): Response {
  if (pending === null) return refusalPage('invalid_state', back);
  const query = new URLSearchParams({ id: pending.id }).toString();
  return redirectWithCookies(`${UTS_SIGNUP_PATH}?${query}`, [
    signUpCookie(pending.id, pending.secret),
  ]);
}

/** Sign-in form posts are small; a larger body is refused unread. */
const MAX_FORM_BYTES = 8 * 1024;

/** The fields of a URL-encoded form post, or null for another content type or a large body. */
export async function readForm(request: Request): Promise<URLSearchParams | null> {
  const body = await readMediaBody(request, 'form', MAX_FORM_BYTES);
  return body.status === 'ok' ? new URLSearchParams(body.text) : null;
}

/**
 * The `/connected-accounts` error codes a `kilo-web` link ends with, as the app's error
 * notification names them (`AuthErrorNotification`).
 */
const WEB_LINK_ERRORS = {
  method_in_use: PENDING_LINK_FAILURES.accountAlreadyLinked,
  provider_already_linked: PENDING_LINK_FAILURES.providerAlreadyLinked,
  sso_required: SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
  refused: PENDING_LINK_FAILURES.linkingFailed,
} satisfies Record<Exclude<UtsSignInLinkResponse['outcome'], 'linked' | 'retry'>, string>;

/** Back to the app page a `kilo-web` link returns to, with `params` on its query. */
function webLinkRedirect(
  webLink: { appOrigin: string; returnPath: string },
  params: Record<string, string>,
  cookies: readonly string[] = []
): Response {
  return redirectWithCookies(appLinkUrl(webLink.appOrigin, webLink.returnPath, params), cookies);
}

/** A finished `kilo-web` link: the app page with the provider's name in Web's vocabulary. */
function webLinkLinked(
  webLink: { appOrigin: string; returnPath: string },
  provider: FlowProvider,
  cleared: string
): Response {
  return webLinkRedirect(webLink, { linked: provider === 'anthropic' ? 'claude' : provider }, [
    cleared,
  ]);
}

/**
 * Finishes a `kilo-web` link of a Web-managed account: claims the flow and its open Tier A pass
 * with the session re-read live (`claimWebLink`), then asks Web to attach the identity the
 * provider just proved to the claimed account. The account id comes only from that claim and the
 * address verification only from the provider's proof, never from the request. Null when the
 * account is not Web-managed: `completeFlow` adds the method itself.
 */
async function finishWebLink(
  request: Request,
  methods: SignInMethods,
  link: SignInLinker,
  provider: UtsOAuthProvider,
  flow: { stateHash: Uint8Array; binderHash: Uint8Array },
  proved: ProviderIdentity,
  observedAt: string,
  webLink: { appOrigin: string; returnPath: string },
  cleared: string
): Promise<Response | null> {
  const failed = () => webLinkRedirect(webLink, { error: WEB_LINK_ERRORS.refused }, [cleared]);
  const back = appLinkUrl(webLink.appOrigin, webLink.returnPath, {});
  const profile = proved.profile;
  let claim: ClaimWebLinkResult;
  try {
    claim = await methods.store(async store =>
      store.claimWebLink === undefined
        ? { outcome: 'local' as const }
        : await store.claimWebLink({
            stateHash: flow.stateHash,
            binderHash: flow.binderHash,
            provider,
            subject: proved.subject,
            verifiedEmail: proved.emailProven ? proved.email : null,
          })
    );
  } catch (error) {
    const retryable = classifyFailure(error, 'signin_link_claim') === 'retryable';
    const response = unavailablePage(retryable, back);
    response.headers.append('Set-Cookie', cleared);
    return response;
  }
  if (claim.outcome === 'local') return null;
  if (claim.outcome !== 'claimed' || profile === undefined || profile.clientId.length === 0) {
    await logSignInOutcome(
      request,
      'link',
      provider,
      claim.outcome === 'claimed' ? 'no_client' : claim.outcome,
      methods.clientGeoHashKey
    );
    return failed();
  }
  const clientIp = requestNetwork(request).clientIp;
  const result = await link({
    accountId: claim.accountId,
    provider,
    subject: proved.subject,
    email: proved.email,
    emailVerified: proved.emailProven,
    clientId: profile.clientId,
    observedAt,
    ...(clientIp === null ? {} : { clientIp }),
    ...(profile.name ? { name: profile.name } : {}),
    ...(profile.imageUrl ? { imageUrl: profile.imageUrl } : {}),
    ...(profile.hostedDomain ? { hostedDomain: profile.hostedDomain } : {}),
  });
  await logSignInOutcome(request, 'link', provider, result.outcome, methods.clientGeoHashKey);
  switch (result.outcome) {
    case 'linked':
      return webLinkLinked(webLink, provider, cleared);
    case 'retry': {
      // The flow and the pass are spent, so the retry starts again from the app page.
      const response = unavailablePage(true, back);
      response.headers.append('Set-Cookie', cleared);
      return response;
    }
    default:
      return webLinkRedirect(webLink, { error: WEB_LINK_ERRORS[result.outcome] }, [cleared]);
  }
}

/**
 * The start of a provider or SSO flow, shared by both. `intent=link` with `gate_pass` (the id of a
 * tier A `method_add` pass of the request's browser session) adds the method to the signed-in
 * account instead of signing in (design 5.2, 5.11). The statement stores the flow; the answer sets
 * the binder cookie and redirects to the provider.
 */
export async function beginFlow(
  request: Request,
  methods: SignInMethods,
  provider: FlowProvider,
  params: {
    returnTo: string;
    webReturnPath?: string | null;
    intent: string | null;
    gatePass: string | null;
    /**
     * The sealed `method-add` handoff of a `kilo-web` link start (src/signin/link-handoff.ts);
     * null for every other start. Only a provider start carries one.
     */
    handoff?: string | null;
    ssoDomain: string | null;
    /**
     * `redirect` for a link's GET start; `page` for a form post's start, which answers with a page
     * that navigates on (`continuePage`), so no form-submission redirect chain reaches the provider.
     */
    answer: 'redirect' | 'page';
    /**
     * The device approval's binding, when the start came from its SSO form and the binding matches
     * the request's session: every answer then also offers the session-bound sign-in.
     */
    deviceRecoveryApprovalSession?: string | null;
    /**
     * Whether this start is an automatic device renewal: its continue page ends the tab's code,
     * because the device page asks for it again after the sign-in.
     */
    clearDeviceCode?: boolean;
    /**
     * Where a start that fails answers its way back when the stored path would lose a device
     * continuation: the continuation's own page, whose cookie this response leaves in place.
     */
    failureReturnTo?: string | null;
  },
  /** Null when the stored flow cannot reach the provider, a failure no retry fixes. */
  providerUrl: (values: FlowValues, workosConnectionId: string | null) => URL | null
): Promise<Response> {
  let intent: FlowIntent = { kind: 'sign_in' };
  const deviceRecovery = params.deviceRecoveryApprovalSession ?? null;
  // A failure returns to the page that started it, which keeps a device continuation's code.
  // The renewal binding never leaves the server, so a way back carries the path without it.
  const failureBack = params.failureReturnTo ?? params.returnTo;
  let back = readDeviceRenewal(failureBack)?.returnTo ?? failureBack;
  let returnTo = params.returnTo;
  /** The app page a `kilo-web` link returns to, and the origin it lives on. */
  let webLink: { appOrigin: string; returnPath: string } | null = null;
  const sealedHandoff = params.handoff ?? null;
  if (params.intent === 'link' && sealedHandoff !== null) {
    const appOrigin = appOriginOf(methods.config.environment);
    const linkProvider = UtsOAuthProviderSchema.safeParse(provider);
    if (appOrigin === null || !linkProvider.success) {
      return messagePage('Sign in to Kilo', 'Unknown sign-in request.', 400, null);
    }
    const fallbackReturnPath = params.webReturnPath ?? UTS_BROWSER_METHOD_ADD_DEFAULT_RETURN_PATH;
    const key = methods.emailHashKey;
    if (key === undefined) {
      return unavailablePage(
        methods.settings.emailHashKey.status === 'unavailable',
        null,
        null,
        appLinkUrl(appOrigin, fallbackReturnPath, {})
      );
    }
    const handoff = await openLinkHandoff(key, sealedHandoff, linkProvider.data, Date.now());
    if (handoff === null) {
      await logSignInOutcome(
        request,
        'flow_start',
        provider,
        'invalid_handoff',
        methods.clientGeoHashKey
      );
      return webLinkRedirect(
        { appOrigin, returnPath: fallbackReturnPath },
        { error: WEB_LINK_ERRORS.refused }
      );
    }
    const sessionValue = sessionCookieValue(request);
    if (sessionValue === null) {
      await logSignInOutcome(
        request,
        'flow_start',
        provider,
        'no_session',
        methods.clientGeoHashKey
      );
      return webLinkRedirect(
        { appOrigin, returnPath: handoff.returnPath },
        { error: WEB_LINK_ERRORS.refused }
      );
    }
    webLink = { appOrigin, returnPath: handoff.returnPath };
    returnTo = appLinkReturnTo(handoff.returnPath);
    back = appLinkUrl(appOrigin, handoff.returnPath, {});
    intent = {
      kind: 'web_link',
      sessionId: handoff.sessionId,
      accountId: handoff.accountId,
      gatePassId: handoff.gatePassId,
      sessionTokenHash: await sha256(sessionValue),
    };
  } else if (params.intent === 'link') {
    const sessionValue = sessionCookieValue(request);
    const gatePass = z.uuid().safeParse(params.gatePass);
    if (sessionValue === null) return refusalPage('no_session', back, deviceRecovery);
    if (!gatePass.success) return refusalPage('gate_required', back, deviceRecovery);
    intent = {
      kind: 'link',
      sessionTokenHash: await sha256(sessionValue),
      gatePassId: gatePass.data,
    };
  } else if (params.intent !== null && params.intent !== 'sign_in') {
    return messagePage('Sign in to Kilo', 'Unknown sign-in request.', 400, back, deviceRecovery);
  }
  const start = await startStoredFlow(request, methods, provider, {
    returnTo,
    intent,
    ssoDomain: params.ssoDomain,
    ssoConnectionId: null,
    ssoConfirmed: null,
  });
  switch (start.kind) {
    case 'rate_limited':
      return rateLimitedPage(start.retryAfter, back, deviceRecovery);
    case 'failed':
      return unavailablePage(start.retryable, back, deviceRecovery);
    case 'refused':
      await logSignInOutcome(
        request,
        'flow_start',
        provider,
        start.outcome,
        methods.clientGeoHashKey
      );
      if (webLink !== null) return webLinkRedirect(webLink, { error: WEB_LINK_ERRORS.refused });
      return refusalPage(start.outcome, back, deviceRecovery);
    case 'changed':
      // Only a confirmed IdP card start carries the authority snapshot this reports on.
      return refusalPage('no_sso_connection', back, deviceRecovery);
    case 'started': {
      const secrets = await flowSecrets(start.flow.binder);
      const url = providerUrl(
        { state: start.flow.state, challenge: secrets.challenge, nonce: secrets.nonce },
        start.workosConnectionId
      );
      if (url === null) {
        console.error(JSON.stringify({ event: 'uts.signin.start_failed', provider }));
        return messagePage(
          'Sign in to Kilo',
          'The sign-in could not be started.',
          500,
          back,
          deviceRecovery
        );
      }
      const cookie = flowCookie(flowCookieName(start.flow.stateHash), start.flow.binder);
      if (params.answer === 'redirect') return redirectWithCookies(url.toString(), [cookie]);
      const response = continuePage(
        "Continuing to your organization's sign-in.",
        url.toString(),
        // A renewal leaves for WorkOS with the tab's code ended: after SSO the user types it.
        params.clearDeviceCode === true
      );
      response.headers.append('Set-Cookie', cookie);
      return response;
    }
  }
}

/**
 * What a confirmed card's same-origin POST answers.
 */
type ConnectionStart =
  /** The flow started: the page that leads to WorkOS. */
  | { kind: 'started'; response: Response }
  /** The confirmed authority changed between the card and the POST: show the card again. */
  | { kind: 'changed' }
  /** Nothing started (a refusal, a rate limit or a store failure): reveal nothing. */
  | { kind: 'unavailable' };

/**
 * The IdP-initiated SSO start, after the user confirmed the named connection on the issuer's
 * card: the flow records that exact active connection and the answer leads to WorkOS with
 * `connection=<id>`, so the employee's existing identity-provider session signs them in. The
 * card's organization and verified domains are re-checked inside the start's statement: a change
 * there answers `changed`, so the caller shows the card again instead of starting WorkOS for
 * authority the employee never saw. `unavailable` when the connection is not one an SSO sign-in
 * may use, the start is rate-limited, or the store could not start the flow: the caller shows the
 * ordinary sign-in page and reveals nothing.
 */
export async function beginConnectionFlow(
  request: Request,
  methods: SignInMethods,
  sso: Extract<SsoConfig, { status: 'on' }>,
  target:
    | (SsoConnectionCard & { authority?: OrgAuthority })
    | (CliOrgSsoBinding & { authority?: OrgAuthorityAnswer | null }),
  returnTo: string,
  answer: 'redirect' | 'page' = 'redirect'
): Promise<ConnectionStart> {
  let start: FlowStart;
  if ('connectionId' in target) {
    start = await startStoredFlow(request, methods, 'workos', {
      returnTo,
      intent: { kind: 'sign_in' },
      ssoDomain: null,
      ssoConnectionId: target.connectionId,
      ssoConfirmed: { organizationId: target.organizationId, domains: target.domains },
      ...(target.authority === undefined ? {} : { ssoAuthority: target.authority }),
    });
  } else {
    const token = sessionCookieValue(request);
    if (token === null) return { kind: 'changed' };
    const { authority, ...binding } = target;
    start = await startStoredFlow(request, methods, 'workos', {
      returnTo,
      intent: {
        kind: 'sign_in',
        cliOrgSso: { ...binding, sessionTokenHash: await sha256(token) },
      },
      ssoDomain: null,
      ssoConnectionId: null,
      ssoConfirmed: null,
      ...(authority === undefined ? {} : { cliAuthority: authority }),
    });
  }
  if (start.kind === 'changed') return { kind: 'changed' };
  if (start.kind !== 'started') {
    await logSignInOutcome(
      request,
      'flow_start',
      'workos',
      start.kind === 'rate_limited'
        ? 'rate_limited'
        : start.kind === 'refused'
          ? start.outcome
          : 'unavailable',
      methods.clientGeoHashKey
    );
    return { kind: 'unavailable' };
  }
  if (start.workosConnectionId === null) return { kind: 'unavailable' };
  const redirectUri = `${methods.config.endpoints.issuer}${UTS_SSO_CALLBACK_PATH}`;
  const { challenge } = await flowSecrets(start.flow.binder);
  const url = workosAuthorizationUrl(
    sso,
    redirectUri,
    { state: start.flow.state, challenge },
    start.workosConnectionId,
    { reauthenticate: requiresReauthentication(returnTo) }
  );
  const cookie = flowCookie(flowCookieName(start.flow.stateHash), start.flow.binder);
  // A form post's answer navigates on through a page: a submit redirect would put WorkOS's own
  // redirect to the identity provider under the page's `form-action`.
  if (answer === 'page') {
    const response = continuePage("Continuing to your organization's sign-in.", url.toString());
    response.headers.append('Set-Cookie', cookie);
    return { kind: 'started', response };
  }
  return { kind: 'started', response: redirectWithCookies(url.toString(), [cookie]) };
}

type FlowStart =
  | { kind: 'started'; flow: NewFlow; workosConnectionId: string | null }
  | { kind: 'rate_limited'; retryAfter: number }
  | {
      kind: 'refused';
      outcome: Exclude<StartFlowResult['outcome'], 'started' | 'sso_changed' | 'sso_unavailable'>;
    }
  | { kind: 'changed' }
  | { kind: 'failed'; retryable: boolean };

/**
 * The anonymous write window a sign-in start counts in: its own provider or SSO window. An
 * IdP-initiated SSO start (a tile click) has a window of its own, so an office's morning of tile
 * clicks never uses up the address form's SSO starts, and vice versa.
 */
function signInWrite(provider: FlowProvider, idpInitiated: boolean): AnonymousWrite {
  if (provider !== 'workos') return 'provider_sign_in_start';
  return idpInitiated ? 'sso_idp_start' : 'sso_sign_in_start';
}

/**
 * Stores one provider or SSO flow for this browser: its anonymous write window, the statement, and
 * the connection the statement selected. Every start counts in its window before the statement
 * runs: a `sign_in` start stores a row before anyone is signed in, and a link's start reads the
 * session (and, for WorkOS, the live authority) before its own gate pass is checked.
 */
async function startStoredFlow(
  request: Request,
  methods: SignInMethods,
  provider: FlowProvider,
  params: {
    returnTo: string;
    intent: FlowIntent;
    ssoDomain: string | null;
    ssoConnectionId: string | null;
    /** The confirmed card's authority, re-checked by the store; null when no card was shown. */
    ssoConfirmed: { organizationId: string; domains: readonly string[] } | null;
    /** A CLI org preflight's already-resolved live authority, reused by the start. */
    cliAuthority?: OrgAuthorityAnswer | null;
    /** An IdP confirmation's already-resolved live authority, reused by the start. */
    ssoAuthority?: OrgAuthority | null;
  }
): Promise<FlowStart> {
  const retryAfter = anonymousWriteRetryAfter(
    requestNetwork(request).clientIp,
    signInWrite(provider, params.ssoConnectionId !== null)
  );
  if (retryAfter !== null) return { kind: 'rate_limited', retryAfter };
  const flow = await newFlow(
    params.intent.kind === 'sign_in' ? params.intent.cliOrgSso : undefined
  );
  let started;
  try {
    started = await methods.store(store =>
      store.startFlow({
        environment: methods.config.environment,
        stateHash: flow.stateHash,
        binderHash: flow.binderHash,
        provider,
        intent: params.intent,
        ssoDomain: params.ssoDomain,
        ssoConnectionId: params.ssoConnectionId,
        ssoConfirmed: params.ssoConfirmed,
        returnTo: params.returnTo,
        ...(params.cliAuthority === undefined ? {} : { cliAuthority: params.cliAuthority }),
        ...(params.ssoAuthority === undefined ? {} : { ssoAuthority: params.ssoAuthority }),
      })
    );
  } catch (error) {
    return { kind: 'failed', retryable: classifyFailure(error, 'signin_start') === 'retryable' };
  }
  return started.outcome === 'started'
    ? { kind: 'started', flow, workosConnectionId: started.workosConnectionId }
    : started.outcome === 'sso_changed'
      ? { kind: 'changed' }
      : started.outcome === 'sso_unavailable'
        ? { kind: 'failed', retryable: true }
        : { kind: 'refused', outcome: started.outcome };
}

/**
 * A callback that came back with `error` (the user cancelled, or the provider refused): the flow
 * expires unused, and the answer clears its binder cookie.
 */
export async function cancelledFlowPage(
  state: string | null,
  message: string,
  back: string | null = null,
  deviceRecoveryApprovalSession: string | null = null,
  clearBinder = true
): Promise<Response> {
  const response = messagePage(
    'Sign in to Kilo',
    message,
    400,
    back,
    deviceRecoveryApprovalSession
  );
  if (clearBinder && state !== null && isRandomCredential(state)) {
    response.headers.append('Set-Cookie', clearedFlowCookie(flowCookieName(await sha256(state))));
  }
  return response;
}

/**
 * What a renewal's failure page may do about the session it was bound to: offer the sign-out form
 * only for that exact session, and keep the bare `/device` link away from a session the page could
 * not verify (or one that is the renewal's own), since either would start the same sign-in again.
 */
type RenewalRecovery = { recovery: string | null; suppressBack: boolean };

async function renewalRecovery(
  methods: SignInMethods,
  binding: DeviceRenewalBinding,
  cookie: string
): Promise<RenewalRecovery> {
  const tokenHash = await sha256(cookie);
  let live: { sessionId: string; accountId: string } | null | undefined;
  try {
    live = await methods.store(async store =>
      store.readRenewalSession === undefined ? undefined : await store.readRenewalSession(tokenHash)
    );
  } catch (error) {
    classifyFailure(error, 'signin_renewal_session');
    // Unverifiable: no form, and no way back into the loop this renewal came from.
    return { recovery: null, suppressBack: true };
  }
  if (live === undefined) return { recovery: null, suppressBack: true };
  if (live === null) return { recovery: null, suppressBack: false };
  if (live.sessionId !== binding.sessionId || live.accountId !== binding.accountId)
    return { recovery: null, suppressBack: false };
  return { recovery: await approvalSession(cookie), suppressBack: true };
}

/**
 * The session-bound recovery form for a callback that never reached `finishFlow` (the provider
 * reported an error instead of a code): only a flow whose stored return path is a device renewal
 * gets one, and only while the browser still carries the session it was bound to.
 */
export async function deviceRecoveryOfRequest(
  request: Request,
  methods: SignInMethods,
  state: string | null
): Promise<string | null> {
  if (state === null || !isRandomCredential(state)) return null;
  const stateHash = await sha256(state);
  const binder = flowBinder(request, flowCookieName(stateHash), true);
  if (binder === null) return null;
  const binderHash = await sha256(binder);
  let binding: DeviceRenewalBinding | null = null;
  try {
    const flow = await methods.store(store => store.readFlow(stateHash, binderHash, 'workos'));
    if (flow === null) return null;
    const renewal = readDeviceRenewal(flow.returnTo);
    if (renewal?.kind !== 'bound') return null;
    binding = renewal.binding;
  } catch (error) {
    classifyFailure(error, 'signin_renewal_flow_read');
    return null;
  }
  if (binding === null) return null;
  const cookie = sessionCookieValue(request);
  if (cookie === null) return null;
  return (await renewalRecovery(methods, binding, cookie)).recovery;
}

/**
 * A log line for a sign-in that ended without a session; ids and outcomes only, plus the
 * privacy-safe network context the request came from.
 */
export function signInOutcomeLine(
  method: string,
  provider: string | null,
  outcome: string,
  geo?: ClientGeoContext
): Record<string, unknown> {
  return { event: 'uts.signin.outcome', method, provider, outcome, ...(geo ?? {}) };
}

export async function logSignInOutcome(
  request: Request,
  method: string,
  provider: string | null,
  outcome: string,
  hashKey?: string
): Promise<void> {
  console.log(
    JSON.stringify(
      signInOutcomeLine(method, provider, outcome, await clientGeoContext(request, { hashKey }))
    )
  );
}

/**
 * Provider and SSO callbacks verify the stored flow and browser binder before redeeming the code,
 * then consume the matching flow atomically to sign in or link.
 */
export async function finishFlow(
  request: Request,
  methods: SignInMethods,
  provider: FlowProvider,
  state: string | null,
  identityOf:
    | ((secrets: {
        verifier: string;
        nonce: string;
        /** The flow's start, when its request needs an authentication newer than that. */
        reauthenticatedSince?: Date;
      }) => Promise<IdentityResult>)
    | null
): Promise<Response> {
  const cancelled = (
    back: string | null = appSignInHref(methods.config.environment),
    clearBinder = true
  ) =>
    cancelledFlowPage(
      state,
      provider === 'workos'
        ? 'The single sign-on was not completed.'
        : 'The sign-in was not completed.',
      back,
      null,
      clearBinder
    );
  if (state === null || !isRandomCredential(state))
    return identityOf === null
      ? cancelled()
      : refusalPage('invalid_state', null, null, appSignInHref(methods.config.environment));
  const stateHash = await sha256(state);
  const cookieName = flowCookieName(stateHash);
  const cleared = clearedFlowCookie(cookieName);
  const withCleared = (response: Response): Response => {
    response.headers.append('Set-Cookie', cleared);
    return response;
  };
  const callbackPath = new URL(request.url);
  const resolve = methods.resolve;
  const create = methods.create;
  const binder = flowBinder(request, cookieName, provider === 'workos');
  if (binder === null) {
    // No binder matched this callback, so no flow is this request's to end: clearing a
    // binder cookie here could kill an unrelated in-progress sign-in in another tab.
    if (identityOf === null) return cancelled(undefined, false);
    await logSignInOutcome(request, 'flow', provider, 'no_binder', methods.clientGeoHashKey);
    return refusalPage('invalid_state', null, null, appSignInHref(methods.config.environment));
  }
  const cliOrgSso = readCliOrgSsoBinder(binder);
  const binderHash = await sha256(binder);
  // A retryable store failure happens before the provider code is exchanged: keep the binder
  // cookie so the callback can be retried. Only a terminal failure ends it.
  const storeFailurePage = (error: unknown, endpoint: string): Response => {
    if (classifyFailure(error, endpoint) === 'retryable')
      // A `form_post` callback (Apple) cannot be retried by a GET link to the same URL: it would
      // only answer 405. Restart from a fresh sign-in instead; a GET callback retries itself.
      return request.method === 'POST'
        ? unavailablePage(true, null, null, appSignInHref(methods.config.environment))
        : unavailablePage(true, `${callbackPath.pathname}${callbackPath.search}`);
    return withCleared(
      unavailablePage(false, null, null, appSignInHref(methods.config.environment))
    );
  };
  let flow;
  try {
    flow = await methods.store(store => store.readFlow(stateHash, binderHash, provider));
  } catch (error) {
    return storeFailurePage(error, 'signin_flow_read');
  }
  // A cancelled callback (no identity) has no stored back target without its flow, so it returns
  // to a fresh sign-in on the app; an expired one gets the cancellation page exactly as before.
  if (flow === null) {
    // The callback matched no live flow, so it ends nothing: the binder cookie it carries
    // may belong to an unrelated in-progress sign-in, and a stale binder expires by Max-Age.
    if (identityOf === null) return await cancelled(undefined, false);
    return refusalPage('invalid_state', null, null, appSignInHref(methods.config.environment));
  }
  // An automatic device renewal is bound in its stored return path (never a browser cookie), and
  // its callback must carry the initiating session: a signed-out browser cancels the renewal
  // here, before the provider's code is spent.
  const rawReturnTo = flow.returnTo;
  const renewal = readDeviceRenewal(rawReturnTo);
  const storedReturnTo = renewal?.returnTo ?? rawReturnTo;
  // A `kilo-web` link returns to its app page on the app origin, never to an issuer path.
  const webLinkPath = flow.intent === 'link' ? readAppLinkReturnTo(rawReturnTo) : null;
  const webLinkOrigin = webLinkPath === null ? null : appOriginOf(methods.config.environment);
  const webLink =
    webLinkPath === null || webLinkOrigin === null
      ? null
      : { appOrigin: webLinkOrigin, returnPath: webLinkPath };
  const webLinkBack =
    webLink === null ? null : appLinkUrl(webLink.appOrigin, webLink.returnPath, {});
  const currentSession = sessionCookieValue(request);
  // A failed renewal gets the one way out that cannot bounce: end the session it was bound to and
  // sign in again. Only that session's cookie may be offered: another tab's session must not be
  // signed out by a page this renewal did not start.
  const binding = renewal?.kind === 'bound' ? renewal.binding : null;
  // The recovery lookup reads the session store, so a successful renewal never needs it: defer
  // it until a failure page asks for the form or the suppressed back link, and share one result
  // across every page decision in this callback.
  let bound: Promise<RenewalRecovery> | undefined;
  const boundState = () =>
    (bound ??=
      binding !== null && currentSession !== null
        ? renewalRecovery(methods, binding, currentSession)
        : Promise.resolve({ recovery: null, suppressBack: false }));
  const deviceRecovery = async () => (await boundState()).recovery;
  const pageBack = async (path: string | null) => {
    const recovery = await boundState();
    return webLinkBack ?? (recovery.suppressBack || path === null ? null : plainReturnPath(path));
  };
  if (renewal?.kind === 'invalid')
    return withCleared(
      refusalPage('invalid_state', await pageBack(storedReturnTo), await deviceRecovery())
    );
  if (renewal?.kind === 'bound' && currentSession === null)
    return withCleared(refusalPage('invalid_state', plainReturnPath(storedReturnTo)));
  const currentSessionTokenHash =
    renewal?.kind === 'bound' && currentSession !== null ? await sha256(currentSession) : undefined;
  const sessionBeforeSso = cliOrgSso === null ? null : currentSession;
  if (cliOrgSso !== null && sessionBeforeSso === null) {
    return withCleared(
      refusalPage('invalid_state', null, null, appSignInHref(methods.config.environment))
    );
  }
  if (identityOf === null && sessionBeforeSso !== null) {
    return redirectWithCookies(cliOrgSsoReturnTo(storedReturnTo, sessionBeforeSso, 'denied'), [
      cleared,
    ]);
  }
  if (identityOf === null)
    return cancelledFlowPage(
      state,
      provider === 'workos'
        ? 'The single sign-on was not completed.'
        : 'The sign-in was not completed.',
      await pageBack(storedReturnTo),
      await deviceRecovery()
    );
  const { verifier, nonce } = await flowSecrets(binder);
  const reauthenticate = flow.intent === 'sign_in' && requiresReauthentication(storedReturnTo);
  // The address an email sign-in proved in this browser for this same request, whose account still
  // needs one of its own providers. It is the new authentication, so the provider proves none.
  const mailboxProof =
    flow.intent === 'sign_in' && provider !== 'workos' && methods.email.status === 'on'
      ? await readMailboxProof(request, methods.email.hashKey, storedReturnTo)
      : null;
  const secrets = {
    verifier,
    nonce,
    ...(reauthenticate && mailboxProof === null
      ? { reauthenticatedSince: flow.startedAt ?? new Date() }
      : {}),
  };
  const connection = flow.connection;
  let callbackAuthority: OrgAuthority | null = null;
  if (provider === 'workos' && connection !== null) {
    // Check the named connection's live authority before the provider's single-use code is spent.
    // An outage here leaves the code unspent and keeps the binder cookie, so the same callback can
    // run again; spending the code first would leave only a dead retry.
    try {
      callbackAuthority = (await methods.ssoAuthorityOf?.(connection)) ?? null;
    } catch (error) {
      classifyFailure(error, 'signin_authority');
      return unavailablePage(true, await pageBack(storedReturnTo), await deviceRecovery());
    }
    if (callbackAuthority === null || callbackAuthority.kind === 'unavailable') {
      return unavailablePage(true, await pageBack(storedReturnTo), await deviceRecovery());
    }
    if (
      callbackAuthority.kind !== 'ok' ||
      flow.appOrganizationId !== callbackAuthority.appOrganizationId ||
      flow.organization !== callbackAuthority.workosOrganizationId ||
      !callbackAuthority.workosConnectionIds.includes(connection)
    ) {
      if (sessionBeforeSso !== null) {
        return redirectWithCookies(cliOrgSsoReturnTo(storedReturnTo, sessionBeforeSso, 'refused'), [
          cleared,
        ]);
      }
      return withCleared(
        refusalPage('sso_refused', await pageBack(storedReturnTo), await deviceRecovery())
      );
    }
  }
  // Each flow may ask the provider for an identity at most twice. The count commits on its own,
  // so no transaction stays open across the provider call.
  let counted: boolean;
  try {
    counted = await methods.store(store =>
      store.reserveExchangeAttempt(stateHash, binderHash, provider)
    );
  } catch (error) {
    return storeFailurePage(error, 'signin_flow_exchange');
  }
  if (!counted)
    return withCleared(
      refusalPage('invalid_state', await pageBack(storedReturnTo), await deviceRecovery())
    );
  const identity = await identityOf(secrets);
  if (identity.status === 'failed') {
    const { kind, reason } = identity.failure;
    console.error(JSON.stringify({ event: 'uts.signin.provider_failed', provider, kind, reason }));
    if (sessionBeforeSso !== null) {
      return redirectWithCookies(
        cliOrgSsoReturnTo(
          storedReturnTo,
          sessionBeforeSso,
          kind === 'retryable' ? 'unavailable' : 'refused'
        ),
        [cleared]
      );
    }
    const back = await pageBack(storedReturnTo);
    const recovery = await deviceRecovery();
    return withCleared(
      kind === 'retryable'
        ? upstreamFailurePage(true, back, identity.failure.retryAfterSeconds, recovery)
        : kind === 'denied'
          ? refusalPage('provider_refused', back, recovery)
          : kind === 'stale'
            ? refusalPage('reauthentication_required', back, recovery)
            : upstreamFailurePage(false, back, 2, recovery)
    );
  }
  // A bound renewal is settled server-side against its initiating session and account, so it
  // needs no resolver and may not create or link an account.
  let expectedAccount: string | undefined;
  let prefetchedMethod: CompleteFlowInput['prefetchedMethod'];
  const proved = identity.identity;
  // The provider answered now: a proof Web records carries this instant, not its own lock time.
  const observedAt = new Date().toISOString();
  const email = proved.emailProven ? (proved.email ?? undefined) : undefined;
  if (
    renewal?.kind !== 'bound' &&
    flow.intent === 'sign_in' &&
    cliOrgSso === null &&
    resolve !== undefined
  ) {
    try {
      expectedAccount = await methods.store(async store => {
        const readOwner = store.localSignInOwnerAccount;
        if (readOwner === undefined) return await store.localSignInOwner(provider, proved.subject);
        const owner = await readOwner(provider, proved.subject);
        prefetchedMethod = owner;
        return owner?.id;
      });
      if (expectedAccount === undefined) {
        let result;
        if (provider === 'workos') {
          const workos = methods.settings.sso;
          const domain = ssoDomain(proved.email);
          if (
            workos.status !== 'on' ||
            callbackAuthority === null ||
            callbackAuthority.kind !== 'ok' ||
            domain === '' ||
            !proved.email ||
            !proved.workosConnectionId ||
            !proved.workosOrganizationId ||
            !flow.appOrganizationId ||
            flow.connection === null ||
            flow.connection !== proved.workosConnectionId ||
            flow.organization !== proved.workosOrganizationId ||
            !callbackAuthority.verifiedDomains.includes(domain)
          ) {
            return withCleared(
              refusalPage('sso_refused', await pageBack(storedReturnTo), await deviceRecovery())
            );
          }
          result = await resolve({
            provider,
            subject: proved.subject,
            connection: proved.workosConnectionId,
            organization: proved.workosOrganizationId,
            domain,
            email: proved.email,
            appOrganizationId: flow.appOrganizationId,
            clientId: workos.clientId,
            clientIp: requestNetwork(request).clientIp ?? undefined,
            ...(proved.profile?.name ? { name: proved.profile.name } : {}),
            ...(proved.profile?.imageUrl ? { imageUrl: proved.profile.imageUrl } : {}),
          });
        } else {
          result = await resolve(
            { provider, subject: proved.subject, emailHint: email },
            {
              providerClientId: proved.profile?.clientId,
              observedAt,
              ...(methods.email.status === 'on' ? { mailboxRecovery: 'offer' } : {}),
              oauthStepUp: true,
            }
          );
        }
        if (result.outcome !== 'ready') {
          if (
            result.outcome === 'mailbox_unverified' &&
            provider !== 'workos' &&
            methods.email.status === 'on' &&
            result.accountId !== undefined
          ) {
            const accountId = result.accountId;
            const proof = mailboxProof;
            const local =
              proof === null || proof.claims.accountId !== accountId
                ? null
                : await methods.store(store => store.localSignInOwner('email', proof.claims.email));
            if (proof !== null && local !== null && (local === undefined || local === accountId)) {
              const refusedWith = (response: Response) => {
                logStepUp('mailbox_proof_refused', provider);
                response.headers.append('Set-Cookie', CLEARED_MAILBOX_PROOF);
                return withCleared(response);
              };
              // The earlier of the two proofs bounds the reset cutoff the settlement checks.
              const at =
                Date.parse(proof.claims.observedAt) <= Date.parse(observedAt)
                  ? proof.claims.observedAt
                  : observedAt;
              const settled = await resolve(
                { provider, subject: proved.subject },
                {
                  observedAt: at,
                  mailboxRecovery: { accountId, email: proof.claims.email },
                }
              );
              if (
                settled.outcome === 'retry' ||
                settled.outcome === 'mailbox_unverified' ||
                (settled.outcome === 'ready' && settled.mailboxRecovery !== true)
              ) {
                logStepUp('mailbox_proof_retry', provider);
                return withCleared(
                  unavailablePage(true, await pageBack(storedReturnTo), await deviceRecovery())
                );
              }
              if (settled.outcome === 'sso_required')
                return refusedWith(
                  lazyImportRefusal(
                    'sso_required',
                    storedReturnTo,
                    proof.claims.email,
                    false,
                    'signup_unavailable',
                    methods.settings.sso.status === 'on',
                    provider
                  )
                );
              if (settled.outcome !== 'ready' || settled.accountId !== accountId)
                return refusedWith(
                  refusalPage(
                    (settled.outcome === 'refused' ? settled.reason : undefined) ?? 'link_required',
                    await pageBack(storedReturnTo),
                    await deviceRecovery()
                  )
                );
              const sessionToken = randomCredential();
              const sessionTokenHash = await sha256(sessionToken);
              const signedIn = await methods.store(async store =>
                (await store.consumeFlow(stateHash, binderHash, provider))
                  ? store.finishResolvedEmail({
                      environment: methods.config.environment,
                      sessionTokenHash,
                      ...(await replacedSession(request)),
                      network: requestNetwork(request),
                      proof: {
                        outcome: 'redeemed_email',
                        email: proof.claims.email,
                        returnTo: storedReturnTo,
                        turnstilePassed: false,
                        bound: true,
                        mailboxRecovery: proof.sealed,
                      },
                      method: proof.claims.method,
                      provenAuthTime: new Date(proof.claims.observedAt),
                      expectedAccount: accountId,
                      recoveryObservedAt: at,
                    })
                  : null
              );
              if (signedIn === null)
                return refusedWith(refusalPage('invalid_state', null, await deviceRecovery()));
              if (signedIn.outcome !== 'signed_in')
                return refusedWith(
                  refusalPage(
                    signedIn.outcome === 'account_missing'
                      ? 'link_required'
                      : signedIn.outcome === 'invalid_code' || signedIn.outcome === 'invalid_link'
                        ? 'invalid_link'
                        : signedIn.outcome,
                    await pageBack(storedReturnTo),
                    await deviceRecovery()
                  )
                );
              logStepUp('mailbox_proof_settled', provider);
              const back = continuedReturnPath(signedIn.returnTo);
              return signedInRedirect(sessionToken, completedReturnPath(back.returnTo), 'email', [
                cleared,
                CLEARED_MAILBOX_PROOF,
                ...back.cookies,
              ]);
            }
            const recovery = await issueMailboxRecovery(methods.email.hashKey, {
              accountId: result.accountId,
              provider,
              subject: proved.subject,
              observedAt,
              stateHash,
              binderHash,
              returnTo: storedReturnTo,
            });
            if (recovery === null)
              return withCleared(unavailablePage(true, await pageBack(storedReturnTo)));
            const response = emailRecoveryPage(
              'Enter the email address on your Kilo account. Then open the link or enter the code in this browser to finish signing in.',
              ssoReturnPath(storedReturnTo),
              null,
              recovery.selector
            );
            response.headers.append('Set-Cookie', recovery.cookie);
            return withCleared(response);
          }
          if (result.outcome === 'email_in_use' && result.providers !== undefined) {
            const known = offeredStepUpProviders(methods, result.providers);
            // Without a proved address, only a provider that proves a new authentication can
            // finish a request for one; the refusal steers to the passkey and email sign-in.
            const offered =
              reauthenticate && mailboxProof === null
                ? known.filter(name => {
                    const settings = methods.settings.providers[name];
                    return settings.status === 'on' && provesReauthentication(settings.spec);
                  })
                : known;
            if (offered.length === 0) {
              logStepUp('email_in_use_step_up_unavailable', provider);
              return withCleared(
                refusalPage(
                  known.length === 0 ? 'link_required' : 'reauthentication_required',
                  await pageBack(storedReturnTo),
                  await deviceRecovery()
                )
              );
            }
            const dest = continuedReturnPath(storedReturnTo);
            const response = existingMethodsPage({
              tone: 'alert',
              status: 409,
              notice: `You already have a Kilo account with this email${email ? ` (${maskedAddress(email)})` : ''}. Continue with a sign-in method that account already uses.`,
              providers: offered,
              returnTo: returnPathOf(dest.returnTo),
              back: plainReturnPath(storedReturnTo),
            });
            for (const cookie of dest.cookies) response.headers.append('Set-Cookie', cookie);
            logStepUp('email_in_use_step_up', provider);
            return withCleared(response);
          }
          const profile = proved.profile;
          // A proven identity with no account gets the create card, and only where the card's
          // Turnstile check is configured: an OAuth create is never ungated.
          if (
            result.outcome === 'missing' &&
            create !== undefined &&
            provider !== 'workos' &&
            proved.emailProven &&
            email !== undefined &&
            profile !== undefined &&
            profile.clientId.length > 0 &&
            methods.turnstile !== undefined
          ) {
            const vercelJa4 = await provedSignupJa4(request, methods, storedReturnTo);
            const pending = await methods.store(store =>
              store.beginSignUp({
                environment: methods.config.environment,
                provider,
                subject: proved.subject,
                email,
                emailProven: true,
                method: 'oauth',
                // The card's own POST passes Turnstile with the create action.
                turnstilePassed: false,
                returnTo: storedReturnTo,
                clientId: profile.clientId,
                hostedDomain: provider === 'google' ? (profile.hostedDomain ?? null) : null,
                name: profile.name ?? null,
                imageUrl: profile.imageUrl ?? null,
                ...(vercelJa4 === undefined ? {} : { vercelJa4 }),
                ...(proved.issuer === undefined ? {} : { providerIssuer: proved.issuer }),
                ...(proved.sid === undefined ? {} : { providerSid: proved.sid }),
                ...(flow.createdAt === undefined ? {} : { flowStartedAt: flow.createdAt }),
                // An email proof names an existing account, so it dates no new one.
                ...(proved.authenticatedAt === undefined
                  ? {}
                  : { provenAuthTime: proved.authenticatedAt }),
              })
            );
            if (pending === null)
              await logSignInOutcome(
                request,
                'flow',
                provider,
                'logged_out',
                methods.clientGeoHashKey
              );
            return withCleared(signUpRedirect(pending, await pageBack(storedReturnTo)));
          }
          return withCleared(
            lazyImportRefusal(
              result.outcome,
              storedReturnTo,
              email,
              methods.email.status === 'on',
              !proved.emailProven || email === undefined
                ? 'unverified_email'
                : 'signup_unavailable',
              methods.settings.sso.status === 'on',
              provider,
              result.outcome === 'refused' ? result.reason : undefined
            )
          );
        }
        expectedAccount = result.accountId;
      }
    } catch (error) {
      return withCleared(
        unavailablePage(
          classifyFailure(error, 'signin_resolve') === 'retryable',
          await pageBack(storedReturnTo),
          await deviceRecovery()
        )
      );
    }
  }
  if (webLink !== null && provider !== 'workos' && methods.link !== undefined) {
    const linked = await finishWebLink(
      request,
      methods,
      methods.link,
      provider,
      { stateHash, binderHash },
      proved,
      observedAt,
      webLink,
      cleared
    );
    if (linked !== null) return linked;
  }
  // WorkOS states no authentication time: its flow asked the identity provider for a new one.
  let provenAuthTime =
    provider === 'workos' && reauthenticate ? new Date() : proved.authenticatedAt;
  if (mailboxProof !== null) {
    // Only the account that proved the mailbox can inherit its authentication time.
    const provedAccount = mailboxProof.claims.accountId;
    if (reauthenticate) expectedAccount ??= provedAccount;
    if (expectedAccount === provedAccount) {
      // The proof lives 10 minutes, so a request may ask for an authentication newer than it.
      provenAuthTime = new Date(mailboxProof.claims.observedAt);
    } else if (reauthenticate) {
      const refused = refusalPage(
        'reauthentication_required',
        await pageBack(storedReturnTo),
        await deviceRecovery()
      );
      refused.headers.append('Set-Cookie', CLEARED_MAILBOX_PROOF);
      return withCleared(refused);
    }
  }
  const sessionToken = randomCredential();
  let result;
  try {
    result = await methods.store(async store =>
      store.completeFlow({
        environment: methods.config.environment,
        stateHash,
        binderHash,
        provider,
        identity: identity.identity,
        sessionTokenHash: await sha256(sessionToken),
        ...(await replacedSession(request)),
        ...(provenAuthTime === undefined ? {} : { provenAuthTime }),
        expectedAccount,
        ...(prefetchedMethod === undefined ? {} : { prefetchedMethod }),
        ...(provider === 'workos' &&
        connection !== null &&
        callbackAuthority !== null &&
        proved.workosConnectionId === connection
          ? { authority: callbackAuthority }
          : {}),
        ...(currentSessionTokenHash === undefined ? {} : { currentSessionTokenHash }),
        ...(cliOrgSso === null || sessionBeforeSso === null
          ? {}
          : {
              cliOrgSso: { ...cliOrgSso, sessionTokenHash: await sha256(sessionBeforeSso) },
            }),
        ...(flow.intent === 'sign_in' && cliOrgSso === null ? { sessionSso: null } : {}),
        network: requestNetwork(request),
      })
    );
  } catch (error) {
    const failure = classifyFailure(error, 'signin_callback');
    if (sessionBeforeSso !== null && failure === 'retryable') {
      return redirectWithCookies(
        cliOrgSsoReturnTo(storedReturnTo, sessionBeforeSso, 'unavailable'),
        [cleared]
      );
    }
    return withCleared(
      unavailablePage(
        failure === 'retryable',
        await pageBack(storedReturnTo),
        await deviceRecovery()
      )
    );
  }
  if (sessionBeforeSso !== null && result.outcome !== 'signed_in') {
    await logSignInOutcome(request, 'flow', provider, result.outcome, methods.clientGeoHashKey);
    return redirectWithCookies(
      cliOrgSsoReturnTo(
        storedReturnTo,
        sessionBeforeSso,
        result.outcome === 'authority_unavailable' ? 'unavailable' : 'refused'
      ),
      [cleared]
    );
  }
  if (webLink !== null) {
    await logSignInOutcome(request, 'link', provider, result.outcome, methods.clientGeoHashKey);
    if (result.outcome === 'linked') {
      return webLinkLinked(webLink, provider, cleared);
    }
    if (result.outcome === 'authority_unavailable') {
      return withCleared(unavailablePage(true, webLinkBack));
    }
    const error =
      result.outcome === 'method_in_use' ? WEB_LINK_ERRORS.method_in_use : WEB_LINK_ERRORS.refused;
    return webLinkRedirect(webLink, { error }, [cleared]);
  }
  // A return path to the device page leaves with no code in it (src/signin/device/continuation.ts).
  switch (result.outcome) {
    case 'signed_in': {
      if (cliOrgSso !== null) {
        return signedInRedirect(
          sessionToken,
          cliOrgSsoReturnTo(result.returnTo, sessionToken, 'verified'),
          provider,
          [cleared]
        );
      }
      const back = continuedReturnPath(result.returnTo);
      const completed = completedReturnPath(
        back.returnTo,
        provider === 'workos' ? identity.identity.workosConnectionId : null
      );
      return signedInRedirect(sessionToken, completed, provider, [
        cleared,
        ...(mailboxProof === null ? [] : [CLEARED_MAILBOX_PROOF]),
        ...back.cookies,
      ]);
    }
    case 'linked': {
      const back = continuedReturnPath(result.returnTo);
      return redirectWithCookies(completedReturnPath(back.returnTo), [cleared, ...back.cookies]);
    }
    case 'account_missing':
      return withCleared(
        refusalPage('link_required', await pageBack(result.returnTo), await deviceRecovery())
      );
    case 'invalid_state':
      await logSignInOutcome(request, 'flow', provider, result.outcome, methods.clientGeoHashKey);
      return withCleared(refusalPage('invalid_state', null, await deviceRecovery()));
    case 'authority_unavailable':
      // The provider's code is already spent, so this callback cannot finish. End the binder so
      // the retry starts a fresh sign-in instead of replaying a dead callback.
      await logSignInOutcome(request, 'flow', provider, result.outcome, methods.clientGeoHashKey);
      return withCleared(
        unavailablePage(true, await pageBack(storedReturnTo), await deviceRecovery())
      );
    case 'sso_required': {
      await logSignInOutcome(request, 'flow', provider, result.outcome, methods.clientGeoHashKey);
      const address =
        provider !== 'workos' && proved.emailProven ? mailAddress(proved.email) : null;
      if (address !== null && methods.settings.sso.status === 'on') {
        return withCleared(
          ssoContinuationPage({ email: address, returnTo: ssoReturnPath(result.returnTo) })
        );
      }
      return withCleared(
        refusalPage(result.outcome, await pageBack(result.returnTo), await deviceRecovery())
      );
    }
    default:
      await logSignInOutcome(request, 'flow', provider, result.outcome, methods.clientGeoHashKey);
      return withCleared(
        refusalPage(result.outcome, await pageBack(result.returnTo), await deviceRecovery())
      );
  }
}
