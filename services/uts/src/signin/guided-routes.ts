import {
  GuidedClaimRequestSchema,
  GuidedLaunchFormSchema,
  GuidedResumeFormSchema,
  GuidedResumePrepareRequestSchema,
  GuidedStartRequestSchema,
  UTS_GUIDED_CLAIM_PATH,
  UTS_GUIDED_CLAIM_SCOPE,
  UTS_GUIDED_LAUNCH_PATH,
  UTS_GUIDED_PREVIOUS_PATH,
  UTS_GUIDED_RESUME_PATH,
  UTS_GUIDED_RESUME_PREPARE_PATH,
  UTS_GUIDED_RESUME_SCOPE,
  UTS_GUIDED_START_PATH,
  UTS_GUIDED_START_SCOPE,
  UTS_GUIDED_WEB_RETURN_PATH,
  UTS_SSO_CALLBACK_PATH,
  UtsGuidedProviderSchema,
  utsProviderCallbackPath,
  KILO_WEB_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
} from '@kilocode/uts-contracts';
import { classifyFailure } from '../oauth/errors';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { isRandomCredential, randomCredential, sha256 } from '../token/credentials';
import { openReturnPath, continuedReturnPath, plainReturnPath } from './device/continuation';
import {
  type SignInMethods,
  clearedFlowCookie,
  flowBinder,
  flowCookie,
  flowCookieName,
  flowSecrets,
  guidedMigrationPage,
  guidedContinuationCookieName,
  newFlow,
  readForm,
  redirectWithCookies,
  refusalPage,
  returnPathOf,
} from './flows';
import { guidedRegistrationCurrent } from './guided-registration';
import type { GuidedCallbackObservation } from './guided-store';
import { anonymousWriteRefusal } from './limits';
import { requestNetwork } from './network';
import { continuePage, escapeHtml, page, unavailablePage } from './pages';
import { isSameOriginPost } from './requests';
import { endSessionCookie } from './session';
import {
  authorizationUrl,
  type IdentityResult,
  workosAuthorizationUrl,
} from './providers/exchange';
import type { FlowProvider } from './providers/store';

function unavailable(retryAfter = 2): Response {
  return jsonResponse({ status: 'unavailable' }, 503, { 'Retry-After': String(retryAfter) });
}

async function readRequest(request: Request, maxBytes: number): Promise<unknown> {
  if (
    request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
  ) {
    return null;
  }
  const text = await readBoundedText(request.body, maxBytes);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The `state` of a resumed `kilo-web` authorization, or null for any other return. */
function webAuthorizationState(returnTo: string): string | null {
  let url: URL;
  try {
    url = new URL(returnTo, 'https://issuer.invalid');
  } catch {
    return null;
  }
  if (url.origin !== 'https://issuer.invalid' || url.pathname !== UTS_AUTHORIZE_PATH) return null;
  const [client, extraClient] = url.searchParams.getAll('client_id');
  const [state, extraState] = url.searchParams.getAll('state');
  return client === KILO_WEB_CLIENT_ID &&
    extraClient === undefined &&
    extraState === undefined &&
    state !== undefined &&
    isRandomCredential(state)
    ? state
    : null;
}

export async function handleGuidedInternalRequest(
  request: Request,
  pathname: string,
  serviceTokens: ServiceTokenVerifier,
  signInMethods: () => Promise<SignInMethods | null>
): Promise<Response | null> {
  const kind =
    pathname === UTS_GUIDED_START_PATH
      ? 'start'
      : pathname === UTS_GUIDED_CLAIM_PATH
        ? 'claim'
        : pathname === UTS_GUIDED_RESUME_PREPARE_PATH
          ? 'resume'
          : null;
  if (kind === null) return null;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const scope =
    kind === 'start'
      ? UTS_GUIDED_START_SCOPE
      : kind === 'claim'
        ? UTS_GUIDED_CLAIM_SCOPE
        : UTS_GUIDED_RESUME_SCOPE;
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
    const body = await readRequest(request, kind === 'start' ? 4096 : 1024);
    const parsed =
      kind === 'start'
        ? { kind: 'start' as const, body: GuidedStartRequestSchema.safeParse(body) }
        : kind === 'claim'
          ? { kind: 'claim' as const, body: GuidedClaimRequestSchema.safeParse(body) }
          : { kind: 'resume' as const, body: GuidedResumePrepareRequestSchema.safeParse(body) };
    if (!parsed.body.success) return jsonResponse({ error: 'invalid_request' }, 400);
    const methods = await signInMethods();
    if (methods?.guided === undefined || !methods.config.guidedMigration?.webOrigin) {
      return unavailable();
    }
    const { guided, settings } = methods;
    if (parsed.kind === 'resume') {
      const { resume_token: token, ...input } = parsed.body.data;
      const hash = await sha256(token);
      const prepared = await guided(store => store.prepareResume(input, hash));
      if (!prepared) return jsonResponse({ status: 'denied' }, 200);
      const stored = await guided(store => store.readContinuationReturn(input.flow_id));
      const webState = stored === null ? null : webAuthorizationState(plainReturnPath(stored));
      return jsonResponse(
        { status: 'prepared', ...(webState === null ? {} : { web_authorization_state: webState }) },
        200
      );
    }
    if (parsed.kind === 'claim') {
      const { intent_id: intentId, completion_token: completionToken } = parsed.body.data;
      const completionHash = await sha256(completionToken);
      const claim = await guided(store => store.claim(intentId, completionHash));
      return jsonResponse(
        claim.status !== 'verified' || guidedRegistrationCurrent(settings, claim)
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
        input.provider === 'workos' ? input.sso_authority : undefined,
        input.flow_id,
        input.import_binding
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

async function uniqueForm(request: Request): Promise<Record<string, string> | null> {
  const encoded = await readForm(request);
  if (encoded === null) return null;
  const fields = Object.fromEntries(encoded);
  return Object.keys(fields).length === encoded.size ? fields : null;
}

export async function handleGuidedContinuation(
  request: Request,
  pathname: string,
  methods: SignInMethods
): Promise<Response | null> {
  const { guided } = methods;
  if (guided === undefined) return null;
  if (pathname === UTS_GUIDED_PREVIOUS_PATH) {
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    }
    if (!isSameOriginPost(request)) return jsonResponse({ error: 'forbidden_origin' }, 403);
    const form = await readForm(request);
    if (form === null) return refusalPage('invalid_state', null);
    const limited = anonymousWriteRefusal(requestNetwork(request).clientIp, 'guided_sign_in_start');
    if (limited !== null) return limited;
    return await guidedMigrationPage(methods, returnPathOf(form.get('return_to')));
  }
  if (pathname !== UTS_GUIDED_RESUME_PATH) return null;
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const webOrigin = methods.config.guidedMigration?.webOrigin;
  if (!webOrigin || request.headers.get('Origin') !== webOrigin) {
    return jsonResponse({ error: 'forbidden_origin' }, 403);
  }
  const body = GuidedResumeFormSchema.safeParse(await uniqueForm(request));
  if (!body.success) return refusalPage('invalid_state', null);
  const { flow_id: flowId, intent_id: intentId, resume_token: resumeToken } = body.data;
  const cookie = guidedContinuationCookieName(flowId);
  const binder = flowBinder(request, cookie);
  if (binder === null) return refusalPage('invalid_state', null);
  const limited = anonymousWriteRefusal(requestNetwork(request).clientIp, 'guided_sign_in_resume');
  if (limited !== null) return limited;
  try {
    const hash = await sha256(binder);
    const resumeHash = await sha256(resumeToken);
    const stored = await guided(store =>
      store.takeContinuation(flowId, intentId, hash, resumeHash)
    );
    if (stored === null) return refusalPage('invalid_state', null);
    const allowed = returnPathOf(plainReturnPath(stored));
    const back =
      plainReturnPath(stored) !== allowed
        ? { returnTo: allowed, cookies: [] }
        : methods.email.status === 'on'
          ? await openReturnPath(methods.email.hashKey, stored)
          : continuedReturnPath(stored);
    return redirectWithCookies(back.returnTo, [
      clearedFlowCookie(cookie),
      endSessionCookie(),
      ...back.cookies,
    ]);
  } catch (error) {
    return unavailablePage(classifyFailure(error, 'guided_resume') === 'retryable');
  }
}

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
  const body = GuidedLaunchFormSchema.safeParse(await uniqueForm(request));
  if (!body.success) return refusalPage('invalid_state', null);
  const { launch_token: token, flow_id: flowId } = body.data;
  const flowBinderValue =
    flowId === undefined ? null : flowBinder(request, guidedContinuationCookieName(flowId));
  if (flowId !== undefined && flowBinderValue === null) return refusalPage('invalid_state', null);
  const limited = anonymousWriteRefusal(requestNetwork(request).clientIp, 'guided_sign_in_start');
  if (limited !== null) return limited;
  const flow = await newFlow();
  try {
    const launchHash = await sha256(token);
    const flowBinderHash = flowBinderValue === null ? undefined : await sha256(flowBinderValue);
    const launch = await methods.guided(store =>
      store.launch(launchHash, flow.stateHash, flow.binderHash, flowId, flowBinderHash)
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
    const attempt = await guided(store =>
      store.takeCallback(guidedProvider.data, registration, stateHash, binderHash)
    );
    if (attempt === null) return withCleared(refusalPage('invalid_state', null));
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
    const completionToken = randomCredential();
    const completionHash = await sha256(completionToken);
    if (!(await guided(store => store.settle(attempt.intent_id, observation, completionHash)))) {
      return withCleared(refusalPage('invalid_state', null));
    }
    const target = `${webOrigin}${UTS_GUIDED_WEB_RETURN_PATH}`;
    const flow =
      attempt.flow_id === null
        ? ''
        : `<input type="hidden" name="flow_id" value="${escapeHtml(attempt.flow_id)}">`;
    const response = withCleared(
      page(
        'Returning to your account',
        'guided-return',
        `<form id="guided-return" method="post" action="${escapeHtml(target)}">${flow}<input type="hidden" name="completion_token" value="${escapeHtml(completionToken)}"><button type="submit">Return to your account</button></form>`,
        200,
        webOrigin
      )
    );
    response.headers.set('Referrer-Policy', 'strict-origin');
    return response;
  } catch (error) {
    return withCleared(unavailablePage(classifyFailure(error, 'guided_callback') === 'retryable'));
  }
}
