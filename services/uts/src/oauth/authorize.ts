import {
  KILO_EXTENSION_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_EXTENSION_ORG_AGENT_SCOPES,
  OIDC_PROMPT_VALUES,
  UtsOAuthProviderSchema,
  type OAuthErrorCode,
  type UtsAcr,
  type UtsOAuthProvider,
  UTS_ACR_AAL1,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_RECOVERY_REQUEST_PARAM,
  UTS_BROWSER_SESSION_READ_SCOPE,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
  UTS_MAX_TOKENS_PER_CALL,
  type UtsAuthorizationDetails,
  WorkosConnectionIdSchema,
  acrOfAmr,
  acrSatisfies,
  audienceOfScope,
  firstPartyClient,
  isOidcScope,
  isPreregisteredThirdPartyClientId,
  parseAuthorizationDetails,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { AccessTokenKeys } from '../account/bearer';
import type { ClientAttesters } from '../attest/client-attestation';
import type { AttestationService } from '../attest/gate';
import type { DpopNonceRead } from './dpop-nonce';
import {
  browserRecoveryCodeChallenge,
  verifyBrowserRecoveryRequest,
  type ClientKeys,
} from '../bff/client-auth';
import type { WebClientDeps } from '../bff/deps';
import type { authMethod } from '../db/tables';
import type { UtsConfig } from '../env';
import type { GrantsAccess, IssueCodeInput } from '../grants/store';
import {
  type ScopeRegistry,
  accountOnlyRefusal,
  clientScopeRefusal,
  needsPerSessionMint,
  orgScopeRefusal,
} from '../scopes/policy';
import { requestNetwork } from '../signin/network';
import { isMailDomain, mailAddress } from '../signin/email/address';
import { isCliOrgPermissionPolicy } from '../subjects/selected-sso';
import {
  type ThirdPartyClients,
  publicClientRefusalDescription,
  publicUnknownClientDescription,
} from '../third-party/clients';
import {
  type ThirdPartyRedirectKind,
  isAllowedThirdPartyRedirect,
  matchesRegisteredThirdPartyRedirect,
  thirdPartyRedirectKind,
} from '../third-party/metadata';
import { base64url, randomCredential, sha256 } from '../token/credentials';
import {
  type FirstPartyClient,
  type RedirectRule,
  identifyClient,
  clientServedIn,
  isPreregisteredThirdPartyRedirect,
  isRegisteredRedirect,
  resolveWebRedirect,
} from './clients';
import { jktOfParameter } from './dpop';
import { RETRY_AFTER_SECONDS, classifyFailure, oauthError, temporarilyUnavailable } from './errors';
import { verifyIdTokenHint } from './id-token-hint';
import {
  acrRequestOf,
  audiencesOfResources,
  paramsOf,
  parseRequestedScopes,
  readForm,
  resourceTargetMismatch,
  targetMismatch,
} from './params';
import { CodeChallengeSchema } from './pkce';
import { type SealKey, isPushedRequestUri, resolvePushedRequest } from './pushed-request';
import { prefersHtml } from '../http-negotiation';
import { openContinuation, sealContinuation } from '../signin/continuation-seal';
import { uniqueCookie } from '../signin/cookies';
import {
  appOriginOf,
  escapeHtml,
  grantLimitDescription,
  ipv6LoopbackRedirectPage,
  page,
} from '../signin/pages';

/**
 * GET /authorize: OAuth 2.1 authorization code with PKCE S256 (design 5.4). The client id and the
 * redirect URI are checked first; an error there is shown to the user and never redirected
 * (RFC 6749 section 4.1.2.1). Every later error, and the code itself, goes back to the redirect
 * URI with `state` and `iss` (RFC 9207), except for third-party clients. Their errors are shown
 * until the user approves or denies the request. Otherwise a third party could make `/authorize`
 * an open redirector (RFC 9700 section 4.11.2).
 * The user's sign-in and consent come from the authorization hand-off, which the sign-in and
 * consent screens implement. A POST may carry the request in a form body beside its query
 * (OAuth 2.1 section 3.1); the hand-off's confirm page POSTs only its own fields to the URL.
 * A `request_uri` from `POST /par` (RFC 9126) stands for the request its client pushed there.
 */

/** `state` round-trips unchanged; a longer value is refused rather than cut. */
const MAX_STATE_LENGTH = 1024;

/**
 * The authorization request's parameters: a POST body naming one starts an authorization, while
 * a body without any is a hand-off page's own submission.
 */
const AUTHORIZATION_REQUEST_PARAMS: ReadonlySet<string> = new Set([
  'client_id',
  'redirect_uri',
  'response_type',
  'response_mode',
  'request',
  'request_uri',
  'state',
  'scope',
  'code_challenge',
  'code_challenge_method',
  'resource',
  'dpop_jkt',
  'org',
  'prompt',
  'sso',
  'domain',
  'login_hint',
  'provider',
  'connection_id',
  'max_age',
  'nonce',
  'acr_values',
  'authorization_details',
  'id_token_hint',
  UTS_BROWSER_RECOVERY_REQUEST_PARAM,
]);

/** OIDC Core 3.1.2.1 `nonce`: the bound the code's stored value keeps. */
const MAX_NONCE_LENGTH = 512;

/**
 * How long a sealed re-authentication cookie for `prompt=login`, `prompt=create`, `max_age` or an
 * `acr_values` step-up stays usable.
 */
const FRESH_AFTER_WINDOW_SECONDS = 10 * 60;
const FRESH_AFTER_WINDOW_MS = FRESH_AFTER_WINDOW_SECONDS * 1000;
const OIDC_REAUTH_COOKIE = '__Host-uts_oidc_reauth';
const OIDC_REAUTH_PURPOSE = 'uts.oidc.reauth.v1';
const OIDC_CREATE_REAUTH_PURPOSE = 'uts.oidc.create.v1';
const OIDC_MAX_AGE_PURPOSE = 'uts.oidc.max_age.v1';

const OidcReauthStampSchema = z.strictObject({
  clientId: z.string().min(1),
  codeChallenge: z.string().min(1),
  freshAfterMs: z.number().int().positive(),
});

async function readOidcReauthStamp(
  request: Request,
  key: Uint8Array,
  clientId: string,
  codeChallenge: string,
  nowMs: number,
  purpose: string
): Promise<number | null> {
  const raw = uniqueCookie(request.headers.get('Cookie'), OIDC_REAUTH_COOKIE);
  if (raw === null) return null;
  const plain = await openContinuation(key, purpose, raw);
  if (plain === null) return null;
  try {
    const parsed = OidcReauthStampSchema.safeParse(JSON.parse(plain));
    if (!parsed.success) return null;
    const { freshAfterMs } = parsed.data;
    if (
      parsed.data.clientId !== clientId ||
      parsed.data.codeChallenge !== codeChallenge ||
      freshAfterMs > nowMs ||
      freshAfterMs < nowMs - FRESH_AFTER_WINDOW_MS
    ) {
      return null;
    }
    return freshAfterMs;
  } catch {
    return null;
  }
}

async function oidcReauthSetCookie(
  key: Uint8Array,
  clientId: string,
  codeChallenge: string,
  freshAfterMs: number,
  purpose: string
): Promise<string> {
  const sealed = await sealContinuation(
    key,
    purpose,
    JSON.stringify({ clientId, codeChallenge, freshAfterMs })
  );
  return `${OIDC_REAUTH_COOKIE}=${sealed}; Path=/; Max-Age=${FRESH_AFTER_WINDOW_SECONDS}; Secure; HttpOnly; SameSite=Lax`;
}

/**
 * A verified `id_token_hint` as the request carries it from then on. An ID Token (about 7 KB) is
 * too long for a return path or a pushed request, so UTS replaces it in the request with this
 * sealed value, which holds the user the hint named and when the request arrived. `binding` ties it
 * to one request, and it opens for 10 minutes, so it is worth nothing in another request.
 */
const SEALED_HINT_PREFIX = 'uts-hint.';
const SEALED_HINT_PURPOSE = 'uts.oidc.id_token_hint.v1';

const SealedHintSchema = z.strictObject({
  binding: z.string(),
  subject: z.string().min(1),
  receivedAtMs: z.number().int().positive(),
});

type HintedRequest = {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  scopes: readonly string[];
};

async function hintBinding(request: HintedRequest): Promise<string> {
  const { clientId, codeChallenge, redirectUri, scopes } = request;
  return base64url(await sha256(JSON.stringify([clientId, codeChallenge, redirectUri, scopes])));
}

async function sealIdTokenHint(
  key: Uint8Array,
  request: HintedRequest,
  hint: { subject: string; receivedAtMs: number }
): Promise<string> {
  const binding = await hintBinding(request);
  const sealed = await sealContinuation(
    key,
    SEALED_HINT_PURPOSE,
    JSON.stringify({ binding, ...hint })
  );
  return `${SEALED_HINT_PREFIX}${sealed}`;
}

async function openIdTokenHint(
  key: Uint8Array,
  request: HintedRequest,
  value: string
): Promise<{ subject: string; receivedAtMs: number } | null> {
  const plain = await openContinuation(
    key,
    SEALED_HINT_PURPOSE,
    value.slice(SEALED_HINT_PREFIX.length)
  );
  if (plain === null) return null;
  let hint: z.infer<typeof SealedHintSchema>;
  try {
    hint = SealedHintSchema.parse(JSON.parse(plain));
  } catch {
    return null;
  }
  if (
    hint.receivedAtMs < Date.now() - FRESH_AFTER_WINDOW_MS ||
    hint.binding !== (await hintBinding(request))
  ) {
    return null;
  }
  return { subject: hint.subject, receivedAtMs: hint.receivedAtMs };
}

function clearOidcReauthCookie(): string {
  return `${OIDC_REAUTH_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

function withSetCookie(response: Response, cookie: string): Response {
  const headers = new Headers(response.headers);
  headers.append('Set-Cookie', cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const OIDC_PROMPTS: ReadonlySet<string> = new Set(OIDC_PROMPT_VALUES);

/** The OIDC Core 3.1.2.6 errors a `prompt=none` request answers instead of showing a page. */
type PromptNoneError = 'login_required' | 'consent_required' | 'interaction_required';

function isPromptNoneError(error: string): error is PromptNoneError {
  return (
    error === 'login_required' || error === 'consent_required' || error === 'interaction_required'
  );
}

/** A non-negative decimal integer of at most 13 digits (a Unix millisecond), or null. */
function decimalOf(value: string): number | null {
  return /^[0-9]{1,13}$/.test(value) ? Number(value) : null;
}

export type AuthorizingClient =
  | {
      kind: 'first_party';
      clientId: string;
      name: string;
      clientClass: FirstPartyClient['clientClass'];
      /** How the client receives the code; a private-use scheme needs a fresh sign-in. */
      redirectKind: RedirectRule['kind'];
    }
  | {
      kind: 'third_party';
      clientId: string;
      name: string;
      /**
       * How the client receives the code. Another app can claim a private-use scheme, so such a
       * request completes only from a page the user posts (RFC 8252 section 8.6).
       */
      redirectKind: ThirdPartyRedirectKind;
    }
  /**
   * The web BFF `kilo-web` (design 5.1): it receives its code on its exact HTTPS callback, with
   * PKCE S256 and no DPoP key, and authenticates at the token endpoint with a client assertion.
   */
  | { kind: 'confidential_web'; clientId: string; name: string };

/** A sign-in routing hint: context only, never authority. */
export type AuthorizationSignInHint =
  /** The SSO hint a Web or mobile sign-in may carry: show the company form first. */
  | {
      kind: 'sso';
      /** A lower-case company domain, or null when the hint named none (or an invalid one). */
      domain: string | null;
    }
  /** A mobile sign-in that names the provider to start at once, skipping the chooser. */
  | { kind: 'provider'; provider: UtsOAuthProvider };

/** What the hand-off shows and decides on. */
export type PendingAuthorization = {
  client: AuthorizingClient;
  redirectUri: string;
  /** Canonical: unique and in ascending byte order. */
  scopes: readonly string[];
  audiences: string[];
  /**
   * The RFC 8707 resources the request named, canonical: unique and in ascending byte order.
   * Absent when it named none. A third-party consent is given per resource set (CIMD 10.12).
   */
  resources?: readonly string[];
  /** The organization the client asked for (`org`), which the user may change. */
  orgHint: string | null;
  /** A confidential Web recovery must establish a sign-in after this Unix millisecond. */
  freshAfterMs?: number;
  /** The `kilo-web` sign-in's SSO routing hint, shown first on the sign-in page. */
  signInHint?: AuthorizationSignInHint;
  /**
   * OIDC Core 3.1.2.1 `login_hint`: a plain address the sign-in page's email fields start with.
   * Pre-fill only; it never selects, authenticates or restricts an account.
   */
  loginHint?: string;
  /**
   * The WorkOS connection an IdP-initiated sign-in names (`connection_id` on the Web sign-in
   * endpoint). The hand-off may start that connection's SSO flow at once; the callback still
   * checks the profile's connection, organization and verified domain.
   */
  ssoConnectionId?: string;
  /**
   * An OpenID Connect request (an OIDC scope): `promptNone` answers with an error instead of any
   * page (OIDC Core 3.1.2.6), and `freshAfterMs` (from `prompt=login`, `prompt=create` or
   * `max_age`) needs an authentication after that Unix millisecond (`oidcSignInMs`); `maxAge`
   * marks a request that named `max_age`. `promptCreate` (Initiating User Registration via OpenID
   * Connect 1.0) shows the account-creation page instead of the sign-in page, even over a live
   * session. `nonce` goes into the ID Token unchanged. `hintedUser` is the user a verified
   * `id_token_hint` named: another account's session never approves the request, and one that
   * signed in after `receivedAtMs`, so on the request's own sign-in page, refuses it.
   */
  oidc?: {
    promptNone: boolean;
    promptCreate?: true;
    maxAge?: true;
    freshAfterMs?: number;
    nonce: string | null;
    hintedUser?: { subject: string; receivedAtMs: number };
  };
  /**
   * RFC 9470 step-up (`acr_values` naming only levels above `aal1`): a session below `acr` that
   * signed in at or before the Unix millisecond `afterMs` signs in again, where a passkey reaches
   * the level. A newer session below it is approved, and `/authorize` answers
   * `unmet_authentication_requirements` instead of a code.
   */
  stepUp?: { acr: UtsAcr; afterMs: number };
  /**
   * The RFC 9396 `authorization_details` of a third-party request: the consent page shows them and
   * never approves them from an earlier consent, and the code carries them to the grant.
   */
  authorizationDetails?: UtsAuthorizationDetails;
};

/**
 * The time an OIDC request's `freshAfterMs` is compared with: when the user proved who they are,
 * which a silent provider sign-in never did. `prompt=create` alone asks for a new sign-in only,
 * because a provider that cannot prove an authentication can still create an account.
 */
export function oidcSignInMs(
  oidc: NonNullable<PendingAuthorization['oidc']>,
  signIn: { authTime: Date; provenAuthTime?: Date | null }
): number {
  const time =
    oidc.promptCreate === true && oidc.maxAge !== true ? signIn.authTime : signIn.provenAuthTime;
  return time?.getTime() ?? -Infinity;
}

type ApprovalSubject = {
  accountId: string;
  /** The browser session the user approved in, when there is one. */
  browserSessionId: string | null;
  authTime: Date;
  /** `BrowserSession.provenAuthTime` of the approving session. */
  provenAuthTime?: Date | null;
  amr: ReadonlyArray<(typeof authMethod.enumValues)[number]>;
  orgId: string | null;
};

/** A third-party approval names the consent it was given under (design 5.9). */
export type AuthorizationApproval = ApprovalSubject &
  (
    | { clientKind: 'first_party' }
    | { clientKind: 'third_party'; consentId: string; serviceAccountId?: string | null }
  );

export type HandoffResult =
  | { status: 'approved'; approval: AuthorizationApproval }
  | { status: 'denied' }
  | {
      status: 'refused';
      error: 'access_denied' | 'temporarily_unavailable' | 'server_error' | PromptNoneError;
    }
  /** The hand-off needs the user: its response (a sign-in or consent page) goes back as is. */
  | { status: 'interaction'; response: Response };

/**
 * The sign-in and consent hand-off: the sign-in pages' session (src/signin/handoff.ts) in a
 * deployed entry.
 */
export type AuthorizationHandoff = (
  request: Request,
  pending: PendingAuthorization
) => Promise<HandoffResult>;

export type AuthorizeDeps = {
  config: UtsConfig;
  grants: GrantsAccess;
  scopes: ScopeRegistry;
  handoff: AuthorizationHandoff;
  /** Third-party clients, either pre-registered or discovered (src/third-party/clients.ts). */
  clients: ThirdPartyClients;
  /** `kilo-web`'s key set: the client is served only where it is configured. */
  web: Pick<WebClientDeps, 'keys'>;
  /** Whether a client that needs device attestation is served here (src/attest/gate.ts). */
  attestation: AttestationService;
  /**
   * Server-side key that AES-GCM seals the `prompt=login`/`create`/`max_age=0`/step-up re-auth
   * cookie and the pushed authorization requests (src/oauth/pushed-request.ts), each under its own
   * purpose. Absent where it is not configured.
   */
  sealKey?: SealKey;
  /**
   * The signer key set an `id_token_hint` signature is checked under. Without it a request that
   * carries a hint answers `temporarily_unavailable`.
   */
  signerKeys?: AccessTokenKeys;
  /** Trusted client attesters for `attest_jwt_client_auth` on `POST /par`. */
  clientAttesters?: () => ClientAttesters;
  /** Memoized DPoP server-nonce state for `POST /par` `DPoP` headers and attestation challenges. */
  dpopNonce?: DpopNonceRead;
};

/** Marks a content-negotiated `/authorize` error so caches never serve one caller's shape to another. */
function withVary(response: Response): Response {
  response.headers.set('Vary', 'Accept, Sec-Fetch-Mode');
  return response;
}

const DIRECT_ERROR_COPY: Partial<Record<OAuthErrorCode, string>> = {
  invalid_request:
    'This sign-in request is malformed or names a return address Kilo does not trust, so it cannot continue. Return to Kilo and start sign-in again from the app.',
  invalid_client:
    'This app is not recognized by Kilo. Return to Kilo, and contact the app developer if you expected it to work.',
  unauthorized_client:
    'This app cannot sign in with a browser in this environment. Return to Kilo, and contact the app developer if you expected it to work.',
  invalid_scope:
    'This app asked for permissions Kilo cannot grant. Return to Kilo and start sign-in again, or contact the app developer.',
  unsupported_response_type:
    'This app asked for a sign-in response Kilo does not grant. Return to Kilo and start sign-in again from the app.',
  invalid_target:
    'This app asked to sign in to a service Kilo cannot grant. Return to Kilo and start sign-in again from the app.',
  invalid_authorization_details:
    'This app asked for detailed permissions Kilo cannot grant. Return to Kilo and start sign-in again, or contact the app developer.',
};

/** An error before the redirect URI is trusted: shown, never redirected. */
function directError(
  request: Request,
  appOrigin: string | null,
  error: OAuthErrorCode,
  description: string,
  status = 400,
  headers: Record<string, string> = {}
): Response {
  if (!prefersHtml(request)) return withVary(oauthError(error, status, description, headers));
  const explanation =
    status === 405
      ? 'This sign-in request uses a method Kilo does not accept. Open it from the app that started sign-in, or return to Kilo and start again.'
      : (DIRECT_ERROR_COPY[error] ??
        'This sign-in request cannot continue. Return to Kilo and start sign-in again from the app.');
  const detail =
    error === 'invalid_client' && description !== 'unknown client'
      ? `\n<p>${escapeHtml(description)}</p>`
      : '';
  const home =
    appOrigin === null
      ? ''
      : `\n<p><a class="button" href="${escapeHtml(appOrigin)}">Return to Kilo</a></p>`;
  const response = page(
    'Sign-in request',
    'message',
    `<p>${escapeHtml(explanation)}</p>${detail}${home}`,
    status
  );
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  response.headers.set('Referrer-Policy', 'no-referrer');
  return withVary(response);
}

/** A retryable pre-trust failure for a browser navigation: same status and `Retry-After`, a retry. */
function retryPage(
  request: Request,
  status: number,
  retryAfterSeconds: number,
  message: string
): Response {
  const retryUrl = new URL(request.url);
  // A POST retry must never replay as a bare GET `/authorize`, which could auto-approve an
  // existing consent: `prompt=consent` forces the user to review it again (src/third-party/consent.ts).
  if (request.method === 'POST') retryUrl.searchParams.set('prompt', 'consent');
  const retryHref = `${UTS_AUTHORIZE_PATH}${retryUrl.search}`;
  const minutes = Math.floor(retryAfterSeconds / 60);
  const seconds = retryAfterSeconds % 60;
  const wait =
    retryAfterSeconds >= 60
      ? `Wait ${minutes} minute${minutes === 1 ? '' : 's'}${seconds === 0 ? '' : ` and ${seconds} second${seconds === 1 ? '' : 's'}`}, then try again.`
      : `Wait ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}, then try again.`;
  const response = page(
    'Sign-in unavailable',
    'message',
    `<p>${escapeHtml(message)} ${escapeHtml(wait)}</p>\n<p><a class="button" href="${escapeHtml(retryHref)}">Try again</a></p>`,
    status
  );
  response.headers.set('Retry-After', String(retryAfterSeconds));
  response.headers.set('Referrer-Policy', 'no-referrer');
  return withVary(response);
}

/**
 * RFC 9126 section 2.3: a refused pushed request answers as the token endpoint does (RFC 6749
 * section 5.2), never at the redirect URI.
 */
function pushedRefusal(error: OAuthErrorCode, description: string): Response {
  if (error === 'temporarily_unavailable') {
    return oauthError(error, 503, description, { 'Retry-After': String(RETRY_AFTER_SECONDS) });
  }
  return oauthError(error, error === 'server_error' ? 500 : 400, description);
}

function redirect(location: URL): Response {
  return new Response(null, {
    status: 302,
    // RFC 9700 sections 4.2.2 and 4.2.4: the code and state never leak in a Referer.
    headers: {
      Location: location.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

type PushedAcceptance = (clientId: string, sealedHint: string | null) => Promise<Response>;

export async function handleAuthorize(request: Request, deps: AuthorizeDeps): Promise<Response> {
  return await authorize(request, deps, null);
}

/**
 * RFC 9126 section 2.1: checks the pushed `params` of `request` (a `POST /par`) by every rule
 * `/authorize` applies before its hand-off, and answers with `accept` (given the `client_id` the
 * request names and the sealed form of its `id_token_hint`, null without one) once they pass. A
 * refusal is JSON, never a page or a redirect: the check runs as a GET `/authorize` without the
 * caller's `Accept`, `Sec-Fetch-Mode` or cookies.
 */
export async function validatePushedAuthorization(
  request: Request,
  params: URLSearchParams,
  deps: AuthorizeDeps,
  accept: PushedAcceptance
): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const name of ['Accept', 'Sec-Fetch-Mode', 'Cookie']) headers.delete(name);
  const url = new URL(`${deps.config.endpoints.issuer}${UTS_AUTHORIZE_PATH}`);
  url.search = params.toString();
  return await authorize(new Request(url, { method: 'GET', headers }), deps, accept);
}

/** `pushed`: null for `/authorize`; for `/par`, what answers a request that passes every check. */
async function authorize(
  request: Request,
  deps: AuthorizeDeps,
  pushed: PushedAcceptance | null
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return directError(
      request,
      appOriginOf(deps.config.environment),
      'invalid_request',
      'use GET or POST',
      405,
      { Allow: 'GET, POST' }
    );
  }
  const originalUrl = new URL(request.url);
  // OAuth 2.1 section 3.1: `POST /authorize` carries `application/x-www-form-urlencoded` body
  // parameters beside any query, and a parameter sent in both counts as repeated. Same-origin
  // confirm/consent forms POST their own fields to `/authorize?<query>`; the hand-off reads those
  // from the body itself, so a POST with a query reads a copy.
  let effectiveRequest = request;
  let searchParams = originalUrl.searchParams;
  if (request.method === 'POST' && (originalUrl.search === '' || request.body !== null)) {
    const form = await readForm(originalUrl.search === '' ? request : request.clone());
    if (form.status === 'invalid') {
      return directError(
        request,
        appOriginOf(deps.config.environment),
        'invalid_request',
        form.description
      );
    }
    const merged = new URLSearchParams(originalUrl.searchParams);
    for (const [name, value] of form.searchParams) merged.append(name, value);
    searchParams = merged;
    if (
      originalUrl.search === '' ||
      [...form.searchParams.keys()].some(name => AUTHORIZATION_REQUEST_PARAMS.has(name))
    ) {
      const effectiveUrl = new URL(request.url);
      effectiveUrl.search = merged.toString();
      // Present the initiation as GET to the hand-off so an external POST never masquerades as a
      // same-origin confirm/consent submission; confirm/consent forms set `action` to this URL.
      effectiveRequest = new Request(effectiveUrl.toString(), {
        method: 'GET',
        headers: request.headers,
      });
    }
  }
  let params = paramsOf(searchParams);
  // RFC 9126 section 4: a pushed `request_uri` stands for its client's pushed request, whose
  // parameters replace every other one. It is spent here, so the hand-off sees (and its pages
  // return to) the pushed parameters as an ordinary request. Another `request_uri` stays refused
  // below as a request object reference.
  if (pushed === null && params.all('request_uri').some(isPushedRequestUri)) {
    const requestUri = params.one('request_uri');
    const pushedClientId = params.one('client_id');
    if (requestUri.status !== 'present' || pushedClientId.status !== 'present') {
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'invalid_request',
        'client_id and request_uri are required once'
      );
    }
    const resolution = await resolvePushedRequest(
      deps.grants,
      pushedClientId.value,
      requestUri.value,
      requestNetwork(request).clientIp,
      Date.now()
    );
    if (resolution.status === 'rate_limited') {
      return prefersHtml(effectiveRequest)
        ? retryPage(effectiveRequest, 429, resolution.retryAfterSeconds, 'Too many requests.')
        : withVary(
            oauthError(
              'temporarily_unavailable',
              429,
              'too many pushed requests from this network',
              { 'Retry-After': String(resolution.retryAfterSeconds) }
            )
          );
    }
    if (resolution.status === 'unavailable') {
      return prefersHtml(effectiveRequest)
        ? retryPage(
            effectiveRequest,
            503,
            RETRY_AFTER_SECONDS,
            'Sign-in is not available right now.'
          )
        : withVary(temporarilyUnavailable(RETRY_AFTER_SECONDS));
    }
    if (resolution.status === 'failed') {
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'server_error',
        'the authorization could not be completed',
        500
      );
    }
    if (resolution.status === 'refused') {
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'invalid_request',
        'request_uri is unknown, expired or already used'
      );
    }
    searchParams = resolution.params;
    const effectiveUrl = new URL(request.url);
    effectiveUrl.search = searchParams.toString();
    effectiveRequest = new Request(effectiveUrl.toString(), {
      method: 'GET',
      headers: request.headers,
    });
    params = paramsOf(searchParams);
  }

  const clientIdParam = params.one('client_id');
  const redirectParam = params.one('redirect_uri');
  if (clientIdParam.status !== 'present') {
    return directError(
      effectiveRequest,
      appOriginOf(deps.config.environment),
      'invalid_request',
      'client_id is required once'
    );
  }
  if (redirectParam.status === 'repeated') {
    return directError(
      effectiveRequest,
      appOriginOf(deps.config.environment),
      'invalid_request',
      'redirect_uri is required once'
    );
  }
  const identity = identifyClient(clientIdParam.value);
  const webClient = firstPartyClient(clientIdParam.value);
  let redirectUri: string;
  let client: AuthorizingClient;
  let webKeys: ClientKeys | undefined;
  let idTokenAlgUnserved = false;
  /** A refusal once the redirect URI is trusted: it goes back there (OAuth 2.1 section 4.1.2.1). */
  let unserved: { error: OAuthErrorCode; description: string } | null = null;
  if (identity.kind === 'first_party') {
    if (redirectParam.status === 'present') {
      redirectUri = redirectParam.value;
    } else if (identity.client.redirect.kind === 'private_use_scheme') {
      // OAuth 2.1 section 4.1.1: a client with exactly one registered redirect URI may omit it.
      redirectUri = identity.client.redirect.uri;
    } else {
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'invalid_request',
        'redirect_uri is required once'
      );
    }
    if (!isRegisteredRedirect(identity.client, redirectUri, deps.config)) {
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'invalid_request',
        'redirect_uri is not registered for this client'
      );
    }
    if (!clientServedIn(identity.client, deps.attestation.kind)) {
      if (deps.attestation.kind === 'refused' && deps.attestation.problems.length > 0) {
        console.error(
          JSON.stringify({
            event: 'uts.attestation.misconfigured',
            problems: deps.attestation.problems,
          })
        );
      }
      unserved = {
        error: 'unauthorized_client',
        description:
          'this client needs device attestation, which this environment is not configured to verify',
      };
    }
    client = {
      kind: 'first_party',
      clientId: identity.client.clientId,
      name: identity.client.name,
      clientClass: identity.client.clientClass,
      redirectKind: identity.client.redirect.kind,
    };
  } else if (identity.kind === 'third_party') {
    const resolved = await deps.clients(identity.clientId, requestNetwork(request).clientIp);
    if (resolved.kind === 'unavailable') {
      return prefersHtml(effectiveRequest)
        ? retryPage(
            effectiveRequest,
            503,
            resolved.retryAfterSeconds,
            'Sign-in is not available right now.'
          )
        : withVary(temporarilyUnavailable(resolved.retryAfterSeconds));
    }
    if (resolved.kind === 'rate_limited') {
      return prefersHtml(effectiveRequest)
        ? retryPage(effectiveRequest, 429, resolved.retryAfterSeconds, 'Too many requests.')
        : withVary(
            oauthError('temporarily_unavailable', 429, 'too many new clients from this network', {
              'Retry-After': String(resolved.retryAfterSeconds),
            })
          );
    }
    if (resolved.kind === 'refused')
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'invalid_client',
        publicClientRefusalDescription(resolved.reason),
        400
      );
    const record = resolved.client;
    if (!record.authorizationCode) {
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'unauthorized_client',
        'this client does not use authorization_code'
      );
    }
    const preregistered = isPreregisteredThirdPartyClientId(identity.clientId);
    if (redirectParam.status === 'absent') {
      // OAuth 2.1 section 4.1.1: a CIMD client with exactly one registered redirect URI may omit
      // `redirect_uri` at the authorization endpoint.
      if (
        preregistered ||
        record.redirectUris.length !== 1 ||
        !isAllowedThirdPartyRedirect(record.redirectUris[0])
      ) {
        return directError(
          effectiveRequest,
          appOriginOf(deps.config.environment),
          'invalid_request',
          'redirect_uri is required once'
        );
      }
      redirectUri = record.redirectUris[0];
    } else {
      redirectUri = redirectParam.value;
      const validRedirect = preregistered
        ? isPreregisteredThirdPartyRedirect(redirectUri)
        : matchesRegisteredThirdPartyRedirect(record.redirectUris, redirectUri);
      if (!validRedirect) {
        return directError(
          effectiveRequest,
          appOriginOf(deps.config.environment),
          'invalid_request',
          'redirect_uri is not registered for this client'
        );
      }
    }
    client = {
      kind: 'third_party',
      clientId: record.clientId,
      name: record.name,
      redirectKind: preregistered ? 'loopback' : thirdPartyRedirectKind(redirectUri),
    };
    idTokenAlgUnserved = record.idTokenAlgUnserved === true;
  } else if (webClient?.kind === 'confidential_web') {
    const resolution = resolveWebRedirect(webClient, deps.config.environment, redirectParam);
    if (resolution.status === 'required') {
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'invalid_request',
        'redirect_uri is required once'
      );
    }
    if (resolution.status === 'unregistered') {
      return directError(
        effectiveRequest,
        appOriginOf(deps.config.environment),
        'invalid_request',
        'redirect_uri is not registered for this client'
      );
    }
    redirectUri = resolution.redirectUri;
    const keySet = await deps.web.keys();
    if (keySet.status === 'ready') webKeys = keySet.keys;
    else unserved = { error: 'temporarily_unavailable', description: 'sign-in is not available' };
    client = { kind: 'confidential_web', clientId: webClient.clientId, name: webClient.name };
  } else {
    return directError(
      effectiveRequest,
      appOriginOf(deps.config.environment),
      'invalid_client',
      publicUnknownClientDescription(clientIdParam.value),
      400
    );
  }

  // The redirect URI is registered from here on; it is trusted before the hand-off only for a
  // first-party client, whose redirect URIs UTS itself lists.
  const stateParam = params.one('state');
  const state = stateParam.status === 'present' ? stateParam.value : null;
  const back = (outcome: Record<string, string>): Response => {
    const location = new URL(redirectUri);
    for (const [name, value] of Object.entries(outcome)) location.searchParams.set(name, value);
    if (state !== null) location.searchParams.set('state', state);
    location.searchParams.set('iss', deps.config.endpoints.issuer);
    // CSP3 `form-action` has no IPv6 literal syntax, so a POST response returning to `http://[::1]`
    // uses a minimal no-referrer bounce page instead of a 302 redirect.
    if (
      request.method === 'POST' &&
      location.protocol === 'http:' &&
      location.hostname === '[::1]'
    ) {
      return ipv6LoopbackRedirectPage(location);
    }
    return redirect(location);
  };
  const fail = (error: OAuthErrorCode, description: string): Response =>
    pushed === null
      ? back({ error, error_description: description })
      : pushedRefusal(error, description);
  /** An error before the hand-off. */
  const refuse = (error: OAuthErrorCode, description: string): Response => {
    if (client.kind !== 'third_party') return fail(error, description);
    const status = error === 'temporarily_unavailable' ? 503 : error === 'server_error' ? 500 : 400;
    const headers: Record<string, string> =
      error === 'temporarily_unavailable' ? { 'Retry-After': String(RETRY_AFTER_SECONDS) } : {};
    return directError(
      effectiveRequest,
      appOriginOf(deps.config.environment),
      error,
      description,
      status,
      headers
    );
  };

  if (stateParam.status === 'repeated' || (state !== null && state.length > MAX_STATE_LENGTH)) {
    return refuse('invalid_request', 'state must appear once and hold at most 1024 characters');
  }
  if (unserved !== null) return fail(unserved.error, unserved.description);
  // OAuth 2.0 Multiple Response Type Encoding Practices section 2.1 defines `response_mode`;
  // RFC 6749 section 4.1.2 and OIDC Core 1.0 section 3.1.2, whose error-response subsections
  // report an invalid request at the validated redirect URI in the default response mode for
  // `code`, which is `query`. Third-party clients still receive a direct pre-consent error via
  // `refuse`.
  const responseMode = params.one('response_mode');
  if (
    responseMode.status === 'repeated' ||
    (responseMode.status === 'present' && responseMode.value !== 'query')
  ) {
    return refuse('invalid_request', 'response_mode must be query');
  }
  // OIDC Core 1.0 sections 6.1 and 6.2: discovery publishes `request_parameter_supported: false`
  // and `request_uri_parameter_supported: false`, so requests carrying either parameter MUST be
  // refused with the corresponding error code rather than silently processing outer parameters.
  if (params.all('request').length > 0) {
    return refuse('request_not_supported', 'request objects are not supported');
  }
  if (params.all('request_uri').length > 0) {
    return refuse('request_uri_not_supported', 'request_uri is not supported');
  }
  // RFC 6749 section 4.1.2.1: a missing or repeated parameter is a malformed request; only a
  // single value other than `code` is an unsupported response type.
  const responseType = params.one('response_type');
  if (responseType.status !== 'present') {
    return refuse('invalid_request', 'response_type is required once');
  }
  if (responseType.value !== 'code') {
    return refuse('unsupported_response_type', 'response_type must be code');
  }
  const challenge = params.one('code_challenge');
  const method = params.one('code_challenge_method');
  if (
    challenge.status !== 'present' ||
    !CodeChallengeSchema.safeParse(challenge.value).success ||
    method.status !== 'present' ||
    method.value !== 'S256'
  ) {
    return refuse('invalid_request', 'PKCE with code_challenge_method S256 is required');
  }

  const scopeParam = params.one('scope');
  if (scopeParam.status === 'repeated') return refuse('invalid_request', 'scope must appear once');
  const maxScopes =
    client.kind === 'first_party' ? UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES : UTS_MAX_TOKENS_PER_CALL;
  const scopes =
    scopeParam.status === 'present' ? parseRequestedScopes(scopeParam.value, maxScopes) : null;
  if (scopes === null) {
    return refuse('invalid_scope', `scope must name at most ${maxScopes} UTS scopes once each`);
  }
  scopes.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const oidcRequested = scopes.some(isOidcScope);
  if (clientScopeRefusal(scopes, client, deps.scopes) !== null) {
    return refuse('invalid_scope', 'a requested scope is not registered for this client');
  }
  if (oidcRequested && idTokenAlgUnserved) {
    return refuse(
      'invalid_scope',
      'OpenID Connect scopes need an id_token_signed_response_alg of ML-DSA-87 or ES384'
    );
  }
  if (client.kind === 'confidential_web' && needsPerSessionMint(scopes, deps.scopes)) {
    return refuse('invalid_scope', 'a staff or step-up scope is minted only per browser session');
  }

  const resources = params.all('resource');
  // One spelling per resource set, so a consent given for it matches the same set named again in
  // another order or with repeats.
  const canonicalResources = [...new Set(resources)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // The web BFF's resource, when it names one, is the UTS issuer, whose account API its
  // bootstrap scope belongs to.
  if (
    client.kind === 'confidential_web' &&
    canonicalResources.some(resource => resource !== deps.config.endpoints.issuer)
  ) {
    return refuse('invalid_target', 'resource must be the UTS issuer');
  }
  if (canonicalResources.length > 16) {
    return refuse('invalid_target', 'the authorization names too many resources');
  }
  let audiences: string[];
  if (canonicalResources.length > 0) {
    const named = audiencesOfResources(canonicalResources, deps.config.environment);
    if (
      named === null ||
      targetMismatch(scopes, named) ||
      resourceTargetMismatch(scopes, canonicalResources, deps.config.environment)
    ) {
      return refuse(
        'invalid_target',
        'each resource must name a Kilo service that a scope belongs to'
      );
    }
    audiences = named;
  } else {
    audiences = [...new Set(scopes.map(audienceOfScope))];
    if (audiences.length > UTS_MAX_TOKENS_PER_CALL) {
      return refuse('invalid_target', 'the authorization names too many audiences');
    }
  }

  // RFC 9449 section 10: a first-party code is bound to the DPoP key of its later token request.
  const jktParam = params.one('dpop_jkt');
  let dpopJkt: Uint8Array | null = null;
  if (client.kind === 'first_party') {
    dpopJkt = jktParam.status === 'present' ? jktOfParameter(jktParam.value) : null;
    if (dpopJkt === null) return refuse('invalid_request', 'dpop_jkt is required for this client');
  } else if (jktParam.status !== 'absent') {
    return refuse('invalid_request', 'DPoP binding is available to first-party clients only');
  }

  // RFC 9396 section 5: a malformed `authorization_details`, or one naming a type UTS does not
  // support, answers `invalid_authorization_details`. Only a third-party grant carries details.
  const detailsParam = params.one('authorization_details');
  let authorizationDetails: UtsAuthorizationDetails | undefined;
  if (detailsParam.status === 'repeated') {
    return refuse('invalid_request', 'authorization_details must appear once');
  }
  if (detailsParam.status === 'present') {
    if (client.kind !== 'third_party') {
      return refuse(
        'invalid_authorization_details',
        'authorization_details is available to third-party clients only'
      );
    }
    const parsed = parseAuthorizationDetails(detailsParam.value);
    if (parsed === null) {
      return refuse(
        'invalid_authorization_details',
        'authorization_details must be a JSON array of supported authorization details'
      );
    }
    authorizationDetails = parsed;
  }

  const orgParam = params.one('org');
  const orgHint =
    orgParam.status === 'present' ? (z.uuid().safeParse(orgParam.value).data ?? null) : null;
  if (orgParam.status === 'repeated' || (orgParam.status === 'present' && orgHint === null)) {
    return refuse('invalid_request', 'org must be one organization id');
  }
  const isExtension = client.clientId === KILO_EXTENSION_CLIENT_ID;
  const cliOrgPermissionPolicy = isCliOrgPermissionPolicy(client.clientId, orgHint, scopes);
  const cannotAuthorize = () =>
    back({
      error: 'access_denied',
      error_description: 'the account cannot authorize',
      ...(cliOrgPermissionPolicy ? { error_reason: 'account_cannot_authorize' } : {}),
    });
  if (isExtension && orgHint !== null && (state === null || state.length === 0)) {
    return refuse('invalid_request', 'organization authorization requires state');
  }
  if (
    isExtension &&
    orgHint !== null &&
    (scopes.length !== KILO_EXTENSION_ORG_AGENT_SCOPES.length ||
      !KILO_EXTENSION_ORG_AGENT_SCOPES.every(scope => scopes.includes(scope)))
  ) {
    return refuse(
      'invalid_request',
      'organization authorization requires the extension Cloud Agent scopes'
    );
  }
  if (
    scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE) &&
    (client.kind !== 'third_party' || scopes.length !== 1 || orgHint === null)
  ) {
    return refuse(
      'invalid_scope',
      'request organization pending interactions separately for one organization'
    );
  }
  if (
    scopes.includes(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE) &&
    orgHint !== null &&
    scopes.length !== 1
  ) {
    return refuse(
      'invalid_scope',
      'this scope requires one selected organization and no other scope'
    );
  }
  if (
    orgHint !== null &&
    scopes.includes(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE) &&
    !state?.trim()
  ) {
    return refuse('invalid_request', 'state is required for selected organization authorization');
  }

  let recoveryRequest: string | undefined;
  let freshAfterMs: number | undefined;
  if (webKeys !== undefined) {
    if (
      searchParams.getAll('max_age').length > 0 ||
      searchParams.getAll('fresh_after').length > 0
    ) {
      return refuse('invalid_request', 'browser recovery requires a signed request');
    }
    const requestObject = params.one(UTS_BROWSER_RECOVERY_REQUEST_PARAM);
    if (requestObject.status !== 'absent') {
      if (
        requestObject.status !== 'present' ||
        scopes.length !== 1 ||
        scopes[0] !== UTS_BROWSER_SESSION_READ_SCOPE ||
        orgHint !== null
      ) {
        return refuse('invalid_request', 'invalid browser recovery request');
      }
      const proof = await verifyBrowserRecoveryRequest(
        requestObject.value,
        webKeys,
        `${deps.config.endpoints.issuer}${UTS_AUTHORIZE_PATH}`,
        Date.now()
      );
      if (proof === null || proof.state !== state || proof.codeChallenge !== challenge.value) {
        return refuse('invalid_request', 'invalid browser recovery request');
      }
      recoveryRequest = requestObject.value;
      freshAfterMs = proof.freshAfterMs;
    }
  }

  // OpenID Connect (OIDC Core 3.1.2.1): `nonce`, `prompt` and `max_age` count only beside an OIDC
  // scope; an OAuth request keeps ignoring them, and `prompt=consent` keeps its review retry.
  let oidc: PendingAuthorization['oidc'];
  let oidcReauthCookieToSet: string | null = null;
  let clearOidcReauth = false;
  let resolvedReauthFreshAfterMs: number | null = null;
  /**
   * The fresh-after stamp shared by `prompt=login`, `prompt=create`, `max_age` and `acr_values`
   * step-up: a sealed cookie bound to this client, challenge and purpose, or a fresh stamp sealed
   * into a cookie attached to an interaction response. A combined request reads and seals once.
   * The purpose also names a positive `max_age`, so a stamp of another prompt or another `max_age`
   * under the same challenge never relaxes this one.
   */
  let reauthPurpose = OIDC_REAUTH_PURPOSE;
  const reauthFreshAfterMs = async (nowMs: number): Promise<number | Response> => {
    const purpose = reauthPurpose;
    if (resolvedReauthFreshAfterMs !== null) return resolvedReauthFreshAfterMs;
    const sealKey = deps.sealKey;
    if (sealKey?.status !== 'on') {
      return refuse(
        'temporarily_unavailable',
        'the authorization service is temporarily unavailable'
      );
    }
    const stamped = await readOidcReauthStamp(
      effectiveRequest,
      sealKey.key,
      client.clientId,
      challenge.value,
      nowMs,
      purpose
    );
    if (stamped !== null) {
      clearOidcReauth = true;
      resolvedReauthFreshAfterMs = stamped;
    } else {
      resolvedReauthFreshAfterMs = nowMs;
      oidcReauthCookieToSet ??= await oidcReauthSetCookie(
        sealKey.key,
        client.clientId,
        challenge.value,
        nowMs,
        purpose
      );
    }
    return resolvedReauthFreshAfterMs;
  };
  if (oidcRequested) {
    const nonceParam = params.one('nonce');
    if (
      nonceParam.status === 'repeated' ||
      (nonceParam.status === 'present' &&
        (nonceParam.value.length > MAX_NONCE_LENGTH || /\p{Cc}/u.test(nonceParam.value)))
    ) {
      return refuse(
        'invalid_request',
        `nonce must appear once and hold at most ${MAX_NONCE_LENGTH} characters without control characters`
      );
    }
    const promptParam = params.one('prompt');
    const prompts = promptParam.status === 'present' ? promptParam.value.split(' ') : [];
    // Initiating User Registration via OpenID Connect 1.0 section 4: `create` beside another value
    // can ask for mutually exclusive things, so like `none` it stands alone.
    if (
      promptParam.status === 'repeated' ||
      new Set(prompts).size !== prompts.length ||
      prompts.some(prompt => !OIDC_PROMPTS.has(prompt)) ||
      (prompts.length > 1 && (prompts.includes('none') || prompts.includes('create')))
    ) {
      return refuse(
        'invalid_request',
        'prompt must be none or create alone, or any of login and consent once'
      );
    }
    const maxAgeParam = params.one('max_age');
    const maxAge = maxAgeParam.status === 'present' ? decimalOf(maxAgeParam.value) : null;
    if (
      maxAgeParam.status === 'repeated' ||
      (maxAgeParam.status === 'present' && maxAge === null)
    ) {
      return refuse('invalid_request', 'max_age must be one non-negative number of seconds');
    }
    const nowMs = Date.now();
    const promptNone = prompts.includes('none');
    const promptCreate = prompts.includes('create');
    const wantsLogin = prompts.includes('login') || promptCreate || maxAge === 0;
    if (promptCreate) reauthPurpose = OIDC_CREATE_REAUTH_PURPOSE;
    else if (!wantsLogin && maxAge !== null) reauthPurpose = OIDC_MAX_AGE_PURPOSE;
    if (maxAge !== null && maxAge > 0) reauthPurpose = `${reauthPurpose}:${maxAge}`;
    let oidcFreshAfterMs: number | undefined;
    // A pushed request stamps nothing: `/authorize` runs this once it resolves the request.
    if (wantsLogin && pushed === null) {
      if (promptNone) {
        // `prompt=none` with `max_age=0`: no existing session can satisfy a fresh login without
        // interaction, and any re-auth cookie is ignored.
        oidcFreshAfterMs = nowMs;
      } else {
        // OIDC Core 3.1.2.1 `prompt=login` / `max_age=0`, and `prompt=create`, whose account
        // creation a live session must not skip: stamp an AES-GCM sealed HttpOnly cookie
        // bound to `(clientId, codeChallenge)` when showing the sign-in page, so only a browser
        // that returned from THIS endpoint's own sign-in prompt with a newer sign-in passes.
        const freshAfter = await reauthFreshAfterMs(nowMs);
        if (freshAfter instanceof Response) return freshAfter;
        oidcFreshAfterMs = freshAfter;
      }
    }
    // A login already demanded at the stamp is newer than any `max_age` cutoff of that moment.
    if (!wantsLogin && maxAge !== null) {
      oidcFreshAfterMs = Math.max(0, nowMs - maxAge * 1000);
      if (!promptNone && pushed === null && deps.sealKey?.status === 'on') {
        // The cutoff moves on while the user reads the consent page, so a sign-in newer than the
        // sealed stamp of this request's first page counts too. The earlier of the two decides: a
        // session still within `max_age` never signs in again because of the stamp.
        const freshAfter = await reauthFreshAfterMs(nowMs);
        if (freshAfter instanceof Response) return freshAfter;
        oidcFreshAfterMs = Math.min(oidcFreshAfterMs, freshAfter);
      }
    }
    oidc = {
      promptNone,
      ...(promptCreate ? { promptCreate: true as const } : {}),
      ...(maxAge === null ? {} : { maxAge: true as const }),
      nonce: nonceParam.status === 'present' ? nonceParam.value : null,
      ...(oidcFreshAfterMs === undefined ? {} : { freshAfterMs: oidcFreshAfterMs }),
    };
  }
  // RFC 9470 section 4: `acr_values` names the levels the client accepts, weakest satisfying. A
  // request naming none UTS offers is refused at once; one that accepts only a higher level than
  // `aal1` sends a session below it to sign in again once, stamped like `prompt=login`, so a
  // sign-in that still misses the level ends in `unmet_authentication_requirements`, not a loop.
  const acrParam = params.one('acr_values');
  let requiredAcr: UtsAcr | null = null;
  if (acrParam.status === 'repeated') {
    return refuse('invalid_request', 'acr_values must appear once');
  }
  if (acrParam.status === 'present') {
    const acrRequest = acrRequestOf(acrParam.value);
    if (acrRequest.status === 'invalid') {
      return refuse(
        'invalid_request',
        'acr_values must be space-separated references, each once, of at most 1024 characters'
      );
    }
    if (acrRequest.status === 'unmet') {
      return refuse(
        'unmet_authentication_requirements',
        'none of the requested acr_values is offered'
      );
    }
    requiredAcr = acrRequest.acr;
  }
  let stepUp: PendingAuthorization['stepUp'];
  // A pushed request stamps nothing: `/authorize` runs this once it resolves the request.
  if (requiredAcr !== null && requiredAcr !== UTS_ACR_AAL1 && pushed === null) {
    const nowMs = Date.now();
    if (oidc?.promptNone === true) {
      stepUp = { acr: requiredAcr, afterMs: nowMs };
    } else {
      const freshAfter = await reauthFreshAfterMs(nowMs);
      if (freshAfter instanceof Response) return freshAfter;
      stepUp = { acr: requiredAcr, afterMs: freshAfter };
    }
  }
  /**
   * OIDC Core 3.1.2.6: a `prompt=none` error goes back to the client, except that a discovered
   * third-party client's redirect gets it only on HTTPS at the origin of its own `client_id`;
   * any other redirect sees the error here, so `/authorize` never redirects for an unvetted page
   * (RFC 9700 section 4.11.2). Dependency failures keep their 503/500 status when answered directly.
   */
  const promptNoneFail = (
    error:
      | PromptNoneError
      | 'temporarily_unavailable'
      | 'server_error'
      | 'unmet_authentication_requirements'
  ): Response => {
    const description =
      error === 'temporarily_unavailable'
        ? 'the authorization service is temporarily unavailable'
        : error === 'server_error'
          ? 'the authorization could not be completed'
          : error === 'unmet_authentication_requirements'
            ? 'the sign-in does not reach the requested authentication level'
            : 'the authorization needs the user';
    if (client.kind !== 'third_party' || isPreregisteredThirdPartyClientId(client.clientId)) {
      return fail(error, description);
    }
    let sameOrigin = false;
    try {
      const target = new URL(redirectUri);
      sameOrigin =
        target.protocol === 'https:' && target.origin === new URL(client.clientId).origin;
    } catch {
      sameOrigin = false;
    }
    if (sameOrigin) return fail(error, description);
    const status = error === 'temporarily_unavailable' ? 503 : error === 'server_error' ? 500 : 400;
    const headers: Record<string, string> =
      error === 'temporarily_unavailable' ? { 'Retry-After': String(RETRY_AFTER_SECONDS) } : {};
    return directError(
      effectiveRequest,
      appOriginOf(deps.config.environment),
      error,
      description,
      status,
      headers
    );
  };

  // OIDC Core 3.1.2.1 `id_token_hint`: the ID Token this request issues must name the hinted user
  // (3.1.2.2), so a hint UTS cannot verify, or one it issued to another client, is refused.
  let sealedHint: string | null = null;
  const hintParam = params.one('id_token_hint');
  if (oidc !== undefined && hintParam.status !== 'absent') {
    if (hintParam.status === 'repeated') {
      return refuse('invalid_request', 'id_token_hint must appear once');
    }
    const unavailable = () =>
      oidc?.promptNone === true
        ? promptNoneFail('temporarily_unavailable')
        : refuse('temporarily_unavailable', 'the authorization service is temporarily unavailable');
    const invalid = () =>
      refuse(
        'invalid_request',
        'id_token_hint is not an ID Token Kilo issued to this client, or this sign-in took too long'
      );
    const sealKey = deps.sealKey?.status === 'on' ? deps.sealKey.key : null;
    const hintedRequest = {
      clientId: client.clientId,
      codeChallenge: challenge.value,
      redirectUri,
      scopes,
    };
    if (hintParam.value.startsWith(SEALED_HINT_PREFIX)) {
      if (sealKey === null) return unavailable();
      const opened = await openIdTokenHint(sealKey, hintedRequest, hintParam.value);
      if (opened === null) return invalid();
      sealedHint = hintParam.value;
      oidc = { ...oidc, hintedUser: opened };
    } else {
      if (deps.signerKeys === undefined) return unavailable();
      const verified = await verifyIdTokenHint(hintParam.value, deps.config, deps.signerKeys);
      if (verified.status === 'unavailable') return unavailable();
      if (verified.status === 'retired') {
        return oidc.promptNone
          ? promptNoneFail('login_required')
          : refuse('invalid_request', 'id_token_hint is too old to verify; send it no longer');
      }
      if (verified.status === 'invalid' || verified.clientId !== client.clientId) return invalid();
      const hintedUser = { subject: verified.subject, receivedAtMs: Date.now() };
      oidc = { ...oidc, hintedUser };
      // `prompt=none` shows no page, so nothing carries its request further unless it is pushed.
      if (!oidc.promptNone || pushed !== null) {
        if (sealKey === null) return unavailable();
        sealedHint = await sealIdTokenHint(sealKey, hintedRequest, hintedUser);
        // The pages return to, and post to, the request with the sealed hint. As a GET: a request
        // that still carries the ID Token starts here, so it is no page's own submission.
        const sealedUrl = new URL(effectiveRequest.url);
        sealedUrl.searchParams.set('id_token_hint', sealedHint);
        effectiveRequest = new Request(sealedUrl.toString(), {
          method: 'GET',
          headers: effectiveRequest.headers,
        });
      }
    }
  }

  // Routing context only (design §4.3): the sign-in page may ask to show the company form
  // first, and a mobile app may name the provider it starts at once. A malformed or repeated
  // hint is dropped; it never changes the issuer, audience, organization, callback or return
  // host.
  let signInHint: AuthorizationSignInHint | undefined;
  let ssoConnectionId: string | undefined;
  const sso = params.one('sso');
  const domain = params.one('domain');
  const loginHintParam = params.one('login_hint');
  const loginHint =
    loginHintParam.status === 'present'
      ? (mailAddress(loginHintParam.value) ?? undefined)
      : undefined;
  const ssoHint: AuthorizationSignInHint | undefined =
    (sso.status === 'present' && sso.value === 'true') || domain.status === 'present'
      ? {
          kind: 'sso',
          domain:
            domain.status === 'present' && isMailDomain(domain.value)
              ? domain.value
              : (loginHint?.slice(loginHint.lastIndexOf('@') + 1) ?? null),
        }
      : undefined;
  const mobileClient = client.kind === 'first_party' && client.clientId === KILO_MOBILE_CLIENT_ID;
  if (client.kind === 'confidential_web' || mobileClient) {
    // Both clients share the SSO hint; the mobile app also names a provider to start at once.
    // The SSO hint wins when both arrive, so one request never starts two different sign-ins.
    signInHint = ssoHint;
    if (signInHint === undefined && mobileClient) {
      const provider = params.one('provider');
      const parsed =
        provider.status === 'present'
          ? UtsOAuthProviderSchema.safeParse(provider.value)
          : undefined;
      if (parsed?.success) {
        signInHint = { kind: 'provider', provider: parsed.data };
      }
    }
  }
  if (client.kind === 'confidential_web') {
    // The IdP-initiated sign-in (`connection_id`): the shape is checked here, and the store checks
    // whether the connection is one its synced SSO authority serves. Only this client may name a
    // connection: a public client cannot prove it, and a repeated or malformed value is dropped.
    const connection = params.one('connection_id');
    if (
      connection.status === 'present' &&
      WorkosConnectionIdSchema.safeParse(connection.value).success
    ) {
      ssoConnectionId = connection.value;
    }
  }

  if (pushed !== null) return await pushed(clientIdParam.value, sealedHint);
  const decision = await deps.handoff(effectiveRequest, {
    client,
    redirectUri,
    scopes,
    audiences,
    orgHint,
    ...(canonicalResources.length === 0 ? {} : { resources: canonicalResources }),
    ...(freshAfterMs === undefined ? {} : { freshAfterMs }),
    ...(signInHint === undefined ? {} : { signInHint }),
    ...(loginHint === undefined ? {} : { loginHint }),
    ...(ssoConnectionId === undefined ? {} : { ssoConnectionId }),
    ...(oidc === undefined ? {} : { oidc }),
    ...(stepUp === undefined ? {} : { stepUp }),
    ...(authorizationDetails === undefined ? {} : { authorizationDetails }),
  });
  if (decision.status === 'interaction') {
    return oidcReauthCookieToSet === null
      ? decision.response
      : withSetCookie(decision.response, oidcReauthCookieToSet);
  }
  if (decision.status === 'denied') {
    const denied = fail('access_denied', 'the user denied the request');
    return clearOidcReauth ? withSetCookie(denied, clearOidcReauthCookie()) : denied;
  }
  if (decision.status === 'refused') {
    if (isPromptNoneError(decision.error)) return promptNoneFail(decision.error);
    if (
      oidc?.promptNone &&
      (decision.error === 'temporarily_unavailable' || decision.error === 'server_error')
    ) {
      return promptNoneFail(decision.error);
    }
    return cliOrgPermissionPolicy && decision.error === 'access_denied'
      ? cannotAuthorize()
      : refuse(decision.error, 'the authorization could not be completed');
  }
  const { approval } = decision;
  if (
    freshAfterMs !== undefined &&
    (approval.provenAuthTime?.getTime() ?? -Infinity) <= freshAfterMs
  ) {
    return fail('access_denied', 'a fresh browser sign-in is required');
  }
  if (oidc?.freshAfterMs !== undefined && oidcSignInMs(oidc, approval) <= oidc.freshAfterMs) {
    return oidc.promptNone
      ? promptNoneFail('login_required')
      : fail('access_denied', 'a fresh browser sign-in is required');
  }
  if (oidc?.hintedUser !== undefined && approval.accountId !== oidc.hintedUser.subject) {
    return oidc.promptNone
      ? promptNoneFail('login_required')
      : fail('access_denied', 'the signed-in account is not the one id_token_hint names');
  }
  if (requiredAcr !== null && !acrSatisfies(acrOfAmr(approval.amr), requiredAcr)) {
    return oidc?.promptNone
      ? promptNoneFail('unmet_authentication_requirements')
      : fail(
          'unmet_authentication_requirements',
          'the sign-in does not reach the requested authentication level'
        );
  }
  // A recovery request restores one personal session; an approval that selected an organization
  // is a different action and would mint a code the signed request never asked for.
  if (recoveryRequest !== undefined && approval.orgId !== null) {
    return fail('access_denied', 'a fresh browser sign-in is required');
  }
  if (isExtension && approval.orgId !== orgHint) {
    return fail('access_denied', 'the approved organization must match the request');
  }
  if (
    cliOrgPermissionPolicy &&
    (approval.orgId !== orgHint || approval.browserSessionId === null)
  ) {
    return cannotAuthorize();
  }
  // Without an organization no organization scope can pass, so no code is stored for it.
  if (approval.orgId === null && orgScopeRefusal(scopes, null, null, deps.scopes) !== null) {
    return fail('invalid_scope', 'a requested scope needs an organization');
  }
  // A scope whose entry forbids an organization claim stays personal: an approval that selected
  // an organization cannot mint it, so no code is stored for it.
  if (
    approval.orgId !== null &&
    orgScopeRefusal(scopes, approval.orgId, undefined, deps.scopes) !== null
  ) {
    return fail('invalid_scope', 'a requested scope is personal only');
  }
  // An account-only scope acts for the account alone, so no code is stored for an organization.
  if (accountOnlyRefusal(scopes, approval.orgId, deps.scopes) !== null) {
    return fail('invalid_scope', 'an account-only scope cannot be bound to an organization');
  }

  let codeClient: IssueCodeInput['client'];
  if (client.kind === 'first_party' && approval.clientKind === 'first_party' && dpopJkt !== null) {
    codeClient = { kind: 'first_party', clientId: client.clientId, dpopJkt };
  } else if (client.kind === 'confidential_web' && approval.clientKind === 'first_party') {
    if (approval.browserSessionId === null) {
      // The web BFF's session is the browser session the user approved in, so it needs one.
      return fail('access_denied', 'the authorization needs a signed-in browser session');
    }
    codeClient = { kind: 'confidential_web', clientId: client.clientId };
  } else if (client.kind === 'third_party' && approval.clientKind === 'third_party') {
    codeClient = { kind: 'third_party', clientId: client.clientId, consentId: approval.consentId };
  } else {
    console.error(JSON.stringify({ event: 'uts.authorize.handoff_mismatch', client: client.kind }));
    return fail('server_error', 'the authorization could not be completed');
  }

  const code = randomCredential();
  let outcome;
  try {
    outcome = await deps.grants(async grants =>
      grants.issueCode({
        environment: deps.config.environment,
        codeHash: await sha256(code),
        client: codeClient,
        accountId: approval.accountId,
        browserSessionId: approval.browserSessionId,
        redirectUri,
        audiences,
        scopes,
        orgId: approval.orgId,
        codeChallenge:
          recoveryRequest === undefined
            ? challenge.value
            : await browserRecoveryCodeChallenge(recoveryRequest),
        authTime: approval.authTime,
        ...(approval.browserSessionId === null && approval.provenAuthTime != null
          ? { provenAuthTime: approval.provenAuthTime }
          : {}),
        amr: approval.amr,
        serviceAccountId:
          approval.clientKind === 'third_party' ? (approval.serviceAccountId ?? null) : null,
        nonce: oidc?.nonce ?? null,
        authorizationDetails: authorizationDetails ?? null,
      })
    );
  } catch (error) {
    const failure = classifyFailure(error, 'authorize');
    return fail(
      failure === 'retryable' ? 'temporarily_unavailable' : 'server_error',
      'the authorization could not be completed'
    );
  }
  if (outcome.outcome === 'rate_limited') {
    return fail(
      'temporarily_unavailable',
      'too many recent authorizations; wait a minute and retry'
    );
  }
  if (outcome.outcome === 'invalid_scope') {
    // The store stored nothing: the caller's role in the organization is not one the scope
    // registry lists for a requested scope (`orgScopeRefusal`, `src/scopes/policy.ts`).
    return fail('invalid_scope', 'a requested scope needs another role in the organization');
  }
  if (outcome.outcome === 'grant_limit') {
    return fail(
      'access_denied',
      grantLimitDescription(
        deps.config.environment,
        client.kind === 'third_party' ? 'third_party' : 'first_party'
      )
    );
  }
  if (outcome.outcome !== 'issued') {
    return outcome.outcome === 'consent_required'
      ? fail('access_denied', 'consent is required')
      : cannotAuthorize();
  }
  const issued = back({ code });
  return clearOidcReauth ? withSetCookie(issued, clearOidcReauthCookie()) : issued;
}
