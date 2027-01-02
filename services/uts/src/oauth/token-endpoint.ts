import {
  KILO_CLI_CLIENT_ID,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  KILO_WEB_CLIENT_ID,
  UTS_CLIENT_ATTESTATION_HEADERS,
  UTS_GRANT_TYPES,
  UTS_MAX_TOKENS_PER_CALL,
  UTS_ID_TOKEN_TYPE_URN,
  UTS_JWT_TOKEN_TYPE_URN,
  UTS_REFRESH_TOKEN_TYPE_URN,
  UTS_TOKEN_PATH,
  endpointScopesOfResource,
  isOidcScope,
  type UtsAccessTokenClaims,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { attestationChallengeIsValid } from '../attest/challenge';
import { type ClientAttesters, verifyClientAttestation } from '../attest/client-attestation';
import { type AttestationService, attestCodeExchange } from '../attest/gate';
import type { UtsConfig } from '../env';
import { type ExchangeService, handleTokenExchange } from '../exchange/endpoint';
import type { RefreshInvalidScopeReason } from '../grants/refresh-queries';
import type { DeviceContext, ExchangeCodeInput, GrantsAccess, Minted } from '../grants/store';
import type { IdTokenSigningAlg } from '../keys/ed25519';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import { releaseRefusal, reserveRefusal } from '../signin/limits';
import { requestNetwork } from '../signin/network';
import { grantLimitDescription } from '../signin/pages';
import {
  type MintClient,
  type ScopeRegistry,
  accountOnlyRefusal,
  clientScopeRefusal,
  orgScopeRefusal,
} from '../scopes/policy';
import {
  firstPartyRefreshTokenOfExchange,
  grantIdOfCode,
  grantIdOfFirstPartyRefreshToken,
  isRandomCredential,
  randomCredential,
  sha256,
} from '../token/credentials';
import {
  type IdTokenSignerAccess,
  type SignWithIdTokenAccess,
  type SignerAccess,
  accessTokenClaims,
  idTokenBaseClaims,
  idTokenClaims,
  logLegacyAlgUsed,
  signingAlgOfJwt,
  tokenResponseBody,
} from '../token/mint';
import { type ClientIdentity, type FirstPartyClient, requestClient } from './clients';
import { failureResponse, oauthError, temporarilyUnavailable } from './errors';
import {
  type Params,
  audiencesOfResources,
  parseRequestedScopes,
  readForm,
  resourceTargetMismatch,
  targetMismatch,
} from './params';
import { CodeVerifierSchema, s256Challenge } from './pkce';
import type { DpopNonceRead } from './dpop-nonce';
import type { IsServiceAccountActive } from '../oidc-exchange/endpoint';
import type { WorkloadOidcStoreAccess } from '../oidc-exchange/http-handler';
import { firstPartyProof, refuseThirdPartyProof, replayedDpopProof } from './proof';
import { type TokenRefusals, auditTokenRefusal, tokenErrorKeepsRefusalSlot } from './refusals';

/**
 * POST /token (design 5.3 and 5.4). Grants: `authorization_code` (DPoP-bound for a first-party
 * client), `refresh_token` (DPoP-bound first-party grant, or third-party rotation with reuse
 * detection), the RFC 8628 device grant through its hook, and the RFC 8693 token exchange, told
 * apart by `subject_token_type`: a refresh token goes to the home-widget exchange
 * (src/home-widget/exchange.ts), and anything else to the broker exchange
 * (src/exchange/endpoint.ts). `client_credentials` takes only assertions the OIDC issuer of a trust
 * policy signed (src/oidc-exchange/client-credentials.ts), and discovery does not list it.
 *
 * Each call verifies at most one DPoP proof, before the grant read, runs one SQL statement, which
 * also records the proof's `jti` under the proof's key, and signs one token per scope (up to 8)
 * in one call to the grant's signer object. A failure after the statement committed leaves the
 * grant as the statement left it and answers an error. A first-party client retries: a code
 * exchange while the code's 60-second lifetime lasts gets the same grant and the same refresh
 * token, which derives from the code and the PKCE verifier. A third-party client that lost an
 * answer authorizes again: a second use of its code, like a second use of a replaced refresh
 * token, revokes the family. A code exchange of a client that needs device attestation
 * (`kilo-mobile`) first runs the attestation step (src/attest/gate.ts): two more statements and,
 * for Android, one Play Integrity call, once per code; a retry of an attested exchange runs one.
 * Only the device grant and that attestation step read the runtime secrets (src/secrets.ts), so a
 * refresh never waits for STS (the DPoP nonce key is the direct Worker secret alone); a device
 * grant or attestation whose secret STS cannot deliver answers a retryable 503.
 *
 * A refused exchange or third-party refresh whose statement revoked a grant (a second use of a
 * code, a reused rotated token) publishes the statement's feed entries before it answers; a failed
 * publish changes nothing in the answer, and the backfill adds the entries (design 5.6).
 */

/** The RFC 8628 device grant, which the device sign-in slice provides. */
export type DeviceCodeGrant = (request: Request, params: Params) => Promise<Response>;

/** The device grant as the runtime secrets allow it: served, or not served and why. */
export type DeviceGrantState =
  | { status: 'served'; grant: DeviceCodeGrant }
  | { status: 'off' | 'misconfigured' | 'unavailable' };

/**
 * The token endpoint of `kilo-web`, which the BFF slice provides. It calls `authenticated` once
 * the client assertion verified.
 */
export type WebClientGrant = (
  request: Request,
  grantType: string,
  params: Params,
  authenticated: () => void
) => Promise<Response | null>;

/** The home-widget exchange, which src/home-widget/exchange.ts provides. */
export type HomeWidgetGrant = (request: Request, params: Params) => Promise<Response>;

type CodeAttempt = { flow: 'authorization_code'; refreshKey: string; attemptId: string };
type CompletionFlow = CodeAttempt | { flow: 'refresh_token' | 'device_code' };

export type MintObservation =
  | (CodeAttempt & { status: 'not_prepared' })
  | (CompletionFlow & {
      status: 'prepared';
      scopes: readonly string[];
      returnedRefresh: boolean;
      time: string;
    });

export type RecordMintCompletion = (observation: MintObservation) => Promise<void>;

export type TokenDeps = {
  config: UtsConfig;
  grants: GrantsAccess;
  /** The denied rows of refused grants (src/oauth/refusals.ts). */
  refusals: TokenRefusals;
  /**
   * Runs a grant handler in the request's identity-store reuse scope so consecutive statements
   * share one pg.Client. Absent for standalone callers, which open one per statement.
   */
  withStoreScope?: <Result>(work: () => Promise<Result>) => Promise<Result>;
  /** Ends the request's held identity-store connection before an external HTTP or DO RPC call. */
  releaseStore?: () => void;
  sign: SignerAccess;
  /** Signs the OIDC ID Token of a code exchange that chose an OIDC scope; absent fails it closed. */
  signIdToken?: IdTokenSignerAccess;
  /** Signs the access tokens and OIDC ID token of an authorization_code exchange in one RPC. */
  signWithIdToken?: SignWithIdTokenAccess;
  scopes: ScopeRegistry;
  publish: FeedPublish;
  recordMintCompletion?: RecordMintCompletion;
  /** The device grant, read from the runtime secrets on first use in the request. */
  deviceCodeGrant: () => Promise<DeviceGrantState>;
  /**
   * `kilo-web`, which authenticates with a client assertion (`handleWebClientToken`,
   * src/bff/token.ts): its answer, or null for a request without an assertion.
   */
  webClient: WebClientGrant;
  /**
   * The RFC 8693 broker exchange (src/exchange/endpoint.ts); null where no STS token verifier is
   * wired, and the grant is then not offered.
   */
  exchange: ExchangeService | null;
  /** The home-widget exchange (a `subject_token_type` of refresh token). */
  homeWidgetGrant: HomeWidgetGrant;
  /** Optional Workload OIDC token exchange handler (RFC 8693 id_token/jwt with service_account_id). */
  workloadOidcGrant?: HomeWidgetGrant;
  /** Optional RFC 7523 JWT bearer grant of an ID-JAG (src/oidc-exchange/id-jag.ts). */
  idJagGrant?: HomeWidgetGrant;
  /** Optional OAuth 2.0 Client Credentials grant via private_key_jwt (src/oidc-exchange/client-credentials.ts). */
  clientCredentialsGrant?: HomeWidgetGrant;
  /** Optional workload OIDC policy store & org directory for workload-oidc MCP broker exchanges. */
  workloadOidcExchange?: {
    withStore: WorkloadOidcStoreAccess;
    isServiceAccountActive: IsServiceAccountActive;
  };
  /**
   * Device attestation of a client that needs it (src/attest/gate.ts), read on first use in the
   * request: `verified` runs the attestation step before the exchange statement;
   * `unattested_development` skips it, in development without attestation config only; `refused`
   * refuses the client; `unavailable` answers a retryable 503.
   */
  attestation: () => Promise<AttestationService>;
  /**
   * The trusted attesters of `UTS_CLIENT_ATTESTERS` (src/attest/client-attestation.ts). Absent or
   * not ready refuses any request that carries the attestation headers.
   */
  clientAttesters?: () => ClientAttesters;
  /** The request's DPoP server-nonce handling (src/oauth/dpop-nonce.ts); absent turns it off. */
  dpopNonce?: DpopNonceRead;
};

/** The token endpoint on the issuer origin: the `htu` of every token request's DPoP proof. */
export function tokenEndpointUrl(config: UtsConfig): string {
  return `${config.endpoints.issuer}${UTS_TOKEN_PATH}`;
}

/** Kilo extension parameters of a first-party code exchange, shown in the user's device list. */
const DeviceParamsSchema = z.strictObject({
  label: z.optional(z.string().regex(/^[\x20-\x7e]{1,128}$/)),
  platform: z.optional(z.string().regex(/^[\x21-\x7e]{1,64}$/)),
});

const GRANT_ERRORS = {
  invalid_grant: 'the grant is invalid, expired or revoked',
  invalid_scope:
    'the scopes are not all granted, a scope needs another role in the organization, or there are more than 8',
  invalid_target: 'each resource must name a Kilo service that a requested scope belongs to',
  interaction_required: 'organization_sso_required',
  invalid_request:
    'org may only be requested by kilo-cli or kilo-mobile with an account-scoped refresh grant',
} as const;

/** The outcomes a grant statement refuses. */
type GrantErrorOutcome =
  | keyof typeof GRANT_ERRORS
  | 'grant_limit'
  | 'org_denied'
  | 'dpop_mismatch'
  | 'reuse_detected'
  | 'dpop_replay';

/** The grant errors a refusal answers with; `dpop_replay` answers a refused proof instead. */
type GrantErrorCode = keyof typeof GRANT_ERRORS | 'access_denied';

/** The OAuth error the client sees for an outcome other than a refused proof. */
function grantErrorCode(outcome: Exclude<GrantErrorOutcome, 'dpop_replay'>): GrantErrorCode {
  if (outcome === 'grant_limit' || outcome === 'org_denied') return 'access_denied';
  return outcome === 'dpop_mismatch' || outcome === 'reuse_detected' ? 'invalid_grant' : outcome;
}

/** The outcomes every caller can refuse without knowing the environment. */
type PlainGrantErrorOutcome = Exclude<GrantErrorOutcome, 'grant_limit'>;

/** The wire error of any outcome, as a refusal line names it. */
function refusalError(outcome: GrantErrorOutcome): GrantErrorCode | 'invalid_dpop_proof' {
  return outcome === 'dpop_replay' ? 'invalid_dpop_proof' : grantErrorCode(outcome);
}

/**
 * Every refused grant answers 400. A DPoP key that is not the grant's and a reused third-party
 * token answer like any invalid grant, so the response tells an attacker nothing more. A proof
 * whose `jti` the grant recorded before answers `invalid_dpop_proof`, as a refused proof does.
 */
export function grantError(outcome: PlainGrantErrorOutcome): Response {
  if (outcome === 'dpop_replay') return replayedDpopProof();
  if (outcome === 'org_denied') {
    return oauthError(
      'access_denied',
      400,
      'the account is not a member of the selected organization'
    );
  }
  if (outcome === 'dpop_mismatch' || outcome === 'reuse_detected') {
    return oauthError('invalid_grant', 400, GRANT_ERRORS.invalid_grant);
  }
  return oauthError(outcome, 400, GRANT_ERRORS[outcome]);
}

/**
 * The refusal of a stored grant's outcome. The per-account grant cap keeps the RFC 6749
 * `access_denied` code and names the page where the client's user frees a slot.
 */
function storedGrantError(
  outcome: GrantErrorOutcome,
  config: UtsConfig,
  client: MintClient
): Response {
  if (outcome !== 'grant_limit') return grantError(outcome);
  const kind = client.kind === 'third_party' ? 'third_party' : 'first_party';
  return oauthError('access_denied', 400, grantLimitDescription(config.environment, kind));
}

/**
 * The outcomes whose statement already wrote the denial: a refresh grant's `dpop_mismatch` writes
 * `ai.kilo.uts.token.denied` (migration 0004), and a third-party `reuse_detected` writes
 * `ai.kilo.uts.refresh_token.reuse_detected`. Every other stored-grant refusal is audited here
 * once, except the expected client errors in `WARN_WITHOUT_AUDIT`.
 */
const AUDITED_BY_STATEMENT: Readonly<Partial<Record<GrantErrorOutcome, true>>> = {
  dpop_mismatch: true,
  reuse_detected: true,
};

/**
 * Expected client errors: logged at warn and not audited as denied rows. A requested scope the
 * client may not hold is the client's mistake, not a refusal of the grant itself.
 */
const WARN_WITHOUT_AUDIT: Readonly<Partial<Record<GrantErrorOutcome, true>>> = {
  invalid_scope: true,
};

/**
 * The client fields of a refusal line: a first-party client id is a registered public id; a
 * third-party one is a URL a caller supplied unverified, so it stays out of the line.
 */
function clientLogFields(client: MintClient): { clientKind: MintClient['kind']; client?: string } {
  return {
    clientKind: client.kind,
    ...(client.kind === 'first_party' ? { client: client.clientId } : {}),
  };
}

/**
 * One line for a refused grant: outcomes only, never a token, a code or a subject.
 */
function logGrantRefusal(
  grantType: string,
  client: MintClient,
  outcome: GrantErrorOutcome,
  detail?: RefreshInvalidScopeReason
): void {
  const line = JSON.stringify({
    event: 'uts.token.refused',
    error: refusalError(outcome),
    reason: outcome,
    ...(detail !== undefined ? { detail } : {}),
    grantType,
    ...clientLogFields(client),
  });
  if (WARN_WITHOUT_AUDIT[outcome] === true) {
    console.warn(line);
  } else {
    console.error(line);
  }
}

/** A refusal before the grant statement runs (a malformed code or token): logged, not audited. */
export function refuseGrant(
  grantType: string,
  client: MintClient,
  outcome: PlainGrantErrorOutcome
): Response {
  logGrantRefusal(grantType, client, outcome);
  return grantError(outcome);
}

/**
 * A refusal of a stored grant: logged, and audited in the background unless its statement already
 * wrote the denial or the outcome is an expected client error (`WARN_WITHOUT_AUDIT`), which is
 * logged at warn without a denied row. The 400 answer never waits on the audit store.
 */
export function refuseStoredGrant(
  deps: Pick<TokenDeps, 'config' | 'refusals'>,
  grantType: string,
  client: MintClient,
  outcome: GrantErrorOutcome,
  auditedByStatement = false,
  detail?: RefreshInvalidScopeReason
): Response {
  logGrantRefusal(grantType, client, outcome, detail);
  if (
    auditedByStatement ||
    AUDITED_BY_STATEMENT[outcome] === true ||
    WARN_WITHOUT_AUDIT[outcome] === true
  ) {
    return storedGrantError(outcome, deps.config, client);
  }
  auditTokenRefusal(deps.refusals, deps.config.environment, {
    grantType,
    clientKind: client.kind,
    reason: outcome,
    clientId: client.clientId,
  });
  return storedGrantError(outcome, deps.config, client);
}

type TokenSelection = { scopes: string[] | null; resources: string[] | null };

/**
 * The optional `scope` and `resource` of a token request (RFC 6749 section 6, RFC 8707). A named
 * scope the client may not hold (`clientScopeRefusal`) answers `invalid_scope` before the grant
 * statement runs.
 */
export function tokenSelection(
  params: Params,
  deps: Pick<TokenDeps, 'config' | 'scopes'>,
  client: MintClient
): TokenSelection | Response {
  const scopeParam = params.one('scope');
  if (scopeParam.status === 'repeated') return oauthError('invalid_request', 400, 'scope repeats');
  let scopes: string[] | null = null;
  if (scopeParam.status === 'present') {
    scopes = parseRequestedScopes(scopeParam.value, UTS_MAX_TOKENS_PER_CALL);
    if (scopes === null) {
      return oauthError('invalid_scope', 400, 'scope must name at most 8 UTS scopes once each');
    }
    if (clientScopeRefusal(scopes, client, deps.scopes) !== null) {
      return oauthError(
        'invalid_scope',
        400,
        'a requested scope is not registered for this client'
      );
    }
  }
  const resourceValues = params.all('resource');
  let resources: string[] | null = null;
  if (resourceValues.length > 0) {
    resources = audiencesOfResources(resourceValues, deps.config.environment);
    if (
      resources === null ||
      (scopes !== null &&
        (targetMismatch(scopes, resources) ||
          resourceTargetMismatch(scopes, resourceValues, deps.config.environment)))
    ) {
      return grantError('invalid_target');
    }
    // When `scope` is omitted and any resource is a path-specific gateway endpoint, every resource
    // must be a path-specific endpoint so mixed audience-wide + endpoint resources cannot broaden
    // selection to unrelated gateway scopes; otherwise constrain selection to the endpoints' scopes.
    if (scopes === null) {
      const endpointLists = resourceValues.map(resource =>
        endpointScopesOfResource(resource, deps.config.environment)
      );
      const hasEndpointResource = endpointLists.some(list => list !== null);
      if (hasEndpointResource) {
        if (!endpointLists.every((list): list is readonly string[] => list !== null)) {
          return grantError('invalid_target');
        }
        const derived = [...new Set(endpointLists.flat())];
        if (derived.length > UTS_MAX_TOKENS_PER_CALL) return grantError('invalid_scope');
        if (clientScopeRefusal(derived, client, deps.scopes) !== null) {
          return oauthError(
            'invalid_scope',
            400,
            'a requested scope is not registered for this client'
          );
        }
        scopes = derived;
      }
    }
  }
  return { scopes, resources };
}

/** The body parameters a client authenticates with (RFC 6749 2.3.1, RFC 7521 section 4.2). */
const BODY_CLIENT_AUTH_PARAMS = [
  'client_id',
  'client_secret',
  'client_assertion',
  'client_assertion_type',
] as const;

/** RFC 6749 section 5.2's `Basic` challenge for a client that tried HTTP Basic authentication. */
const BASIC_CHALLENGE = 'Basic realm="uts"';

const BASIC_SCHEME = /^basic(?:\s|$)/i;

/**
 * The challenge of a refused client attestation: RFC 9110 section 15.5.2 requires one on every
 * 401, named after the method the client tried (draft-ietf-oauth-attestation-based-client-auth).
 */
function attestationRefused(description: string): Response {
  return oauthError('invalid_client', 401, description, {
    'WWW-Authenticate': 'OAuth-Client-Attestation realm="uts", error="invalid_client"',
  });
}

/** A request that authenticates its client in more than one way (RFC 7521 section 4.2.1). */
export function multipleClientAuthentication(authorization: string | null = null): Response {
  if (authorization !== null && BASIC_SCHEME.test(authorization)) {
    return oauthError('invalid_client', 401, 'use exactly one client authentication method', {
      'WWW-Authenticate': BASIC_CHALLENGE,
    });
  }
  return oauthError('invalid_client', 400, 'use exactly one client authentication method');
}

/**
 * Refuses a public client's request (`authorization_code`, `refresh_token`, `device_code`, the
 * ID-JAG `jwt-bearer` grant, `/revoke`, `/introspect`) that authenticates other than by
 * `client_id` alone (RFC 6749 sections 2.3 and 5.2, OAuth 2.1 sections 2.4 and 3.2.4, RFC 7521
 * section 4.2.1). HTTP Basic (alone or beside body credentials) answers 401 with a `Basic`
 * challenge; another `Authorization` header
 * beside body credentials, a `client_secret` (every public client, first-party or CIMD, is
 * `none`), or a client assertion answers 400. Null when the request may go on. The RFC 8693
 * exchanges carry their caller's `Authorization: Bearer` and never come here.
 */
export function publicClientAuthRefusal(request: Request, params: Params): Response | null {
  const authorization = request.headers.get('Authorization');
  const bodyAuth = BODY_CLIENT_AUTH_PARAMS.some(name => params.all(name).length > 0);
  if (authorization !== null) {
    if (bodyAuth) return multipleClientAuthentication(authorization);
    return BASIC_SCHEME.test(authorization)
      ? oauthError('invalid_client', 401, 'client authentication failed', {
          'WWW-Authenticate': BASIC_CHALLENGE,
        })
      : null;
  }
  if (
    params.all('client_secret').length > 0 ||
    params.all('client_assertion').length > 0 ||
    params.all('client_assertion_type').length > 0
  ) {
    return oauthError('invalid_client', 400, 'public clients authenticate by client_id alone');
  }
  return null;
}

export function carriesClientAttestation(request: Request): boolean {
  return (
    request.headers.has(UTS_CLIENT_ATTESTATION_HEADERS.attestation) ||
    request.headers.has(UTS_CLIENT_ATTESTATION_HEADERS.pop)
  );
}

/**
 * Refuses the attestation headers beside another client authentication method (`Authorization`,
 * `client_secret`, or a client assertion) on any grant (RFC 7521 section 4.2.1); null otherwise.
 */
export function mixedClientAttestation(request: Request, params: Params): Response | null {
  if (!carriesClientAttestation(request)) return null;
  const authorization = request.headers.get('Authorization');
  const otherMethod =
    authorization !== null ||
    BODY_CLIENT_AUTH_PARAMS.some(name => name !== 'client_id' && params.all(name).length > 0);
  return otherMethod ? multipleClientAuthentication(authorization) : null;
}

/**
 * Attestation-based client authentication (draft-ietf-oauth-attestation-based-client-auth): a
 * public client's request that carries either header is refused with `invalid_client` unless the
 * pair verifies for its `client_id`. Null when the request carries neither header or the pair
 * verifies; the `UTS_ATTESTATION_PARAMS` device gate runs after this unchanged.
 */
export async function clientAttestationRefusal(
  request: Request,
  params: Params,
  issuer: string,
  readAttesters: (() => ClientAttesters) | undefined,
  options?: { grants?: GrantsAccess; dpopNonce?: DpopNonceRead; endpoint?: string }
): Promise<Response | null> {
  if (!carriesClientAttestation(request)) return null;
  const attesters = readAttesters?.();
  if (attesters?.status !== 'ready') {
    return attestationRefused('client attestation is not accepted');
  }
  const clientId = params.one('client_id');
  if (clientId.status !== 'present') {
    return attestationRefused('client attestation requires client_id');
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const nonceState = options?.dpopNonce === undefined ? null : await options.dpopNonce();
  const outcome = await verifyClientAttestation({
    headers: request.headers,
    clientId: clientId.value,
    issuer,
    attesterKey: attesters.keyOf,
    ...(nonceState?.status === 'on'
      ? {
          verifyChallenge: challenge =>
            attestationChallengeIsValid(nonceState.key, challenge, nowSeconds),
        }
      : {}),
  });
  if (outcome.status !== 'valid') return attestationRefused('client attestation failed');
  if (options?.grants === undefined) return temporarilyUnavailable();
  try {
    const fresh = await options.grants(grants => grants.consumeJti(outcome.jtiUse));
    if (!fresh) return attestationRefused('client attestation PoP jti was used before');
  } catch (error) {
    return failureResponse(error, options.endpoint ?? 'token');
  }
  return null;
}

function mintClient(identity: Exclude<ClientIdentity, { kind: 'unknown' }>): MintClient {
  return identity.kind === 'first_party'
    ? { kind: 'first_party', clientId: identity.client.clientId }
    : { kind: 'third_party', clientId: identity.clientId };
}

export function required(params: Params, name: string): string | Response {
  const param = params.one(name);
  return param.status === 'present'
    ? param.value
    : oauthError('invalid_request', 400, `${name} is required once`);
}

/** Where the device that signs in is, for its device-session row. */
export function deviceContext(
  request: Request,
  params: Params,
  client: FirstPartyClient
): DeviceContext | Response {
  const label = params.one('device_label');
  const platform = params.one('device_platform');
  const parsed = DeviceParamsSchema.safeParse({
    label: label.status === 'present' ? label.value : undefined,
    platform: platform.status === 'present' ? platform.value : undefined,
  });
  if (label.status === 'repeated' || platform.status === 'repeated' || !parsed.success) {
    return oauthError('invalid_request', 400, 'device_label or device_platform is malformed');
  }
  const network = requestNetwork(request);
  return {
    label: parsed.data.label ?? client.name,
    platform: parsed.data.platform ?? 'unknown',
    clientIp: network.clientIp,
    asn: network.asn,
    country: network.country,
    city: network.city,
  };
}

/** The signed tokens of one mint, in the order of the minted scopes. */
export type SignedMint = { claims: UtsAccessTokenClaims[]; tokens: string[]; nowMs: number };

type BrowserSessionMint = {
  now: () => number;
  issuedAtSeconds: number;
  deadlineSeconds: number;
  ended: () => Response;
  cloudSession?: string;
};

type PreparedMint = { claims: UtsAccessTokenClaims[]; nowMs: number };

/**
 * Validates the mint and builds its access-token claim sets, before any signer RPC. The statement
 * already refused a role outside a scope's roles without writing anything (migration 0005), and
 * `/authorize` stored only scopes the client may hold; this last check before signing keeps a
 * token from ever carrying a scope the registry does not allow the client, or an organization
 * scope without `org` or with another role, even if the registry changed after the grant was
 * created.
 */
async function prepareAccessTokenClaims(
  deps: Pick<TokenDeps, 'config' | 'scopes'>,
  client: MintClient,
  grantId: string,
  minted: Minted,
  browserSession?: BrowserSessionMint,
  dpopJkt?: Uint8Array
): Promise<PreparedMint | Response> {
  const clientId = client.clientId;
  if (clientScopeRefusal(minted.scopes, client, deps.scopes) !== null) {
    console.error(
      JSON.stringify({ event: 'uts.token.client_scope_refused', ...clientLogFields(client) })
    );
    return oauthError('invalid_scope', 400, 'a granted scope is not registered for this client');
  }
  if (orgScopeRefusal(minted.scopes, minted.orgId, minted.orgRole, deps.scopes) !== null) {
    console.error(
      JSON.stringify({ event: 'uts.token.org_scope_refused', ...clientLogFields(client) })
    );
    return oauthError(
      'invalid_grant',
      400,
      'the organization binding or role does not match the granted scopes'
    );
  }
  if (accountOnlyRefusal(minted.scopes, minted.orgId, deps.scopes) !== null) {
    console.error(
      JSON.stringify({ event: 'uts.token.account_scope_refused', ...clientLogFields(client) })
    );
    return oauthError(
      'invalid_grant',
      400,
      'the grant names an organization for an account-only scope'
    );
  }
  const nowMs = browserSession?.now() ?? Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const issuedAtSeconds =
    browserSession?.issuedAtSeconds ??
    (minted.mintTime !== undefined ? Math.floor(minted.mintTime.getTime() / 1000) : nowSeconds);
  if (
    browserSession !== undefined &&
    browserSession.deadlineSeconds <= Math.max(Math.ceil(nowMs / 1000), issuedAtSeconds)
  ) {
    return browserSession.ended();
  }
  const claims = accessTokenClaims(
    deps.config,
    clientId,
    grantId,
    minted,
    issuedAtSeconds,
    browserSession?.deadlineSeconds,
    dpopJkt
  );
  if (browserSession?.cloudSession !== undefined) {
    claims[0].cloud_session = browserSession.cloudSession;
  }
  return { claims, nowMs };
}

/**
 * Signs the minted tokens with `grantId` as their `sid`, or answers the error.
 */
export async function signMinted(
  deps: Pick<TokenDeps, 'config' | 'sign' | 'scopes'>,
  client: MintClient,
  grantId: string,
  minted: Minted,
  browserSession?: BrowserSessionMint,
  dpopJkt?: Uint8Array
): Promise<SignedMint | Response> {
  const prepared = await prepareAccessTokenClaims(
    deps,
    client,
    grantId,
    minted,
    browserSession,
    dpopJkt
  );
  if (prepared instanceof Response) return prepared;
  const signed = await deps.sign(grantId, prepared.claims);
  if (signed.status === 'unavailable') return temporarilyUnavailable();
  if (signed.status === 'misconfigured') {
    if (browserSession !== undefined && signed.reason === 'already_expired') {
      return browserSession.ended();
    }
    return oauthError('server_error', 500);
  }
  if (browserSession !== undefined) {
    const responseNowMs = browserSession.now();
    const responseSeconds = Math.ceil(responseNowMs / 1000);
    if (browserSession.deadlineSeconds <= responseSeconds) return browserSession.ended();
    if (prepared.claims.some(claim => claim.exp <= responseSeconds)) {
      return temporarilyUnavailable();
    }
    return { claims: prepared.claims, tokens: signed.tokens, nowMs: responseNowMs };
  }
  return { claims: prepared.claims, tokens: signed.tokens, nowMs: prepared.nowMs };
}

async function observeMint(
  record: RecordMintCompletion,
  observation: MintObservation
): Promise<void> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error('receipt deadline')), 500);
  const work = record(observation);
  void work.catch(() => undefined);
  try {
    await Promise.race([work, deadline.promise]);
  } catch {
    console.error(JSON.stringify({ event: 'uts.credential_issuance.gap', flow: observation.flow }));
  } finally {
    clearTimeout(timer);
  }
}

function registeredRefreshMint(minted: Minted, registry: ScopeRegistry): Minted | null {
  const firstRetired = minted.scopes.findIndex(scope => registry(scope) === null);
  if (firstRetired === -1) return minted;

  const scopes = minted.scopes.slice(0, firstRetired);
  const tokenIds = minted.tokenIds.slice(0, firstRetired);
  for (let index = firstRetired + 1; index < minted.scopes.length; index += 1) {
    const scope = minted.scopes[index];
    if (registry(scope) === null) continue;
    scopes.push(scope);
    tokenIds.push(minted.tokenIds[index]);
  }
  return scopes.length === 0 ? null : { ...minted, scopes, tokenIds };
}

/** Signs the minted tokens and answers the token response. */
export async function completeMint(
  deps: Pick<
    TokenDeps,
    | 'config'
    | 'sign'
    | 'signIdToken'
    | 'signWithIdToken'
    | 'scopes'
    | 'recordMintCompletion'
    | 'releaseStore'
  >,
  client: MintClient,
  grantId: string,
  minted: Minted,
  refresh: { token: string; expiresAt: Date } | null,
  flow: CompletionFlow['flow'],
  dpopJkt?: Uint8Array
): Promise<Response> {
  // Signing is a Signer DO RPC: never hold the identity-store connection across it.
  deps.releaseStore?.();
  // Keep old grants usable after a scope disappears, without relaxing any still-registered policy.
  const registered = flow === 'refresh_token' ? registeredRefreshMint(minted, deps.scopes) : minted;
  if (registered === null) return oauthError('invalid_scope', 400, 'no registered scopes remain');
  // OIDC Core 3.1.3.3: the top-level `access_token` is the OIDC scope's token, the one `/userinfo`
  // accepts and the ID Token's `at_hash` binds, so it signs first.
  const oidcIndex = registered.scopes.findIndex(isOidcScope);
  const current =
    oidcIndex <= 0
      ? registered
      : {
          ...registered,
          scopes: [
            registered.scopes[oidcIndex],
            ...registered.scopes.filter((_, index) => index !== oidcIndex),
          ],
          tokenIds: [
            registered.tokenIds[oidcIndex],
            ...registered.tokenIds.filter((_, index) => index !== oidcIndex),
          ],
        };
  let signed: SignedMint | Response | undefined;
  let idToken: string | undefined;
  const signWithIdToken = deps.signWithIdToken;
  if (flow === 'authorization_code' && oidcIndex !== -1 && signWithIdToken !== undefined) {
    const combined = await signMintedWithIdToken(
      { config: deps.config, scopes: deps.scopes, signWithIdToken },
      client,
      grantId,
      current,
      dpopJkt
    );
    if (combined.status === 'signed') {
      signed = combined.signed;
      idToken = combined.idToken;
    } else if (combined.status === 'error') {
      signed = combined.response;
    }
    // `unavailable`: fall through to separate signMany and signIdToken calls, so a mint Worker
    // during a mixed-version rollout still works with an older signer object that lacks the
    // combined RPC.
  }
  if (signed === undefined) {
    signed = await signMinted(deps, client, grantId, current, undefined, dpopJkt);
    if (!(signed instanceof Response) && flow === 'authorization_code' && oidcIndex !== -1) {
      const idTokenSigned = await signIdToken(deps, client.clientId, grantId, current, signed);
      if (idTokenSigned instanceof Response) signed = idTokenSigned;
      else idToken = idTokenSigned;
    }
  }
  if (signed instanceof Response) {
    if (flow === 'authorization_code' && deps.recordMintCompletion !== undefined) {
      // This is coverage evidence only. No signed response was prepared and no receipt is written.
      await observeMint(deps.recordMintCompletion, {
        status: 'not_prepared',
        flow,
        refreshKey: grantId,
        attemptId: minted.tokenIds[0],
      });
    }
    return signed;
  }
  const body = tokenResponseBody(
    signed.claims,
    signed.tokens,
    refresh,
    signed.nowMs,
    undefined,
    idToken
  );
  const response = jsonResponse(body, 200, { Pragma: 'no-cache' });
  if (deps.recordMintCompletion !== undefined) {
    await observeMint(deps.recordMintCompletion, {
      status: 'prepared',
      ...(flow === 'authorization_code'
        ? { flow, refreshKey: grantId, attemptId: minted.tokenIds[0] }
        : { flow }),
      scopes: signed.claims.map(claims => claims.scope),
      returnedRefresh: body.refresh_token !== undefined,
      time: new Date().toISOString(),
    });
  }
  return response;
}

/**
 * OIDC Back-Channel Logout 1.0 §2.4: bind `sid` to the grant family id via `minted.oidc.sid` so
 * every ID Token (including re-signs across key rotations) carries it without adding a positional
 * parameter to `idTokenClaims`.
 */
function withMintedSid(minted: Minted, grantId: string): Minted {
  return {
    ...minted,
    oidc:
      minted.oidc === undefined
        ? { nonce: null, email: null, sid: grantId }
        : { ...minted.oidc, sid: grantId },
  };
}

type SignedWithIdTokenResult =
  | { status: 'signed'; signed: SignedMint; idToken: string }
  | { status: 'unavailable' }
  | { status: 'error'; response: Response };

/**
 * Signs the access tokens and the OIDC ID token of an authorization_code exchange in one Signer
 * DO RPC, so both share one signing key and kid. Claims the schema refuses (such as a client id
 * that is no URL) or a signer refusal answers an error, which the code exchange turns into
 * `invalid_grant`; an unavailable signer answers `unavailable`, so the caller can fall back to
 * separate `signMany` and `signIdToken` calls (an older signer during a rollout).
 */
async function signMintedWithIdToken(
  deps: Pick<TokenDeps, 'config' | 'scopes'> & {
    signWithIdToken: SignWithIdTokenAccess;
  },
  client: MintClient,
  grantId: string,
  minted: Minted,
  dpopJkt?: Uint8Array
): Promise<SignedWithIdTokenResult> {
  const prepared = await prepareAccessTokenClaims(
    deps,
    client,
    grantId,
    minted,
    undefined,
    dpopJkt
  );
  if (prepared instanceof Response) return { status: 'error', response: prepared };
  let baseClaims;
  try {
    baseClaims = idTokenBaseClaims(
      deps.config,
      client.clientId,
      withMintedSid(minted, grantId),
      Math.floor(prepared.nowMs / 1000)
    );
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'uts.token.id_token_claims_refused', error: String(error) })
    );
    return { status: 'error', response: oauthError('server_error', 500) };
  }
  const requestedAlg = minted.oidc?.signedResponseAlg;
  const options = requestedAlg === undefined ? undefined : { alg: requestedAlg };
  const result = await deps.signWithIdToken(grantId, prepared.claims, baseClaims, options);
  if (result.status === 'unavailable') return { status: 'unavailable' };
  if (result.status === 'misconfigured') {
    return { status: 'error', response: oauthError('server_error', 500) };
  }
  if (requestedAlg === 'ES384') logLegacyAlgUsed('id_token', client.clientId);
  return {
    status: 'signed',
    signed: { claims: prepared.claims, tokens: result.tokens, nowMs: prepared.nowMs },
    idToken: result.idToken,
  };
}

/**
 * The ID Token of a code exchange whose first token is the OIDC scope's (`completeMint`), when the
 * combined signer is absent. A missing signer, claims the schema refuses (such as a client id that
 * is no URL) or a signer failure answers an error, which the code exchange turns into
 * `invalid_grant`.
 */
async function signIdToken(
  deps: Pick<TokenDeps, 'config' | 'signIdToken'>,
  clientId: string,
  grantId: string,
  minted: Minted,
  signed: SignedMint
): Promise<string | Response> {
  if (deps.signIdToken === undefined) return oauthError('server_error', 500);
  const mintedWithSid: Minted = withMintedSid(minted, grantId);
  const nowSeconds = Math.floor(signed.nowMs / 1000);
  // A client whose metadata document names an algorithm gets that one or no token; every other
  // client gets the signer's current token key, whose algorithm the access token just signed names.
  const requestedAlg = minted.oidc?.signedResponseAlg;
  const options = requestedAlg === undefined ? undefined : { alg: requestedAlg };
  const expectedAlg = requestedAlg ?? signingAlgOfJwt(signed.tokens[0]);
  const buildClaims = (alg: IdTokenSigningAlg) =>
    idTokenClaims(deps.config, clientId, mintedWithSid, signed.tokens[0], nowSeconds, alg).catch(
      (error: unknown) => {
        console.error(
          JSON.stringify({ event: 'uts.token.id_token_claims_refused', error: String(error) })
        );
        return null;
      }
    );
  const claims = await buildClaims(expectedAlg);
  if (claims === null) return oauthError('server_error', 500);
  const result = await deps.signIdToken(grantId, claims, options);
  if (result.status === 'unavailable') return temporarilyUnavailable();
  if (result.status === 'misconfigured') return oauthError('server_error', 500);
  if (requestedAlg !== undefined) {
    if (requestedAlg === 'ES384') logLegacyAlgUsed('id_token', clientId);
    return result.token;
  }
  // If the signer rotated between `signMany` (access token) and `signIdToken` (EdDSA ↔ ML-DSA-87),
  // recompute `at_hash` for the ID Token's actual signing algorithm and re-sign once.
  const actualAlg = signingAlgOfJwt(result.token);
  if (actualAlg !== expectedAlg) {
    const rotatedClaims = await buildClaims(actualAlg);
    if (rotatedClaims === null) return oauthError('server_error', 500);
    const reSigned = await deps.signIdToken(grantId, rotatedClaims);
    if (reSigned.status === 'unavailable') return temporarilyUnavailable();
    if (reSigned.status === 'misconfigured') return oauthError('server_error', 500);
    if (signingAlgOfJwt(reSigned.token) !== actualAlg) return temporarilyUnavailable();
    return reSigned.token;
  }
  return result.token;
}

/**
 * A third-party code or refresh token is spent by the statement before the signer runs, and
 * replaying it is reuse: the family ends. A signer failure after that commit is terminal for
 * this credential, so it answers `invalid_grant` and the client reauthorizes, exactly as the
 * device grant does, instead of a retryable 503 that invites replay into revocation.
 */
function spentCredentialFailure(response: Response, description: string): Response {
  return response.status >= 500 ? oauthError('invalid_grant', 400, description) : response;
}

async function exchangeCode(request: Request, params: Params, deps: TokenDeps): Promise<Response> {
  const identity = requestClient(params);
  if (identity instanceof Response) return identity;
  const code = required(params, 'code');
  if (code instanceof Response) return code;
  let redirectUri: string | null;
  if (identity.kind === 'first_party') {
    const redirectParam = params.one('redirect_uri');
    if (redirectParam.status === 'present') {
      redirectUri = redirectParam.value;
    } else if (
      redirectParam.status === 'absent' &&
      identity.client.redirect.kind === 'private_use_scheme'
    ) {
      redirectUri = identity.client.redirect.uri;
    } else {
      return oauthError('invalid_request', 400, 'redirect_uri is required once');
    }
  } else {
    const redirectParam = params.one('redirect_uri');
    if (redirectParam.status === 'repeated') {
      return oauthError('invalid_request', 400, 'redirect_uri is required once');
    }
    redirectUri = redirectParam.status === 'present' ? redirectParam.value : null;
  }
  const verifier = required(params, 'code_verifier');
  if (verifier instanceof Response) return verifier;
  if (!CodeVerifierSchema.safeParse(verifier).success) {
    return oauthError('invalid_request', 400, 'code_verifier is malformed');
  }
  const client = mintClient(identity);
  const selection = tokenSelection(params, deps, client);
  if (selection instanceof Response) return selection;
  if (!isRandomCredential(code)) return refuseGrant('authorization_code', client, 'invalid_grant');

  const grantId = await grantIdOfCode(code);
  const codeHash = await sha256(code);
  const codeChallenge = await s256Challenge(verifier);
  let binding: ExchangeCodeInput['binding'];
  let refreshToken: string;
  if (identity.kind === 'first_party') {
    if (redirectUri === null) {
      return oauthError('invalid_request', 400, 'redirect_uri is required once');
    }
    const device = deviceContext(request, params, identity.client);
    if (device instanceof Response) return device;
    const proof = await firstPartyProof(request, tokenEndpointUrl(deps.config), deps.dpopNonce);
    if (proof instanceof Response) return proof;
    if (identity.client.attestation === 'required') {
      const attestation = await deps.attestation();
      if (attestation.kind === 'refused') {
        return oauthError('unauthorized_client', 400, 'device attestation is not configured here');
      }
      if (attestation.kind === 'unavailable') return temporarilyUnavailable();
      if (attestation.kind === 'unattested_development') {
        // Development without attestation config: the exchange statement's backstop still needs
        // the code marked, and the statement refuses that outside development (migration 0017).
        const environment = deps.config.environment;
        await attestation.store(store => store.exempt({ environment, codeHash }));
      } else {
        const gate = await attestCodeExchange(
          params,
          {
            code,
            codeHash,
            clientId: identity.client.clientId,
            redirectUri,
            codeChallenge,
            dpopJkt: proof.jkt,
            clientIp: requestNetwork(request).clientIp,
          },
          attestation.gate,
          request.signal
        );
        if (gate instanceof Response) return gate;
      }
    }
    binding = {
      kind: 'first_party',
      proof,
      clientClass: identity.client.clientClass,
      device,
    };
    refreshToken = await firstPartyRefreshTokenOfExchange(grantId, code, verifier);
  } else {
    const refused = refuseThirdPartyProof(request);
    if (refused !== null) return refused;
    binding = { kind: 'third_party' };
    refreshToken = randomCredential();
  }
  const clientId = client.clientId;

  const result = await deps.grants(async grants =>
    grants.exchangeCode({
      environment: deps.config.environment,
      codeHash,
      clientId,
      redirectUri,
      codeChallenge,
      binding,
      grantId,
      refreshTokenHash: await sha256(refreshToken),
      ...selection,
    })
  );
  if (result.outcome !== 'issued') {
    // A non-empty publish calls the Feed DO: release the store connection before it.
    if (result.feedEntries.length > 0) deps.releaseStore?.();
    await deps.publish(result.feedEntries);
    const audited = result.deniedAudited === true;
    return refuseStoredGrant(deps, 'authorization_code', client, result.outcome, audited);
  }
  const minted = await completeMint(
    deps,
    client,
    grantId,
    result,
    result.refreshExpiresAt === null
      ? null
      : { token: refreshToken, expiresAt: result.refreshExpiresAt },
    'authorization_code',
    binding.kind === 'first_party' ? binding.proof.jkt : undefined
  );
  return spentCredentialFailure(
    minted,
    'the authorization code was spent but its tokens could not be issued; start the sign-in again'
  );
}

async function refresh(request: Request, params: Params, deps: TokenDeps): Promise<Response> {
  const identity = requestClient(params);
  if (identity instanceof Response) return identity;
  const token = required(params, 'refresh_token');
  if (token instanceof Response) return token;
  const client = mintClient(identity);
  const selection = tokenSelection(params, deps, client);
  if (selection instanceof Response) return selection;

  const orgParam = params.one('org');
  if (orgParam.status === 'repeated') {
    return oauthError('invalid_request', 400, 'org repeats');
  }
  let requestedOrgId: string | null = null;
  if (orgParam.status === 'present') {
    if (
      identity.kind !== 'first_party' ||
      (identity.client.clientId !== KILO_CLI_CLIENT_ID &&
        identity.client.clientId !== KILO_MOBILE_CLIENT_ID)
    ) {
      return oauthError(
        'invalid_request',
        400,
        'org may only be requested by kilo-cli or kilo-mobile on refresh_token'
      );
    }
    const parsedOrg = z.uuid().safeParse(orgParam.value);
    if (!parsedOrg.success) {
      return oauthError('invalid_request', 400, 'org must be a UUID');
    }
    requestedOrgId = parsedOrg.data.toLowerCase();
  }

  if (identity.kind === 'first_party') {
    const grantId = grantIdOfFirstPartyRefreshToken(token);
    if (grantId === null) return refuseGrant('refresh_token', client, 'invalid_grant');
    const proof = await firstPartyProof(request, tokenEndpointUrl(deps.config), deps.dpopNonce);
    if (proof instanceof Response) return proof;
    let invalidScopeDetail: RefreshInvalidScopeReason | undefined;
    const result = await deps.grants(async grants =>
      grants.refreshFirstParty({
        environment: deps.config.environment,
        tokenHash: await sha256(token),
        grantId,
        clientId: identity.client.clientId,
        proof,
        ...(requestedOrgId !== null ? { requestedOrgId } : {}),
        ...selection,
        onInvalidScope: reason => {
          invalidScopeDetail = reason;
        },
      })
    );
    if (result.outcome !== 'issued')
      return result.outcome === 'temporarily_unavailable'
        ? temporarilyUnavailable()
        : refuseStoredGrant(
            deps,
            'refresh_token',
            client,
            result.outcome,
            false,
            result.outcome === 'invalid_scope' ? invalidScopeDetail : undefined
          );
    // Home-widget child grants (`parent_grant_id IS NOT NULL`) use the Bearer-only
    // `HomeWidgetGrantResponseSchema` on initial exchange; exempt only those child grants so
    // regular first-party grants narrowed to `kilo-api:home-widget.use` stay DPoP-bound.
    return await completeMint(
      deps,
      client,
      grantId,
      result,
      null,
      'refresh_token',
      result.isChildGrant === true ? undefined : proof.jkt
    );
  }

  const refused = refuseThirdPartyProof(request);
  if (refused !== null) return refused;
  if (!isRandomCredential(token)) return refuseGrant('refresh_token', client, 'invalid_grant');
  const rotated = randomCredential();
  const result = await deps.grants(async grants =>
    grants.refreshThirdParty({
      environment: deps.config.environment,
      tokenHash: await sha256(token),
      clientId: identity.clientId,
      newTokenHash: await sha256(rotated),
      selectedMcpEnabled: deps.scopes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE) !== null,
      ...selection,
    })
  );
  if (result.outcome === 'slow_down') {
    return oauthError('temporarily_unavailable', 429, 'the refresh token rotated moments ago', {
      'Retry-After': String(result.retryAfterSeconds),
    });
  }
  if (result.outcome !== 'issued') {
    // A non-empty publish calls the Feed DO: release the store connection before it.
    if (result.feedEntries.length > 0) deps.releaseStore?.();
    await deps.publish(result.feedEntries);
    return refuseStoredGrant(deps, 'refresh_token', client, result.outcome);
  }
  return spentCredentialFailure(
    await completeMint(
      deps,
      client,
      result.familyId,
      result,
      { token: rotated, expiresAt: result.refreshExpiresAt },
      'refresh_token'
    ),
    'the refresh token was rotated but its tokens could not be issued; sign in again'
  );
}

export async function handleToken(request: Request, deps: TokenDeps): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  const form = await readForm(request);
  if (form.status === 'invalid') return oauthError('invalid_request', 400, form.description);
  const grantType = form.params.one('grant_type');
  if (grantType.status !== 'present') {
    return oauthError('invalid_request', 400, 'grant_type is required once');
  }
  // One refusal slot is reserved per writer at entry, before any grant statement, DPoP check
  // or device-poll write runs, so concurrent bad requests cannot all pass a pre-check before
  // the first refusal charges. A null address takes the shared `unknown` bucket. The slot is
  // released below on any outcome that is not a refusal; a refusal keeps it.
  const clientIp = requestNetwork(request).clientIp;
  const reservation = reserveRefusal(clientIp, 'token_exchange');
  if (!reservation.allowed) {
    return oauthError('temporarily_unavailable', 429, undefined, {
      'Retry-After': String(reservation.retryAfterSeconds),
    });
  }
  // The slot bounds anonymous callers only: Web and the STS brokers forward many users' requests
  // from one address, so one user's refused grant must never refuse the others.
  let callerAuthenticated = false;
  const onCallerAuthenticated = () => {
    callerAuthenticated = true;
  };
  let response: Response;
  try {
    const mixed = mixedClientAttestation(request, form.params);
    // Route `client_credentials` for non-`kilo-web` callers directly to `clientCredentialsGrant`
    // so managed service account (`bot-sa-*`) `private_key_jwt` assertions are not intercepted by
    // `kilo-web`'s BFF assertion verifier. `kilo-web` assertions still go to `webClient`.
    const requestedClientId = form.params.one('client_id');
    const isWorkloadClientCredentials =
      grantType.value === UTS_GRANT_TYPES.clientCredentials &&
      deps.clientCredentialsGrant !== undefined &&
      !(requestedClientId.status === 'present' && requestedClientId.value === KILO_WEB_CLIENT_ID);
    // A client assertion is `kilo-web`'s for all other grants: it never falls back to a public
    // client's handling. Requests without assertion parameters skip the lookup entirely.
    const hasClientAssertion =
      form.params.all('client_assertion').length > 0 ||
      form.params.all('client_assertion_type').length > 0;
    const web =
      mixed ??
      (isWorkloadClientCredentials || !hasClientAssertion
        ? null
        : await deps.webClient(request, grantType.value, form.params, onCallerAuthenticated));
    const publicClient =
      grantType.value === UTS_GRANT_TYPES.authorizationCode ||
      grantType.value === UTS_GRANT_TYPES.refreshToken ||
      grantType.value === UTS_GRANT_TYPES.deviceCode ||
      grantType.value === UTS_GRANT_TYPES.jwtBearer;
    const refused =
      web === null && publicClient
        ? (publicClientAuthRefusal(request, form.params) ??
          (await clientAttestationRefusal(
            request,
            form.params,
            deps.config.endpoints.issuer,
            deps.clientAttesters,
            { grants: deps.grants, dpopNonce: deps.dpopNonce }
          )))
        : null;
    if (web !== null) {
      response = web;
    } else if (refused !== null) {
      response = refused;
    } else {
      switch (grantType.value) {
        case UTS_GRANT_TYPES.authorizationCode:
          response =
            deps.withStoreScope === undefined
              ? await exchangeCode(request, form.params, deps)
              : await deps.withStoreScope(() => exchangeCode(request, form.params, deps));
          break;
        case UTS_GRANT_TYPES.refreshToken:
          response =
            deps.withStoreScope === undefined
              ? await refresh(request, form.params, deps)
              : await deps.withStoreScope(() => refresh(request, form.params, deps));
          break;
        case UTS_GRANT_TYPES.deviceCode: {
          const device = await deps.deviceCodeGrant();
          if (device.status === 'served') {
            response =
              deps.withStoreScope === undefined
                ? await device.grant(request, form.params)
                : await deps.withStoreScope(() => device.grant(request, form.params));
          } else if (device.status === 'unavailable') response = temporarilyUnavailable();
          else response = oauthError('unsupported_grant_type', 400);
          break;
        }
        case UTS_GRANT_TYPES.tokenExchange: {
          // The mobile app's refresh token is the home-widget exchange's subject, and a UTS access
          // token the broker's.
          const subjectType = form.params.one('subject_token_type');
          const serviceAccountId = form.params.one('service_account_id');
          if (
            subjectType.status === 'present' &&
            subjectType.value === UTS_REFRESH_TOKEN_TYPE_URN
          ) {
            response = await deps.homeWidgetGrant(request, form.params);
          } else if (
            deps.workloadOidcGrant &&
            subjectType.status === 'present' &&
            (subjectType.value === UTS_ID_TOKEN_TYPE_URN ||
              subjectType.value === UTS_JWT_TOKEN_TYPE_URN)
          ) {
            if (serviceAccountId.status === 'repeated') {
              response = oauthError(
                'invalid_request',
                400,
                'service_account_id must not be repeated'
              );
            } else if (serviceAccountId.status !== 'present') {
              response = oauthError('invalid_request', 400, 'service_account_id is required');
            } else {
              response = await deps.workloadOidcGrant(request, form.params);
            }
          } else if (deps.exchange === null) {
            response = oauthError('unsupported_grant_type', 400);
          } else {
            response = await handleTokenExchange(request, form.params, {
              ...deps,
              exchange: deps.exchange,
              onCallerAuthenticated,
              ...(deps.workloadOidcExchange !== undefined
                ? { workloadOidcExchange: deps.workloadOidcExchange }
                : {}),
            });
          }
          break;
        }
        case UTS_GRANT_TYPES.jwtBearer:
          response = deps.idJagGrant
            ? await deps.idJagGrant(request, form.params)
            : oauthError('unsupported_grant_type', 400);
          break;
        case UTS_GRANT_TYPES.clientCredentials:
          response = deps.clientCredentialsGrant
            ? await deps.clientCredentialsGrant(request, form.params)
            : oauthError('unsupported_grant_type', 400);
          break;
        default:
          response = oauthError('unsupported_grant_type', 400);
      }
    }
  } catch (error) {
    releaseRefusal(reservation.reservation);
    return failureResponse(error, 'token');
  }
  // Only a grant refusal keeps the reserved slot: a success, a device poll still pending, and a
  // DPoP nonce challenge release it and never spend the writer's refusal window. Every other 4xx
  // keeps it, including refusals a grant statement already ran for (`access_denied` from an
  // organization refusal, `invalid_scope`, a replayed proof's `invalid_dpop_proof`). An
  // authenticated caller's refusal releases it too, except `invalid_client`: a replayed client
  // assertion verifies but does not authenticate.
  let refusal = false;
  if (response.status >= 400 && response.status < 500) {
    const error = await response
      .clone()
      .json()
      .then(body =>
        body !== null && typeof body === 'object' && 'error' in body ? body.error : undefined
      )
      .catch(() => undefined);
    refusal =
      tokenErrorKeepsRefusalSlot(response.status, error) &&
      (!callerAuthenticated || error === 'invalid_client');
  }
  if (!refusal) releaseRefusal(reservation.reservation);
  return response;
}
