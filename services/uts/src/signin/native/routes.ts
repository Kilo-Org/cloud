import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UTS_ATTESTATION_REFUSAL_HEADER,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
  UTS_NATIVE_CODE_LIFETIME_SECONDS,
  UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_EMAIL_START_PATH,
  UTS_NATIVE_NONCE_LABEL,
  UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  UTS_MAX_TOKENS_PER_CALL,
  UTS_SIGNED_IN_PATH,
  UtsNativeChallengeRequestSchema,
  UtsNativeEmailStartRequestSchema,
  UtsNativeTokenRequestSchema,
  audienceOfScope,
  orgPendingInteractionsScopeIssue,
  type UtsNativeSignInError,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import type { z } from 'zod';
import {
  attestEmailStart,
  type AttestationService,
  emailStartProofIsWellFormed,
  secondsUntilPacificMidnight,
} from '../../attest/gate';
import {
  CONNECT_DEADLINE_MS,
  OPERATION_DEADLINE_MS,
  SHARED_OPERATION_DEADLINE_MS,
} from '../../db/client';
import type { UtsConfig } from '../../env';
import type { GrantsAccess } from '../../grants/store';
import { PROVIDER_TIMEOUT_MS } from '../../notices/transports';
import { classifyFailure } from '../../oauth/errors';
import { audiencesOfResources, resourceTargetMismatch, targetMismatch } from '../../oauth/params';
import { jktOfParameter } from '../../oauth/dpop';
import {
  clientServedIn,
  FIRST_PARTY_CLIENTS,
  isRegisteredRedirect,
  type FirstPartyClient,
} from '../../oauth/clients';
import { readBoundedJsonResult } from '../../request-body';
import { jsonResponse } from '../../responses';
import {
  accountOnlyRefusal,
  clientScopeRefusal,
  orgScopeRefusal,
  type ScopeRegistry,
} from '../../scopes/policy';
import { AUTHORITY_CALL_DEADLINE_MS } from '../../sso-authority/ports';
import { base64url, randomCredential, sha256 } from '../../token/credentials';
import type { SignInMethods } from '../flows';
import { emailHashes, newCode } from '../email/codes';
import { sendSignInEmail } from '../email/delivery';
import { mailAddress } from '../email/address';
import { requestNetwork } from '../network';
import { grantLimitDescription } from '../pages';
import { anonymousWriteRefusal, anonymousWriteRetryAfter } from '../limits';
import type { SignInAccess } from '../store';
import { recipientAllowed, type SignInConfig } from '../providers/config';
import type { EmailNetworkStartCount } from '../rate-store';
import {
  IdTokenClaimsSchema,
  ProviderError,
  normalizeEmail,
  oidcEmailProven,
  verifyIdToken,
} from '../providers/exchange';
import type {
  AccountRefusal,
  CompleteFlowInput,
  CompleteFlowResult,
  ProviderIdentity,
  SignedIn,
} from '../providers/store';
import type { OidcSpec } from '../providers/specs';
import {
  AuthenticationResponseSchema,
  challengeHashOf,
  passkeySignInOptions,
  signInWithPasskeyAssertion,
  type PasskeySignInResult,
} from '../passkey/assertion';

/**
 * Native sign-in of `kilo-mobile` (packages/uts-contracts `native-signin.ts`): the identity the
 * app proved with the platform (Apple, Google, email code or passkey) is settled by the sign-in
 * pages' own statements, then issued one authorization code bound to the app's PKCE challenge and
 * DPoP key. The app exchanges that code at `POST /token` with its attestation, exactly as after a
 * browser sign-in: no second account path, no second grant table, no second revocation feed.
 *
 * Every refusal carries one of `UTS_NATIVE_SIGNIN_ERRORS`: `link_required` (no UTS account holds
 * the identity), `sso_required`, `email_unverified`, `account_blocked` (the app stops and explains
 * its next step), `invalid_code`/`invalid_scope`/`invalid_grant` (the request cannot succeed as
 * sent), `rate_limited` and `temporarily_unavailable` (retry, with `Retry-After`).
 */

/** A native sign-in body is a handful of fields or one assertion; anything larger is refused. */
const MAX_BODY_BYTES = 16 * 1024;

/** Runs one native request's database work in the request's identity-store reuse scope. */
function withStoreScope<Result>(
  deps: NativeSignInDeps,
  work: () => Promise<Result>
): Promise<Result> {
  return deps.withStoreScope === undefined ? work() : deps.withStoreScope(work);
}

/** What the native endpoints need: the sign-in pages' own deps, plus the grant and scope stores. */
export type NativeSignInDeps = {
  config: UtsConfig;
  grants: GrantsAccess;
  scopes: ScopeRegistry;
  signIn: SignInAccess;
  methods: SignInMethods;
  attestation: AttestationService;
  withStoreScope?: <Result>(work: () => Promise<Result>) => Promise<Result>;
  releaseStore?: () => void;
};

const STATUS: Readonly<Record<UtsNativeSignInError, number>> = {
  invalid_request: 400,
  invalid_client: 401,
  invalid_scope: 400,
  invalid_target: 400,
  invalid_grant: 400,
  grant_limit: 400,
  link_required: 400,
  sso_required: 403,
  email_unverified: 403,
  account_blocked: 403,
  method_in_use: 409,
  invalid_code: 400,
  code_locked: 403,
  codes_stopped: 403,
  recipient_not_allowed: 403,
  delivery_failed: 502,
  rate_limited: 429,
  attestation_required: 400,
  method_unavailable: 503,
  temporarily_unavailable: 503,
};

/** RFC 9110 section 15.5.2's challenge on a 401 for a refused native client. */
const INVALID_CLIENT_CHALLENGE = 'OAuth-Client-Attestation realm="uts", error="invalid_client"';

function refusal(
  error: UtsNativeSignInError,
  description?: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Response {
  const status = STATUS[error];
  const responseHeaders =
    status === 401 && headers['WWW-Authenticate'] === undefined
      ? { ...headers, 'WWW-Authenticate': INVALID_CLIENT_CHALLENGE }
      : headers;
  return jsonResponse(
    { error, ...(description === undefined ? {} : { error_description: description }), ...extra },
    status,
    responseHeaders
  );
}

/** A retryable 503 with the seconds to wait, as the OAuth endpoints answer one. */
function retryLater(retryAfterSeconds = 2): Response {
  return refusal(
    'temporarily_unavailable',
    'the sign-in cannot complete now',
    {},
    { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterSeconds))) }
  );
}

async function readJson<Schema extends z.ZodType>(
  request: Request,
  schema: Schema
): Promise<z.output<Schema> | Response> {
  const body = await readBoundedJsonResult(request, MAX_BODY_BYTES, {
    requireJsonContentType: true,
  });
  if (body.status === 'wrong_type') {
    return refusal('invalid_request', 'the body must be application/json');
  }
  if (body.status === 'too_large') return refusal('invalid_request', 'the body is too large');
  if (body.status !== 'ok') return refusal('invalid_request', 'the body is not JSON');
  const parsed = schema.safeParse(body.value);
  return parsed.success ? parsed.data : refusal('invalid_request', 'the body does not match');
}

/** The admitted mobile client, or the refusal when the environment cannot serve it. */
function admittedMobileClient(deps: NativeSignInDeps): FirstPartyClient | Response {
  const client = FIRST_PARTY_CLIENTS.get(KILO_MOBILE_CLIENT_ID);
  if (
    client === undefined ||
    client.clientClass !== 'mobile' ||
    client.redirect.kind !== 'private_use_scheme'
  ) {
    return refusal('invalid_client', 'unknown client');
  }
  if (!clientServedIn(client, deps.attestation.kind)) {
    return refusal('invalid_client', 'this environment is not configured to attest this client');
  }
  return client;
}

/** The SHA-256 of `label + challenge` in base64url: the nonce an ID token must carry. */
async function nonceOf(challenge: string): Promise<string> {
  return base64url(await sha256(`${UTS_NATIVE_NONCE_LABEL}${challenge}`));
}

/** The claim values accepted for `nonce`: the value itself, or Apple's lowercase hex SHA-256. */
async function nonceHolds(claim: string | undefined, nonce: string): Promise<boolean> {
  if (claim === undefined) return false;
  if (claim === nonce) return true;
  const hex = Buffer.from(await sha256(nonce)).toString('hex');
  return claim.toLowerCase() === hex;
}

/**
 * The identity one OpenID Connect ID token proves, checked against the provider's registration and
 * the challenge's nonce. The signature, issuer, audience and expiry come from `verifyIdToken`, the
 * sign-in pages' own check.
 */
async function oidcIdentity(
  settings: SignInConfig,
  attestation: AttestationService,
  method: 'apple' | 'google',
  idToken: string,
  nonce: string,
  releaseStore?: () => void
): Promise<ProviderIdentity | Response> {
  const configured = settings.providers[method];
  if (configured.status === 'unavailable') return retryLater();
  if (configured.status !== 'on') {
    return refusal('method_unavailable', `${method} sign-in is not configured`);
  }
  if (configured.spec.protocol !== 'oidc') {
    return refusal('method_unavailable', `${method} sign-in is not configured`);
  }
  // An unread attestation policy still admits the client, but it cannot supply the app's bundle
  // audiences: refuse retryably instead of verifying a native token against the web client id only.
  if (method === 'apple' && attestation.kind === 'unavailable') return retryLater();
  const spec: OidcSpec = configured.spec;
  // Apple's native SDK issues the app's ID token for the app id's bundle id, not the web Services
  // ID. Native Google SDKs issue ID tokens for the iOS client ID (GoogleSignIn-iOS) or mobile web
  // client ID (Android Credential Manager), registered alongside the issuer's browser client ID.
  const audiences =
    method === 'apple'
      ? [configured.credentials.clientId, ...appleBundleAudiences(attestation)]
      : [...new Set([configured.credentials.clientId, ...(configured.nativeAudiences ?? [])])];
  // No database connection stays held across the provider's JWKS fetch.
  releaseStore?.();
  const payload = await verifyIdToken(spec, audiences, idToken);
  const claims = IdTokenClaimsSchema.safeParse(payload);
  if (!claims.success) return refusal('invalid_grant', 'the identity token has no usable claims');
  if (!(await nonceHolds(claims.data.nonce, nonce))) {
    return refusal('invalid_grant', 'the identity token is not for this challenge');
  }
  const email = normalizeEmail(claims.data.email);
  return {
    subject: claims.data.sub,
    issuer: claims.data.iss,
    email,
    emailProven: oidcEmailProven(spec, claims.data, email),
    workosConnectionId: null,
    workosOrganizationId: null,
  };
}

/** The App Attest app id's bundle id: the audience Apple's native SDK issues an ID token for. */
function appleBundleAudiences(attestation: AttestationService): string[] {
  if (attestation.kind !== 'verified') return [];
  const appId = attestation.gate.settings.appAttest.appId;
  const bundleId = appId.slice(appId.indexOf('.') + 1);
  return bundleId.length > 0 && bundleId !== appId ? [bundleId] : [];
}

type PrefetchedMethod = NonNullable<CompleteFlowInput['prefetchedMethod']>;

/** A lazy-import refusal: its answer, and whether no retry of the same proof can change it. */
type ResolveRefusal = { refusal: Response; terminal: boolean };

type ResolvedAccount = { accountId: string; prefetchedMethod?: PrefetchedMethod } | ResolveRefusal;

/** The expected account of a local miss, through the lazy import; undefined when there is none. */
async function resolvedAccount(
  deps: NativeSignInDeps,
  provider: 'apple' | 'google' | 'email',
  subject: string,
  email: string | null,
  emailProven: boolean,
  providerClientId: string | undefined,
  observedAt: string
): Promise<ResolvedAccount | undefined> {
  const owner = await deps.methods.store(async store => {
    const readOwnerAccount = store.localSignInOwnerAccount;
    if (readOwnerAccount !== undefined) {
      const account = await readOwnerAccount(provider, subject);
      return account === undefined
        ? undefined
        : { accountId: account.id, prefetchedMethod: account };
    }
    const id = await store.localSignInOwner(provider, subject);
    return id === undefined ? undefined : { accountId: id };
  });
  if (owner !== undefined) return owner;
  const resolve = deps.methods.resolve;
  if (resolve === undefined) return undefined;
  // Release the held identity-store connection before Web's account-resolution HTTP call; the
  // following settlement reacquires one only when it has a statement to run.
  deps.releaseStore?.();
  const resolved = await resolve(
    provider === 'email'
      ? { provider: 'email', subject: email ?? subject }
      : {
          provider,
          subject,
          // Only a provider-verified address is a hint, as in the browser callback: a claim the
          // provider did not verify must never name the account's mailbox.
          ...(emailProven && email !== null ? { emailHint: email } : {}),
        },
    {
      providerClientId,
      observedAt,
      ...(provider === 'email' ? { oauthStepUp: true } : {}),
    }
  );
  switch (resolved.outcome) {
    case 'ready':
      return { accountId: resolved.accountId };
    case 'retry':
      return { refusal: retryLater(), terminal: false };
    case 'sso_required':
      return {
        refusal: refusal('sso_required', 'the account signs in through its organization'),
        terminal: true,
      };
    case 'mailbox_unverified':
      // The identity is the account's, but this sign-in does not prove the account's address:
      // the app's next step is the email sign-in, which moves the account over.
      return {
        refusal: refusal('email_unverified', 'confirm the email address of the account'),
        terminal: true,
      };
    case 'refused':
      return { refusal: refusal('account_blocked', 'the account cannot sign in'), terminal: true };
    case 'mailbox_step_up':
      return {
        refusal: refusal(
          'email_unverified',
          'the account signs in through an existing method that confirms its mailbox'
        ),
        terminal: true,
      };
    case 'email_in_use':
      return {
        refusal: refusal(
          'method_in_use',
          'this email belongs to an account with another sign-in method'
        ),
        terminal: true,
      };
    case 'missing':
      return undefined;
    case 'credential':
      return undefined;
  }
}

/** What the request's scopes and resources name, or the refusal to answer. */
export function scopeRefusal(
  body: {
    client_id: string;
    scope: readonly string[];
    org?: string | undefined;
    resource?: readonly string[] | undefined;
    redirect_uri?: string | undefined;
  },
  deps: NativeSignInDeps
): { scopes: string[]; audiences: string[] } | Response {
  if (new Set(body.scope).size !== body.scope.length) {
    return refusal('invalid_scope', 'each scope is named once');
  }
  if (body.scope.length > UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES) {
    return refusal(
      'invalid_scope',
      `scope must name at most ${UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES} UTS scopes`
    );
  }
  const scopes = [...body.scope].sort();
  const client = { kind: 'first_party' as const, clientId: body.client_id };
  const refusedScope = clientScopeRefusal(scopes, client, deps.scopes);
  if (refusedScope !== null) {
    return refusal('invalid_scope', 'a requested scope is not registered for this client');
  }
  const orgId = body.org ?? null;
  if (accountOnlyRefusal(scopes, orgId, deps.scopes) !== null) {
    return refusal('invalid_scope', 'an account-only scope cannot be bound to an organization');
  }
  // A personal-only scope cannot be minted for an organization, and an organization scope needs
  // one. Refusing here keeps the native sign-in from storing a code the exchange must discard.
  if (orgId === null) {
    if (orgScopeRefusal(scopes, null, undefined, deps.scopes) !== null) {
      return refusal('invalid_scope', 'a requested scope needs an organization');
    }
  } else if (orgScopeRefusal(scopes, orgId, undefined, deps.scopes) !== null) {
    return refusal('invalid_scope', 'a requested scope is personal only');
  }
  let audiences: string[];
  if (body.resource !== undefined && body.resource.length > 0) {
    const named = audiencesOfResources(body.resource, deps.config.environment);
    if (
      named === null ||
      targetMismatch(scopes, named) ||
      resourceTargetMismatch(scopes, body.resource, deps.config.environment)
    ) {
      return refusal(
        'invalid_target',
        'each resource must name a Kilo service that a scope belongs to'
      );
    }
    audiences = named;
  } else {
    audiences = [...new Set(scopes.map(audienceOfScope))];
    if (audiences.length > UTS_MAX_TOKENS_PER_CALL)
      return refusal('invalid_target', 'the request names too many audiences');
  }
  const pendingIssue = orgPendingInteractionsScopeIssue({
    scopes,
    client,
    orgId,
    audiences,
    ...(body.redirect_uri === undefined ? {} : { redirectUri: body.redirect_uri }),
  });
  if (pendingIssue !== null) return refusal(pendingIssue.error, pendingIssue.description);
  return { scopes, audiences };
}

/** The authorization the settled sign-in issues, as `GET /authorize` names it. */
type Authorization = {
  call: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    dpopJkt: Uint8Array;
    scopes: string[];
    audiences: string[];
    orgId: string | null;
  };
  state?: string;
};

function issueAuthorization(
  body: z.output<typeof UtsNativeTokenRequestSchema>,
  deps: NativeSignInDeps
): Authorization | Response {
  const client = admittedMobileClient(deps);
  if (client instanceof Response) return client;
  if (!isRegisteredRedirect(client, body.redirect_uri, deps.config)) {
    return refusal('invalid_request', 'redirect_uri is not registered for this client');
  }
  const dpopJkt = jktOfParameter(body.dpop_jkt);
  if (dpopJkt === null) return refusal('invalid_request', 'dpop_jkt is not a key thumbprint');
  const scopes = scopeRefusal(body, deps);
  if (scopes instanceof Response) return scopes;
  if (
    body.org !== undefined &&
    scopes.scopes.includes(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE)
  ) {
    return refusal('invalid_scope', 'organization pending interactions require a browser sign-in');
  }
  return {
    call: {
      clientId: client.clientId,
      redirectUri: body.redirect_uri,
      codeChallenge: body.code_challenge,
      dpopJkt,
      scopes: scopes.scopes,
      audiences: scopes.audiences,
      orgId: body.org ?? null,
    },
    ...(body.state === undefined ? {} : { state: body.state }),
  };
}

async function settledCode(
  deps: NativeSignInDeps,
  authorization: Authorization,
  session: SettledSession
): Promise<Response> {
  const code = randomCredential();
  try {
    const outcome = await deps.grants(async grants =>
      grants.issueCode({
        environment: deps.config.environment,
        codeHash: await sha256(code),
        client: {
          kind: 'first_party',
          clientId: authorization.call.clientId,
          dpopJkt: authorization.call.dpopJkt,
        },
        accountId: session.accountId,
        browserSessionId: session.sessionId,
        redirectUri: authorization.call.redirectUri,
        audiences: authorization.call.audiences,
        scopes: authorization.call.scopes,
        orgId: authorization.call.orgId,
        codeChallenge: authorization.call.codeChallenge,
        authTime: session.authTime,
        amr: session.amr,
      })
    );
    if (outcome.outcome === 'invalid_scope') {
      return refusal('invalid_scope', 'a requested scope needs another role in the organization');
    }
    if (outcome.outcome === 'rate_limited') {
      return refusal(
        'rate_limited',
        'too many recent authorizations; wait a minute and sign in again',
        {},
        { 'Retry-After': '60' }
      );
    }
    if (outcome.outcome === 'access_denied') {
      return refusal('invalid_grant', 'the account cannot authorize this organization');
    }
    if (outcome.outcome === 'grant_limit') {
      return refusal('grant_limit', grantLimitDescription(deps.config.environment, 'first_party'));
    }
    if (outcome.outcome !== 'issued') {
      return refusal(
        'link_required',
        outcome.outcome === 'consent_required'
          ? 'consent is required'
          : 'the account cannot authorize this sign-in'
      );
    }
  } catch (error) {
    // The proof is already spent by the settlement above; a retried request cannot issue a code.
    classifyFailure(error, 'native_sign_in');
    return refusal(
      'invalid_grant',
      'the sign-in was completed but its authorization code could not be issued; sign in again'
    );
  }
  return jsonResponse(
    {
      code,
      iss: deps.config.endpoints.issuer,
      expires_in: UTS_NATIVE_CODE_LIFETIME_SECONDS,
      ...(authorization.state === undefined ? {} : { state: authorization.state }),
    },
    200
  );
}

/** POST /signin/native/challenge: the one-time challenge of Apple, Google or the passkey. */
export async function handleNativeChallenge(
  request: Request,
  deps: NativeSignInDeps
): Promise<Response> {
  if (request.method !== 'POST') return refusal('invalid_request', 'use POST');
  const read = await readJson(request, UtsNativeChallengeRequestSchema);
  if (read instanceof Response) return read;
  const client = admittedMobileClient(deps);
  if (client instanceof Response) return client;
  if (read.method === 'email') {
    const email = deps.methods.email;
    if (email.status === 'unavailable') return retryLater();
    if (email.status !== 'on') {
      return refusal('method_unavailable', 'email sign-in is not available');
    }
  } else if (read.method !== 'passkey') {
    const provider = deps.methods.settings.providers[read.method];
    if (provider.status === 'unavailable') return retryLater();
    if (provider.status !== 'on') {
      return refusal('method_unavailable', `${read.method} sign-in is not configured`);
    }
  }
  const network = requestNetwork(request);
  const limited = anonymousWriteRefusal(
    network.clientIp,
    read.method === 'passkey' ? 'passkey_sign_in_challenge' : 'provider_sign_in_start'
  );
  if (limited !== null) return limited;
  if (read.method === 'passkey') {
    const started = await passkeyOptions(deps);
    return started;
  }
  if (read.method === 'email') return await emailChallenge(deps);
  const oidcMethod = read.method;
  const challengeId = randomCredential();
  const challenge = randomCredential();
  try {
    const started = await deps.methods.store(async store =>
      store.startFlow({
        environment: deps.config.environment,
        stateHash: await sha256(challengeId),
        binderHash: await sha256(challenge),
        provider: oidcMethod,
        intent: { kind: 'sign_in' },
        ssoDomain: null,
        ssoConnectionId: null,
        ssoConfirmed: null,
        returnTo: UTS_SIGNED_IN_PATH,
      })
    );
    if (started.outcome !== 'started') return retryLater();
  } catch (error) {
    return classifyFailure(error, 'native_challenge') === 'retryable'
      ? retryLater()
      : refusal('temporarily_unavailable', 'the challenge could not be stored');
  }
  return jsonResponse(
    {
      method: read.method,
      challenge_id: challengeId,
      challenge,
      nonce: await nonceOf(challenge),
      expires_in: UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS,
    },
    200
  );
}

/** The single-use challenge of one native email start, over which the app proves its device. */
async function emailChallenge(deps: NativeSignInDeps): Promise<Response> {
  const challengeId = randomCredential();
  const challenge = randomCredential();
  const stateHash = await sha256(challengeId);
  const binderHash = await sha256(challenge);
  try {
    await deps.signIn(store =>
      store.createEmailChallenge({ stateHash, binderHash, returnTo: UTS_SIGNED_IN_PATH })
    );
  } catch (error) {
    return classifyFailure(error, 'native_email_challenge') === 'retryable'
      ? retryLater()
      : refusal('temporarily_unavailable', 'the challenge could not be stored');
  }
  return jsonResponse(
    {
      method: 'email',
      challenge_id: challengeId,
      challenge,
      expires_in: UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
    },
    200
  );
}

/** The passkey sign-in options the app's authenticator answers (the pages' own ceremony store). */
async function passkeyOptions(deps: NativeSignInDeps): Promise<Response> {
  try {
    const options = await deps.signIn(store =>
      passkeySignInOptions(
        { config: deps.config, signIn: deps.signIn, methods: deps.methods },
        store
      )
    );
    return jsonResponse(
      {
        method: 'passkey',
        options,
        expires_in: UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
      },
      200
    );
  } catch (error) {
    return classifyFailure(error, 'native_passkey_options') === 'retryable'
      ? retryLater()
      : refusal('temporarily_unavailable', 'the passkey challenge could not be stored');
  }
}

/** At most this many native challenges may hold an isolate's in-flight lease at once. */
const MAX_NATIVE_CHALLENGES_IN_FLIGHT = 4_096;

/**
 * How long an email start holds its in-flight lease at most: the route store statement, the
 * attestation store phases and Play Integrity decode, the provider's start statement, and the
 * mail provider's bounded call.
 */
export const NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS =
  SHARED_OPERATION_DEADLINE_MS +
  2 * CONNECT_DEADLINE_MS +
  (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) +
  PROVIDER_TIMEOUT_MS;

/**
 * How long a native OIDC challenge settlement holds its in-flight lease at most: the flow read,
 * the provider verifier and Web's resolver calls, the flow settlement statement.
 */
export const NATIVE_SETTLING_CHALLENGE_LEASE_MS =
  3 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) +
  PROVIDER_TIMEOUT_MS +
  AUTHORITY_CALL_DEADLINE_MS;

type InFlightChallenges = {
  entries: Map<string, { lease: number; startedAt: number }>;
  nextLease: number;
  leaseMs: number;
};

function createInFlightChallenges(leaseMs: number): InFlightChallenges {
  return { entries: new Map(), nextLease: 0, leaseMs };
}

function pruneInFlight(pool: InFlightChallenges, now = Date.now()): void {
  for (const [key, entry] of pool.entries) {
    if (now - entry.startedAt >= pool.leaseMs) pool.entries.delete(key);
  }
}

type InFlightAdmission = { release: () => void } | 'duplicate' | 'full' | 'aborted';

function acquireInFlight(
  pool: InFlightChallenges,
  key: string,
  signal: AbortSignal
): InFlightAdmission {
  pruneInFlight(pool);
  if (signal.aborted) return 'aborted';
  if (pool.entries.has(key)) return 'duplicate';
  if (pool.entries.size >= MAX_NATIVE_CHALLENGES_IN_FLIGHT) return 'full';
  const lease = pool.nextLease;
  pool.nextLease += 1;
  pool.entries.set(key, { lease, startedAt: Date.now() });
  const drop = () => {
    signal.removeEventListener('abort', drop);
    if (pool.entries.get(key)?.lease === lease) pool.entries.delete(key);
  };
  signal.addEventListener('abort', drop, { once: true });
  return { release: drop };
}

/**
 * The challenge ids whose email start this isolate verifies now: a second request for the same
 * challenge answers a retryable 503 before its first await, exactly as the code exchange does.
 */
const emailStartsInFlight = createInFlightChallenges(NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS);

/** POST /signin/native/email/start: sends the sign-in email with the six-digit code. */
export async function handleNativeEmailStart(
  request: Request,
  deps: NativeSignInDeps
): Promise<Response> {
  if (request.method !== 'POST') return refusal('invalid_request', 'use POST');
  const read = await readJson(request, UtsNativeEmailStartRequestSchema);
  if (read instanceof Response) return read;
  const client = admittedMobileClient(deps);
  if (client instanceof Response) return client;
  const email = mailAddress(read.email);
  if (email === null) return refusal('invalid_request', 'enter a valid email address');
  const setting = deps.methods.email;
  if (setting.status === 'unavailable') return retryLater();
  if (setting.status !== 'on') {
    return refusal('method_unavailable', 'email sign-in is not available');
  }
  // The pages guard this start with Turnstile because it sends mail. The app proves its build over
  // a single-use challenge instead (design 5.5, decision Q67), so an unread attestation policy
  // answers a retryable 503 rather than sending mail no proof guarded.
  const attestation = deps.attestation;
  if (attestation.kind === 'unavailable') return retryLater();
  const proof = read.attestation;
  if (attestation.kind === 'verified' && proof === undefined) {
    return refusal('attestation_required', 'this environment requires a device attestation');
  }
  const network = requestNetwork(request);
  const limited = anonymousWriteRetryAfter(network.clientIp, 'email_sign_in_start');
  if (limited !== null) {
    return refusal(
      'rate_limited',
      'too many sign-in emails',
      {},
      { 'Retry-After': String(limited) }
    );
  }
  const admission = acquireInFlight(emailStartsInFlight, read.challenge_id, request.signal);
  if (admission === 'duplicate' || admission === 'aborted' || admission === 'full') {
    return retryLater();
  }
  try {
    return await withStoreScope(deps, async () => {
      if (request.signal.aborted) return retryLater();
      // The challenge is consumed before the proof is verified or mail is sent: a replayed pair
      // never reaches Apple, Google or Mailgun, and a refused proof cannot retry its challenge.
      const stateHash = await sha256(read.challenge_id);
      const challengeHash = await sha256(read.challenge);
      let consumed: boolean;
      try {
        consumed = await deps.signIn(store =>
          store.consumeEmailChallenge({ stateHash, binderHash: challengeHash })
        );
      } catch (error) {
        return classifyFailure(error, 'native_email_challenge') === 'retryable'
          ? retryLater()
          : refusal('temporarily_unavailable', 'the challenge could not be read');
      }
      if (request.signal.aborted) return retryLater();
      if (!consumed) {
        return refusal('invalid_grant', 'the challenge is unknown, used or expired');
      }
      // Reserve the network's Play Integrity allowance before a decode, across all isolates:
      // only those proofs spend the shared Google quota. An App Attest proof spends none, so
      // Play Integrity traffic (or its refusals) never locks an iOS sign-in behind the same
      // NAT out. Failed proofs spend no email send and a capped network spends no decode.
      // A structurally malformed proof is refused before that charge: it can never decode, so
      // it must not burn the shared network's few daily attempts either.
      if (attestation.kind === 'verified' && proof !== undefined) {
        if (proof.type === 'play_integrity' && !emailStartProofIsWellFormed(proof)) {
          return refusal(
            'invalid_grant',
            'the device attestation was refused',
            {},
            { [UTS_ATTESTATION_REFUSAL_HEADER]: '1' }
          );
        }
        if (proof.type === 'play_integrity') {
          let admitted: EmailNetworkStartCount;
          try {
            admitted = await deps.signIn(store =>
              store.countEmailStartAttestationAttempt(network.clientIp)
            );
          } catch (error) {
            return classifyFailure(error, 'native_email_attestation') === 'retryable'
              ? retryLater()
              : refusal('temporarily_unavailable', 'the device attestation could not be verified');
          }
          if (!admitted.allowed) {
            return refusal(
              'rate_limited',
              'too many device attestations',
              {},
              { 'Retry-After': String(admitted.retryAfterSeconds) }
            );
          }
        }
        // The attestation gate releases the request store itself before any outbound Play
        // Integrity decode; local App Attest verification stays on this connection.
        try {
          const verdict = await attestEmailStart({
            attestation: proof,
            challenge: read.challenge,
            deps: attestation.gate,
          });
          if (verdict === 'retryable') return retryLater();
          if (verdict === 'rate_limited') {
            return refusal(
              'rate_limited',
              'too many sign-in emails',
              {},
              { 'Retry-After': String(secondsUntilPacificMidnight(Date.now())) }
            );
          }
          if (verdict === 'attestation_required') {
            return refusal(
              'attestation_required',
              'attest a new App Attest key over a fresh challenge and retry'
            );
          }
          if (verdict === 'refused') {
            return refusal(
              'invalid_grant',
              'the device attestation was refused',
              {},
              { [UTS_ATTESTATION_REFUSAL_HEADER]: '1' }
            );
          }
        } catch (error) {
          return classifyFailure(error, 'native_email_attestation') === 'retryable'
            ? retryLater()
            : refusal('temporarily_unavailable', 'the device attestation could not be verified');
        }
      }
      const linkToken = randomCredential();
      const linkHash = await sha256(linkToken);
      const binder = randomCredential();
      const code = newCode();
      // Only after the challenge and the device proof: nobody learns the recipient allow-list
      // without spending a challenge and passing attestation.
      if (
        setting.delivery.kind === 'mailgun' &&
        !recipientAllowed(setting.delivery.recipients, email)
      ) {
        return refusal('recipient_not_allowed', 'this address cannot receive a sign-in email');
      }
      const { emailHash, sendLimitHash, codeHash } = await emailHashes(
        setting.hashKey,
        email,
        code
      );
      if (request.signal.aborted) return retryLater();
      let stored;
      try {
        stored = await deps.methods.store(async store =>
          store.startEmail({
            environment: deps.config.environment,
            email,
            emailHash,
            sendLimitHash,
            linkHash,
            codeHash,
            binderHash: await sha256(binder),
            returnTo: UTS_SIGNED_IN_PATH,
            clientIp: network.clientIp,
            turnstilePassed: false,
          })
        );
      } catch (error) {
        return classifyFailure(error, 'native_email_start') === 'retryable'
          ? retryLater()
          : refusal('temporarily_unavailable', 'the sign-in email could not be stored');
      }
      if (stored.outcome === 'sso_required') {
        return refusal('sso_required', 'the address signs in through its organization');
      }
      if (stored.outcome === 'rate_limited') {
        return refusal(
          'rate_limited',
          'too many sign-in emails',
          {},
          { 'Retry-After': String(stored.retryAfterSeconds) }
        );
      }
      if (stored.outcome !== 'stored') {
        return refusal('rate_limited', 'too many sign-in emails', {}, { 'Retry-After': '600' });
      }
      // No database connection stays held across the mail delivery; settlement reacquires one.
      deps.releaseStore?.();
      if (request.signal.aborted) return retryLater();
      const sent = await sendSignInEmail(
        deps.methods.store,
        setting.delivery.mailer,
        stored,
        {
          issuer: deps.config.endpoints.issuer,
          email,
          emailHash,
          sendLimitHash,
          linkToken,
          code,
        },
        deps.methods.background
      );
      if (sent !== 'sent') {
        console.error(
          JSON.stringify({
            event: 'uts.signin.mail_failed',
            result: sent.outcome,
            ...(sent.reason === undefined ? {} : { reason: sent.reason }),
          })
        );
        return sent.outcome === 'retryable'
          ? retryLater()
          : refusal('delivery_failed', 'the sign-in email could not be sent');
      }
      return jsonResponse(
        {
          sent: true,
          with_code: stored.withCode,
          expires_in: Math.max(1, Math.ceil((stored.expiresAt.getTime() - Date.now()) / 1000)),
        },
        200
      );
    });
  } finally {
    admission.release();
  }
}

/** POST /signin/native/token: settles one proved identity, then issues its authorization code. */
export async function handleNativeToken(
  request: Request,
  deps: NativeSignInDeps
): Promise<Response> {
  if (request.method !== 'POST') return refusal('invalid_request', 'use POST');
  const read = await readJson(request, UtsNativeTokenRequestSchema);
  if (read instanceof Response) return read;
  // Each settlement can verify a provider token and ask Web's resolver: one writer gets its own
  // small window of them.
  const limited = anonymousWriteRetryAfter(requestNetwork(request).clientIp, 'native_token');
  if (limited !== null) {
    return refusal('rate_limited', 'too many sign-ins', {}, { 'Retry-After': String(limited) });
  }
  const authorization = issueAuthorization(read, deps);
  if (authorization instanceof Response) return authorization;
  try {
    return await withStoreScope(deps, async () => {
      const settled = await settleIdentity(request, read, deps);
      if (settled instanceof Response) return settled;
      return await settledCode(deps, authorization, settled);
    });
  } catch (error) {
    if (error instanceof ProviderError) {
      return error.failure.kind === 'retryable'
        ? retryLater(error.failure.retryAfterSeconds)
        : refusal('invalid_grant', error.failure.reason);
    }
    return classifyFailure(error, 'native_sign_in') === 'retryable'
      ? retryLater()
      : refusal('temporarily_unavailable', 'the sign-in could not be completed');
  }
}

type SettledSession = {
  sessionId: string;
  accountId: string;
  authTime: Date;
  amr: readonly string[];
};

/** Challenges whose native token completion is in flight in this isolate, by state hash. */
const settlingChallenges = createInFlightChallenges(NATIVE_SETTLING_CHALLENGE_LEASE_MS);

/**
 * The browser session one method's sign-in starts, through the pages' own statements: the flow
 * consume for Apple and Google, the code check for the email, the assertion for the passkey.
 */
async function settleIdentity(
  request: Request,
  body: z.output<typeof UtsNativeTokenRequestSchema>,
  deps: NativeSignInDeps
): Promise<SettledSession | Response> {
  const network = requestNetwork(request);
  const method = body.method;
  if (method === 'apple' || method === 'google') {
    const idToken = body.id_token;
    const challengeId = body.challenge_id;
    const challenge = body.challenge;
    if (idToken.length === 0) return refusal('invalid_grant', 'the identity token is empty');
    const stateHash = await sha256(challengeId);
    const binderHash = await sha256(challenge);
    const key = base64url(stateHash);
    // One completion per challenge in this isolate: a concurrent replay of the same challenge
    // never reaches the provider's keys or Web's resolver beside the first.
    const admission = acquireInFlight(settlingChallenges, key, request.signal);
    if (admission === 'aborted' || admission === 'full') return retryLater();
    if (admission === 'duplicate') {
      return refusal('invalid_grant', 'the challenge is unknown, used or expired');
    }
    try {
      // The challenge is read before the ID token is verified: a used or unknown challenge never
      // reaches the provider's keys or Web's resolver.
      const live = await deps.methods.store(store => store.readFlow(stateHash, binderHash, method));
      if (request.signal.aborted) return retryLater();
      if (live === null) {
        return refusal('invalid_grant', 'the challenge is unknown, used or expired');
      }
      const identity = await oidcIdentity(
        deps.methods.settings,
        deps.attestation,
        method,
        idToken,
        await nonceOf(challenge),
        deps.releaseStore
      );
      if (request.signal.aborted) return retryLater();
      if (identity instanceof Response) return identity;
      const sessionToken = randomCredential();
      const sessionTokenHash = await sha256(sessionToken);
      const resolved = await resolvedAccount(
        deps,
        method,
        identity.subject,
        identity.email,
        identity.emailProven,
        identity.profile?.clientId,
        new Date().toISOString()
      );
      if (request.signal.aborted) return retryLater();
      if (resolved !== undefined && 'refusal' in resolved) {
        // A refusal no retry of this proof can change spends the challenge, so one challenge
        // cannot ask the resolver again.
        if (resolved.terminal) {
          await deps.methods.store(store => store.consumeFlow(stateHash, binderHash, method));
        }
        return resolved.refusal;
      }
      const result = await deps.methods.store(store =>
        store.completeFlow({
          environment: deps.config.environment,
          stateHash,
          binderHash,
          provider: method,
          identity,
          sessionTokenHash,
          network,
          ...(resolved === undefined ? {} : { expectedAccount: resolved.accountId }),
          ...(resolved?.prefetchedMethod === undefined
            ? {}
            : { prefetchedMethod: resolved.prefetchedMethod }),
          // Native challenges are always local sign-in flows, never a browser link session.
          sessionSso: null,
        })
      );
      if (result instanceof Response) return result;
      if (result.outcome !== 'signed_in') return flowRefusal(result.outcome);
      return settledSessionOf(result.signedIn);
    } finally {
      admission.release();
    }
  }
  if (method === 'email_otp') {
    const email = mailAddress(body.email);
    if (email === null) return refusal('invalid_request', 'enter a valid email address');
    const setting = deps.methods.email;
    if (setting.status !== 'on') {
      return refusal('method_unavailable', 'email sign-in is not available');
    }
    const code = body.code;
    const { emailHash, sendLimitHash, codeHash } = await emailHashes(setting.hashKey, email, code);
    const sessionToken = randomCredential();
    const sessionTokenHash = await sha256(sessionToken);
    // Proof of mailbox possession comes first: no account state is read or enrolled for an
    // unproved address. Once this statement consumes a valid code, no later failure may invite a
    // retry with that same code: the app asks for a new email instead. The app holds no browser
    // binder, and its sign-in returns no path.
    const verified = await deps.methods.store(store =>
      store.verifyEmailCode({
        environment: deps.config.environment,
        emailHash,
        sendLimitHash,
        codeHash,
        sessionTokenHash,
        network,
        binderHashes: [],
        unboundReturnTo: UTS_SIGNED_IN_PATH,
        redeemOnly: true,
      })
    );
    if (verified.outcome === 'invalid_code') {
      // A wrong guess at an unbound code answers as a miss does: no count of entries left
      // tells a guesser that a code is waiting for the address.
      return refusal(
        'invalid_code',
        'that code is not right',
        verified.bound ? { entries_left: verified.entriesLeft } : {}
      );
    }
    // The app holds no browser binder, so a locked or stopped code reads exactly like an
    // unbound wrong guess: it must not learn that a code waits for the address.
    if (
      (verified.outcome === 'code_locked' || verified.outcome === 'codes_stopped') &&
      verified.bound === false
    ) {
      return refusal('invalid_code', 'that code is not right');
    }
    if (verified.outcome === 'code_locked') {
      return refusal('code_locked', 'the code is exhausted; request a new email', {
        entries_left: 0,
      });
    }
    if (verified.outcome === 'codes_stopped') {
      return refusal(
        'codes_stopped',
        'codes are stopped for this address; use the emailed link or the browser sign-in',
        { entries_left: 0 }
      );
    }
    if (verified.outcome === 'network_limited') {
      return refusal('rate_limited', 'too many wrong codes', {}, { 'Retry-After': '3600' });
    }
    if (verified.outcome === 'signed_in') {
      return refusal('invalid_grant', 'the sign-in was refused');
    }
    if (verified.outcome !== 'redeemed_email') return signInRefusal(verified.outcome);
    try {
      const resolved = await resolvedAccount(
        deps,
        'email',
        email,
        email,
        true,
        undefined,
        new Date().toISOString()
      );
      if (resolved !== undefined && 'refusal' in resolved) {
        // The code is already consumed: a retryable account-read failure cannot be retried with
        // the same OTP. Tell the app to replace the code instead of inviting a doomed retry.
        return resolved.terminal
          ? resolved.refusal
          : refusal(
              'invalid_code',
              'that code was accepted but the account could not be loaded; request a new email'
            );
      }
      if (resolved === undefined) {
        return refusal('link_required', 'no account holds this address');
      }
      const settled = await deps.methods.store(store =>
        store.finishResolvedEmail({
          environment: deps.config.environment,
          sessionTokenHash,
          network,
          proof: verified,
          method: 'email_code',
          expectedAccount: resolved.accountId,
          ...(resolved.prefetchedMethod === undefined
            ? {}
            : { prefetchedMethod: resolved.prefetchedMethod }),
        })
      );
      if (settled instanceof Response) return settled;
      if (settled.outcome === 'invalid_code' || settled.outcome === 'invalid_link')
        return refusal('invalid_code', 'that code is not right');
      if (settled.outcome !== 'signed_in') return signInRefusal(settled.outcome);
      return settledSessionOf(settled.signedIn);
    } catch (error) {
      // The OTP is spent: a retryable downstream failure must not ask the client to replay it.
      classifyFailure(error, 'native_sign_in');
      return refusal(
        'invalid_code',
        'that code was accepted but the sign-in could not be completed; request a new email'
      );
    }
  }
  if (method !== 'passkey') return refusal('invalid_request', 'unknown sign-in method');
  const response = AuthenticationResponseSchema.safeParse(body.response);
  if (!response.success) return refusal('invalid_grant', 'the assertion does not match');
  const challenge = await challengeHashOf(response.data.response.clientDataJSON);
  if (challenge === null) return passkeyRefusal('unknown_challenge');
  const sessionToken = randomCredential();
  const result = await signInWithPasskeyAssertion(
    response.data,
    challenge,
    {
      config: deps.config,
      signIn: deps.signIn,
      methods: deps.methods,
      ...(deps.withStoreScope === undefined ? {} : { withStoreScope: deps.withStoreScope }),
      ...(deps.releaseStore === undefined ? {} : { releaseStore: deps.releaseStore }),
    },
    network,
    await sha256(sessionToken),
    { native: true }
  );
  if (result.outcome === 'temporarily_unavailable') return retryLater();
  if (result.outcome !== 'signed_in') return passkeyRefusal(result.outcome);
  return {
    sessionId: result.session.sessionId,
    accountId: result.session.accountId,
    authTime: result.session.authTime,
    amr: result.session.amr,
  };
}

/**
 * The browser session the settlement inserted, straight from its own result: the code binds to
 * the session the sign-in statement created, not to a second read that could see a newer one.
 */
function settledSessionOf(signedIn: SignedIn): SettledSession {
  return {
    sessionId: signedIn.sessionId,
    accountId: signedIn.accountId,
    authTime: signedIn.authTime,
    amr: signedIn.amr,
  };
}

/** A refused `completeFlow`. */
function flowRefusal(outcome: Exclude<CompleteFlowResult['outcome'], 'signed_in'>): Response {
  switch (outcome) {
    case 'account_missing':
    case 'link_required':
      return refusal('link_required', 'no account holds this identity');
    case 'sso_required':
      return refusal('sso_required', 'the account signs in through its organization');
    case 'email_required':
    case 'email_unverified':
      return refusal('email_unverified', 'the identity does not prove its email address');
    case 'account_blocked':
      return refusal('account_blocked', 'the account cannot sign in');
    case 'method_in_use':
      return refusal('method_in_use', 'this sign-in method belongs to another account');
    case 'sso_refused':
      return refusal('sso_required', 'the organization sign-in did not match');
    case 'authority_unavailable':
      return retryLater();
    case 'invalid_state':
      return refusal('invalid_grant', 'the challenge is unknown, used or expired');
    default:
      return refusal('invalid_grant', 'the sign-in was refused');
  }
}

/** A refused email code settlement. */
function signInRefusal(outcome: AccountRefusal | 'invalid_code' | 'invalid_link'): Response {
  switch (outcome) {
    case 'invalid_code':
    case 'invalid_link':
      return refusal('invalid_code', 'that code is not right');
    case 'sso_required':
      return refusal('sso_required', 'the address signs in through its organization');
    case 'account_blocked':
      return refusal('account_blocked', 'the account cannot sign in');
    case 'email_unverified':
      return refusal('email_unverified', 'the address is not verified');
    case 'email_required':
    case 'account_missing':
    case 'link_required':
      return refusal('link_required', 'no account holds this address');
    default:
      return refusal('invalid_grant', 'the sign-in was refused');
  }
}

/** A refused passkey sign-in. */
function passkeyRefusal(
  outcome: Exclude<PasskeySignInResult['outcome'], 'signed_in' | 'temporarily_unavailable'>
): Response {
  switch (outcome) {
    case 'account_inactive':
      return refusal('account_blocked', 'the account cannot sign in');
    case 'sso_required':
      return refusal('sso_required', 'the account signs in through its organization');
    case 'unknown_passkey':
    case 'passkey_refused':
      return refusal('invalid_grant', 'the passkey is not recognised');
    case 'challenge_used':
    case 'unknown_challenge':
      return refusal('invalid_grant', 'the challenge is unknown, used or expired');
    default:
      return refusal('invalid_grant', 'the sign-in was refused');
  }
}

/** The native endpoints this module serves, or null for any other path. */
export async function handleNativeSignInRequest(
  request: Request,
  pathname: string,
  deps: NativeSignInDeps
): Promise<Response | null> {
  switch (pathname) {
    case UTS_NATIVE_SIGNIN_CHALLENGE_PATH:
      return handleNativeChallenge(request, deps);
    case UTS_NATIVE_EMAIL_START_PATH:
      return handleNativeEmailStart(request, deps);
    case UTS_NATIVE_SIGNIN_TOKEN_PATH:
      return handleNativeToken(request, deps);
    default:
      return null;
  }
}
