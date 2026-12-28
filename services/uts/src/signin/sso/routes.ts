import {
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_SSO_CALLBACK_PATH,
  UTS_SSO_START_PATH,
} from '@kilocode/uts-contracts';
import { jsonResponse } from '../../responses';
import {
  type DeviceRenewalBinding,
  approvalSession,
  deviceRenewalReturnTo,
} from '../device/continuation';
import {
  type SignInMethods,
  beginFlow,
  cancelledFlowPage,
  deviceRecoveryOfRequest,
  finishFlow,
  readForm,
  returnPathOf,
} from '../flows';
import { mailAddress } from '../email/address';
import { requiresReauthentication } from '../reauthentication';
import { isSameOriginPost } from '../requests';
import { appSignInHref, messagePage, unavailablePage } from '../pages';
import { type SsoConfig, logMisconfigured } from '../providers/config';
import { workosAuthorizationUrl, workosIdentity } from '../providers/exchange';
import { sessionCookieValue } from '../session';

/**
 * The SSO start of `email`, from `POST /signin/sso/start` or from the sign-in page's one address
 * field (`POST /signin/email/start`): the flow records the org's one active connection, and the
 * answer is a page that navigates to WorkOS. The start counts its own anonymous write; the email
 * start's domain lookup counts in its own window, so one flow is one lookup and one start.
 */
export async function startSso(
  request: Request,
  methods: SignInMethods,
  sso: Extract<SsoConfig, { status: 'on' }>,
  form: URLSearchParams,
  email: string,
  returnTo: string,
  /** The device approval's binding, when this start came from its always-offered SSO recovery. */
  deviceRecoveryApprovalSession: string | null = null,
  /** The initiating account and session of an automatic device renewal; null for a form's start. */
  deviceRenewal: DeviceRenewalBinding | null = null,
  /** The page a failed start returns to when the stored path would keep no device continuation. */
  failureReturnTo: string | null = null
): Promise<Response> {
  const redirectUri = `${methods.config.endpoints.issuer}${UTS_SSO_CALLBACK_PATH}`;
  return await beginFlow(
    request,
    methods,
    'workos',
    {
      // The binding lives only in the flow row, so no browser cookie can drop it.
      returnTo: deviceRenewal === null ? returnTo : deviceRenewalReturnTo(returnTo, deviceRenewal),
      intent: form.get('intent'),
      gatePass: form.get('gate_pass'),
      ssoDomain: email.split('@')[1],
      answer: 'page',
      deviceRecoveryApprovalSession,
      clearDeviceCode: deviceRenewal !== null,
      failureReturnTo,
    },
    (flow, connection) =>
      connection === null
        ? null
        : workosAuthorizationUrl(sso, redirectUri, flow, connection, {
            loginHint: email,
            reauthenticate: requiresReauthentication(returnTo),
          })
  );
}

/**
 * The approval binding an SSO start posted, when it matches the request's live session: only the
 * device approval page posts it here, and only for the session it was rendered for.
 */
async function deviceApprovalOf(request: Request, approval: string | null): Promise<string | null> {
  const cookie = sessionCookieValue(request);
  if (cookie === null || approval === null) return null;
  return approval === (await approvalSession(cookie)) ? approval : null;
}

/**
 * `POST /signin/sso/start`: the address's domain SSO, answered with a page that goes on to WorkOS.
 * A start posted from the device approval's SSO form also carries that page's approval binding, so
 * every answer can offer the session-bound sign-in.
 */
async function ssoStart(
  request: Request,
  methods: SignInMethods,
  sso: Exclude<SsoConfig, { status: 'off' }>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (!isSameOriginPost(request)) return jsonResponse({ error: 'forbidden_origin' }, 403);
  const form = await readForm(request);
  const returnTo = returnPathOf(form?.get('return_to') ?? null);
  // The device approval's SSO form carries its approval binding: a refused or failed start then
  // offers the session-bound sign-in instead of leaving the stale cookie on the device page.
  const deviceRecovery =
    returnTo === UTS_DEVICE_VERIFICATION_PATH && form !== null
      ? await deviceApprovalOf(request, form.get('approval_session'))
      : null;
  if (sso.status === 'unavailable')
    return unavailablePage(true, deviceRecovery === null ? returnTo : null, deviceRecovery);
  if (sso.status === 'misconfigured') {
    logMisconfigured('workos', sso.missing);
    return messagePage(
      'Sign in to Kilo',
      'Single sign-on is not available.',
      500,
      deviceRecovery === null ? appSignInHref(methods.config.environment) : null,
      deviceRecovery
    );
  }
  const email = form === null ? null : mailAddress(form.get('email'));
  if (form === null || email === null) {
    return messagePage(
      'Sign in to Kilo',
      'Enter your work email address.',
      400,
      returnTo,
      deviceRecovery
    );
  }
  return await startSso(request, methods, sso, form, email, returnTo, deviceRecovery);
}

/**
 * WorkOS SSO (design 5.1, 5.2, 5.8).
 *
 * * `POST /signin/sso/start` takes the user's address from the sign-in page's SSO form (the page
 *   without the email sign-in; with it, the email start dispatches here, src/signin/email/routes.ts).
 *   Its domain must be a verified domain of an org with exactly one active connection; the flow
 *   records that connection, and the user goes to WorkOS with `connection` set, so WorkOS signs in
 *   through the org's identity provider only.
 * * `GET /signin/sso/callback` buys the profile with the code and the API key; the identity store
 *   accepts it only when the profile names the flow's connection and its address lies in a domain
 *   that connection's org verified. SSO never links to an existing account by email.
 *
 * With the WorkOS client id set and no usable STS bundle, both routes answer 503 with `Retry-After`.
 */
export async function handleSsoRequest(
  request: Request,
  pathname: string,
  methods: SignInMethods
): Promise<Response | null> {
  if (pathname !== UTS_SSO_START_PATH && pathname !== UTS_SSO_CALLBACK_PATH) return null;
  const sso = methods.settings.sso;
  if (sso.status === 'off') {
    // A device approval rendered while SSO was on keeps its session-bound sign-in if SSO was
    // turned off since; every other request still answers as an unhandled route.
    if (pathname !== UTS_SSO_START_PATH || request.method !== 'POST') return null;
    if (!isSameOriginPost(request)) return null;
    const form = await readForm(request);
    const approval =
      returnPathOf(form?.get('return_to') ?? null) === UTS_DEVICE_VERIFICATION_PATH
        ? await deviceApprovalOf(request, form?.get('approval_session') ?? null)
        : null;
    if (approval === null) return null;
    return messagePage(
      'Sign in to Kilo',
      'Single sign-on is not available.',
      404,
      UTS_DEVICE_VERIFICATION_PATH,
      approval
    );
  }
  if (pathname === UTS_SSO_START_PATH) return await ssoStart(request, methods, sso);
  if (request.method !== 'GET') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
  }
  if (sso.status === 'unavailable') {
    // A transient settings outage leaves the provider code unspent, so this same GET callback
    // can retry; a fresh sign-in remains the escape if the retry fails permanently.
    const callback = new URL(request.url);
    return unavailablePage(
      true,
      `${UTS_SSO_CALLBACK_PATH}${callback.search}`,
      null,
      appSignInHref(methods.config.environment)
    );
  }
  if (sso.status === 'misconfigured') {
    logMisconfigured('workos', sso.missing);
    return messagePage(
      'Sign in to Kilo',
      'Single sign-on is not available.',
      500,
      appSignInHref(methods.config.environment)
    );
  }
  const params = new URL(request.url).searchParams;
  const code = params.get('code');
  if (params.get('error') === 'access_denied') {
    return finishFlow(request, methods, 'workos', params.get('state'), null);
  }
  if (params.get('error') !== null || code === null) {
    const recovery = await deviceRecoveryOfRequest(request, methods, params.get('state'));
    return await cancelledFlowPage(
      params.get('state'),
      'The single sign-on was not completed.',
      recovery === null ? appSignInHref(methods.config.environment) : null,
      recovery
    );
  }
  return await finishFlow(request, methods, 'workos', params.get('state'), ({ verifier }) =>
    workosIdentity(sso.endpoints.token, sso.clientId, sso.apiKey, code, verifier)
  );
}
