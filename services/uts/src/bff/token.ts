import {
  KILO_WEB_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_RECOVERY_GRANT_TYPE,
  UTS_BROWSER_RECOVERY_REQUEST_PARAM,
  UTS_GRANT_TYPES,
  firstPartyClient,
  isPersonalRuntimeControlScope,
} from '@kilocode/uts-contracts';
import { failureResponse, oauthError } from '../oauth/errors';
import type { Params } from '../oauth/params';
import { CodeVerifierSchema, s256Challenge } from '../oauth/pkce';
import {
  grantError,
  multipleClientAuthentication,
  required,
  signMinted,
  tokenSelection,
} from '../oauth/token-endpoint';
import { jsonResponse } from '../responses';
import { needsPerSessionMint } from '../scopes/policy';
import { browserSessionHandleOfExchange, isRandomCredential, sha256 } from '../token/credentials';
import { tokenResponseBody } from '../token/mint';
import {
  type ClientAuthentication,
  type ClientKeys,
  authenticateWebClient,
  browserRecoveryCodeChallenge,
  verifyBrowserRecoveryRequest,
} from './client-auth';
import type { Minted } from '../grants/store';
import { WEB_MINT_CLIENT as WEB_CLIENT, type WebClientDeps } from './deps';
import { accountHeld, invalidSession, sessionFields, webClientUnavailable } from './responses';
import type { WebSession } from './store';

/**
 * The token endpoint for `kilo-web` (design 5.1, 5.3): a request that carries a client assertion.
 * `authorization_code` serves it: the code the browser brought back to the BFF's callback, with its
 * PKCE verifier and no DPoP proof (browser grants are not DPoP-bound). `UTS_BROWSER_RECOVERY_GRANT_TYPE`
 * serves the browser recovery exchange with the same code, PKCE verifier, and no DPoP proof, plus the
 * signed recovery request whose proof must match the authenticated recovery assertion. The answer
 * names the browser session and its handle, derived from the code and the verifier, so a retry inside
 * the code's lifetime gets the same session and handle with new access tokens.
 *
 * Every other grant is `unauthorized_client`: the BFF uses only the code and browser recovery
 * exchanges and holds no refresh token.
 */

/** Browser grants are not DPoP-bound, so a DPoP proof is refused rather than ignored. */
function refuseDpop(request: Request): Response | null {
  return request.headers.has('DPoP')
    ? oauthError('invalid_request', 400, 'browser sessions are not DPoP-bound')
    : null;
}

/** Scopes restricted to a per-session mint are not accepted by browser exchanges. */
function stepUpRefusal(scopes: readonly string[], deps: WebClientDeps): Response | null {
  if (!needsPerSessionMint(scopes, deps.scopes)) return null;
  return scopes.some(isPersonalRuntimeControlScope)
    ? oauthError('invalid_scope', 400, 'runtime control scopes are minted only per session')
    : oauthError(
        'invalid_scope',
        400,
        'a staff or step-up scope is minted only per browser session'
      );
}

/** Signs the session's tokens with the session id as `sid`, then answers with the session. */
async function sessionGrant(
  deps: WebClientDeps,
  minted: Minted & { mintTime: Date },
  session: WebSession,
  handle: string,
  extra: Record<string, string>
): Promise<Response> {
  // The code's own scopes, when the request names none, are checked here before signing.
  const stepUp = stepUpRefusal(minted.scopes, deps);
  if (stepUp !== null) return stepUp;
  const signed = await signMinted(deps, WEB_CLIENT, session.sessionId, minted, {
    now: deps.now,
    issuedAtSeconds: Math.floor(minted.mintTime.getTime() / 1000),
    deadlineSeconds: Math.floor(
      Math.min(session.idleExpiresAt.getTime(), session.expiresAt.getTime()) / 1000
    ),
    ended: invalidSession,
  });
  if (signed instanceof Response) return signed;
  return jsonResponse(
    {
      ...tokenResponseBody(
        signed.claims,
        signed.tokens,
        null,
        signed.nowMs,
        Math.ceil(signed.nowMs / 1000)
      ),
      ...extra,
      session_handle: handle,
      ...sessionFields(session),
    },
    200,
    { Pragma: 'no-cache' }
  );
}

async function exchangeWebCode(
  request: Request,
  params: Params,
  deps: WebClientDeps,
  auth: Extract<ClientAuthentication, { status: 'authenticated' }>,
  keys: ClientKeys
): Promise<Response> {
  const code = required(params, 'code');
  if (code instanceof Response) return code;
  const redirectParam = params.one('redirect_uri');
  let redirectUri: string;
  if (redirectParam.status === 'present') {
    redirectUri = redirectParam.value;
  } else if (redirectParam.status === 'absent') {
    const webClient = firstPartyClient(KILO_WEB_CLIENT_ID);
    const uris =
      webClient?.kind === 'confidential_web' ? webClient.redirectUris[deps.config.environment] : [];
    if (uris.length !== 1) {
      return oauthError('invalid_request', 400, 'redirect_uri is required once');
    }
    redirectUri = uris[0];
  } else {
    return oauthError('invalid_request', 400, 'redirect_uri is required once');
  }
  const verifier = required(params, 'code_verifier');
  if (verifier instanceof Response) return verifier;
  if (!CodeVerifierSchema.safeParse(verifier).success) {
    return oauthError('invalid_request', 400, 'code_verifier is malformed');
  }
  const refused = refuseDpop(request);
  if (refused !== null) return refused;
  const selection = tokenSelection(params, deps, WEB_CLIENT);
  if (selection instanceof Response) return selection;
  const stepUpRequested = stepUpRefusal(selection.scopes ?? [], deps);
  if (stepUpRequested !== null) return stepUpRequested;
  if (!isRandomCredential(code)) return grantError('invalid_grant');

  let codeChallenge = await s256Challenge(verifier);
  let recovery: { subject: string; freshAfter: Date } | undefined;
  const requestObject = params.one(UTS_BROWSER_RECOVERY_REQUEST_PARAM);
  if (auth.recovery !== undefined) {
    if (requestObject.status !== 'present') return grantError('invalid_grant');
    const proof = await verifyBrowserRecoveryRequest(
      requestObject.value,
      keys,
      `${deps.config.endpoints.issuer}${UTS_AUTHORIZE_PATH}`,
      deps.now()
    );
    if (
      proof === null ||
      proof.state !== auth.recovery.state ||
      proof.codeChallenge !== codeChallenge
    ) {
      return grantError('invalid_grant');
    }
    codeChallenge = await browserRecoveryCodeChallenge(requestObject.value);
    recovery = { subject: auth.recovery.subject, freshAfter: new Date(proof.freshAfterMs) };
  } else if (requestObject.status !== 'absent') {
    return grantError('invalid_grant');
  }

  const handle = await browserSessionHandleOfExchange(code, verifier);
  const result = await deps.sessions(async sessions =>
    sessions.exchangeCode({
      environment: deps.config.environment,
      codeHash: await sha256(code),
      clientId: WEB_CLIENT.clientId,
      redirectUri,
      codeChallenge,
      assertion: auth.assertion,
      ...(recovery === undefined ? {} : { recovery }),
      handleHash: await sha256(handle),
      ...selection,
    })
  );
  if (result.outcome === 'assertion_replay') {
    return oauthError('invalid_client', 400, 'client authentication failed');
  }
  // A prepared hold masks the account of a valid code: the same callback can complete once it
  // aborts, and the code was not consumed, so the browser keeps its transaction and retries.
  if (result.outcome === 'account_held') {
    return accountHeld();
  }
  if (result.outcome !== 'issued') return grantError(result.outcome);
  return await sessionGrant(deps, result, result.session, handle, {});
}

/**
 * Serves a token request that carries a client assertion, which only `kilo-web` sends. Null when
 * the request carries none, so the caller serves it as another client's.
 */
export async function handleWebClientToken(
  request: Request,
  grantType: string,
  params: Params,
  deps: WebClientDeps,
  authenticated: () => void = () => undefined
): Promise<Response | null> {
  try {
    const keys = await deps.keys();
    const auth = await authenticateWebClient(
      params,
      keys,
      deps.config.endpoints.issuer,
      Math.floor(deps.now() / 1000)
    );
    if (auth.status === 'absent') return null;
    // The assertion is the one client authentication method: an `Authorization` header or a
    // `client_secret` beside it is a second (RFC 7521 section 4.2.1).
    const authorization = request.headers.get('Authorization');
    if (authorization !== null || params.all('client_secret').length > 0) {
      return multipleClientAuthentication(authorization);
    }

    if (auth.status === 'unavailable' || keys.status !== 'ready') return webClientUnavailable();
    if (auth.status === 'refused') {
      return oauthError('invalid_client', 400, 'client authentication failed');
    }
    authenticated();
    switch (grantType) {
      case UTS_GRANT_TYPES.authorizationCode:
        if (
          auth.recovery !== undefined ||
          params.one(UTS_BROWSER_RECOVERY_REQUEST_PARAM).status !== 'absent'
        )
          return grantError('invalid_grant');
        return await exchangeWebCode(request, params, deps, auth, keys.keys);
      case UTS_BROWSER_RECOVERY_GRANT_TYPE:
        if (auth.recovery === undefined) return grantError('invalid_grant');
        return await exchangeWebCode(request, params, deps, auth, keys.keys);
      default:
        return oauthError(
          'unauthorized_client',
          400,
          'the web client uses the code and browser recovery exchanges only'
        );
    }
  } catch (error) {
    return failureResponse(error, 'token');
  }
}
