import {
  GuidedClaimRequestSchema,
  GuidedStartRequestSchema,
  UTS_GUIDED_CLAIM_PATH,
  UTS_GUIDED_CLAIM_SCOPE,
  UTS_GUIDED_LAUNCH_PATH,
  UTS_GUIDED_START_PATH,
  UTS_GUIDED_START_SCOPE,
  UTS_GUIDED_WEB_RETURN_PATH,
  UTS_SSO_CALLBACK_PATH,
  UtsGuidedProviderSchema,
  utsProviderCallbackPath,
  type GuidedObservation,
} from '@kilocode/uts-contracts';
import { classifyFailure } from '../oauth/errors';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { isRandomCredential, randomCredential, sha256 } from '../token/credentials';
import {
  type SignInMethods,
  clearedFlowCookie,
  flowBinder,
  flowCookie,
  flowCookieName,
  flowSecrets,
  newFlow,
  readForm,
  redirectWithCookies,
  refusalPage,
} from './flows';
import type { GuidedCallbackObservation } from './guided-store';
import { continuePage, unavailablePage } from './pages';
import {
  authorizationUrl,
  type IdentityResult,
  workosAuthorizationUrl,
} from './providers/exchange';
import type { SignInConfig } from './providers/config';
import type { FlowProvider } from './providers/store';

function unavailable(retryAfter = 2): Response {
  return jsonResponse({ status: 'unavailable' }, 503, { 'Retry-After': String(retryAfter) });
}

async function readRequest(request: Request): Promise<unknown> {
  if (
    request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
  ) {
    return null;
  }
  const text = await readBoundedText(request.body, 1024);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function observationCurrent(settings: SignInConfig, observation: GuidedObservation): boolean {
  if (observation.provider === 'workos') {
    const sso = settings.sso;
    return (
      sso.status === 'on' &&
      sso.clientId === observation.registration &&
      new URL(sso.endpoints.token).origin === observation.issuer
    );
  }
  const oauth = settings.providers[observation.provider];
  return (
    oauth.status === 'on' &&
    oauth.spec.protocol === 'oidc' &&
    oauth.credentials.clientId === observation.registration &&
    oauth.spec.endpoints.issuers.includes(observation.issuer)
  );
}

export async function handleGuidedInternalRequest(
  request: Request,
  pathname: string,
  serviceTokens: ServiceTokenVerifier,
  signInMethods: () => Promise<SignInMethods | null>
): Promise<Response | null> {
  const start = pathname === UTS_GUIDED_START_PATH;
  if (!start && pathname !== UTS_GUIDED_CLAIM_PATH) return null;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const scope = start ? UTS_GUIDED_START_SCOPE : UTS_GUIDED_CLAIM_SCOPE;
  const check = await serviceTokens(request.headers.get('Authorization'), scope);
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
    case 'workload_refused':
      return jsonResponse({ error: 'insufficient_scope' }, 403);
    case 'unavailable':
      return unavailable(check.retryAfterSeconds);
    case 'verified':
      if (check.workload !== 'web') return jsonResponse({ error: 'insufficient_scope' }, 403);
      break;
  }
  try {
    const body = await readRequest(request);
    const parsed = start
      ? { kind: 'start' as const, body: GuidedStartRequestSchema.safeParse(body) }
      : { kind: 'claim' as const, body: GuidedClaimRequestSchema.safeParse(body) };
    if (!parsed.body.success) return jsonResponse({ error: 'invalid_request' }, 400);
    const methods = await signInMethods();
    if (methods?.guided === undefined || !methods.config.guidedMigration?.webOrigin) {
      return unavailable();
    }
    const { guided, settings } = methods;
    const data = parsed.body.data;
    if (parsed.kind === 'claim') {
      const claim = await guided(store => store.claim(data.intent_id));
      return jsonResponse(
        claim.status !== 'verified' || observationCurrent(settings, claim)
          ? claim
          : { status: 'denied' },
        200
      );
    }
    const input = parsed.body.data;
    let registration: string;
    if (input.provider === 'workos') {
      if (settings.sso.status !== 'on') return unavailable();
      registration = settings.sso.clientId;
    } else {
      const oauth = settings.providers[input.provider];
      if (oauth.status !== 'on' || oauth.spec.protocol !== 'oidc') return unavailable();
      registration = oauth.credentials.clientId;
    }
    const launchToken = randomCredential();
    const launchHash = await sha256(launchToken);
    const created = await guided(store =>
      store.begin(
        input.intent_id,
        input.provider,
        registration,
        launchHash,
        input.expires_at,
        input.provider === 'workos' ? input.sso_authority : undefined
      )
    );
    if (created === null) return jsonResponse({ status: 'denied' }, 409);
    return jsonResponse(
      {
        launch_url: `${methods.config.endpoints.issuer}${UTS_GUIDED_LAUNCH_PATH}`,
        launch_token: launchToken,
        registration,
        ...(created.workos_connection_id === null
          ? {}
          : { workos_connection_id: created.workos_connection_id }),
      },
      200
    );
  } catch (error) {
    classifyFailure(error, 'guided_internal');
    return unavailable();
  }
}

// A separate cookie namespace makes a guided callback incapable of authorizing a normal flow.
const guidedCookieName = (stateHash: Uint8Array) => `${flowCookieName(stateHash)}_guided`;

export async function handleGuidedLaunch(
  request: Request,
  pathname: string,
  methods: SignInMethods
): Promise<Response | null> {
  if (pathname !== UTS_GUIDED_LAUNCH_PATH || methods.guided === undefined) return null;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const webOrigin = methods.config.guidedMigration?.webOrigin;
  if (!webOrigin) return unavailablePage(true);
  if (request.headers.get('Origin') !== webOrigin) {
    return jsonResponse({ error: 'forbidden_origin' }, 403);
  }
  const form = await readForm(request);
  const token = form?.get('launch_token');
  if (form?.size !== 1 || typeof token !== 'string' || !isRandomCredential(token)) {
    return refusalPage('invalid_state', null);
  }
  const flow = await newFlow();
  try {
    const launchHash = await sha256(token);
    const launch = await methods.guided(store =>
      store.launch(launchHash, flow.stateHash, flow.binderHash)
    );
    if (launch === null) return refusalPage('invalid_state', null);
    const issuer = methods.config.endpoints.issuer;
    let target: URL;
    if (launch.provider === 'workos') {
      const sso = methods.settings.sso;
      if (
        sso.status !== 'on' ||
        sso.clientId !== launch.registration ||
        launch.workos_connection_id === null
      ) {
        return unavailablePage(true);
      }
      target = workosAuthorizationUrl(
        sso,
        `${issuer}${UTS_SSO_CALLBACK_PATH}`,
        flow.state,
        launch.workos_connection_id
      );
    } else {
      const oauth = methods.settings.providers[launch.provider];
      if (
        oauth.status !== 'on' ||
        oauth.spec.protocol !== 'oidc' ||
        oauth.credentials.clientId !== launch.registration
      ) {
        return unavailablePage(true);
      }
      const redirectUri = `${issuer}${utsProviderCallbackPath(launch.provider)}`;
      const { challenge, nonce } = await flowSecrets(flow.binder);
      target = authorizationUrl(oauth.spec, launch.registration, redirectUri, {
        state: flow.state,
        challenge,
        nonce,
      });
    }
    // Navigate from a UTS page rather than carrying the Web form POST's CSP across to the provider.
    const response = continuePage(
      'Continuing to reconnect your sign-in method.',
      target.toString()
    );
    response.headers.append(
      'Set-Cookie',
      flowCookie(guidedCookieName(flow.stateHash), flow.binder)
    );
    return response;
  } catch (error) {
    return unavailablePage(classifyFailure(error, 'guided_launch') === 'retryable');
  }
}

export async function handleGuidedCallback(
  request: Request,
  methods: SignInMethods,
  provider: FlowProvider,
  registration: string,
  params: URLSearchParams,
  identityOf: (
    code: string,
    secrets: { verifier: string; nonce: string }
  ) => Promise<IdentityResult>,
  workosIssuer?: string
): Promise<Response | null> {
  const { guided } = methods;
  const guidedProvider = UtsGuidedProviderSchema.safeParse(provider);
  const state = params.get('state');
  if (
    guided === undefined ||
    !guidedProvider.success ||
    state === null ||
    !isRandomCredential(state)
  ) {
    return null;
  }
  // Regular sign-ins on this callback have no guided cookie and need no extra database access.
  const stateHash = await sha256(state);
  const cookie = guidedCookieName(stateHash);
  const binder = flowBinder(request, cookie);
  if (binder === null) return null;
  const cleared = clearedFlowCookie(cookie);
  const withCleared = (response: Response) => {
    response.headers.append('Set-Cookie', cleared);
    return response;
  };
  const webOrigin = methods.config.guidedMigration?.webOrigin;
  if (!webOrigin) return withCleared(unavailablePage(true));
  try {
    const binderHash = await sha256(binder);
    const intentId = await guided(store =>
      store.takeCallback(guidedProvider.data, registration, stateHash, binderHash)
    );
    if (intentId === null) return withCleared(refusalPage('invalid_state', null));
    const code = params.get('code');
    let observation: GuidedCallbackObservation | null = null;
    if (code !== null && !params.has('error')) {
      const result = await identityOf(code, await flowSecrets(binder));
      if (result.status === 'ok') {
        const identity = result.identity;
        const issuer = provider === 'workos' ? workosIssuer : identity.issuer;
        if (issuer !== undefined) {
          observation = {
            issuer,
            subject: identity.subject,
            email: provider === 'workos' || identity.emailProven ? identity.email : null,
            workosOrganizationId: identity.workosOrganizationId,
            workosConnectionId: identity.workosConnectionId,
          };
        }
      }
    }
    if (!(await guided(store => store.settle(intentId, observation)))) {
      return withCleared(refusalPage('invalid_state', null));
    }
    const target = `${webOrigin}${UTS_GUIDED_WEB_RETURN_PATH}`;
    const response =
      request.method === 'POST'
        ? withCleared(continuePage('Returning to your account.', target))
        : redirectWithCookies(target, [cleared]);
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
  } catch (error) {
    return withCleared(unavailablePage(classifyFailure(error, 'guided_callback') === 'retryable'));
  }
}
