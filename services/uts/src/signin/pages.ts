import { KILO_BRAND, escapeHtml } from '@kilocode/app-shared/auth';
import {
  AUTO_ROUTING_UTS_SCOPES,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_AUTO_ROUTING_WRITE_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
  ADMIN_SECRETS_PRODUCTION_PATH,
  PRODUCTION_SECRETS_REAUTH_PATH,
  UTS_APPS_PAGE_PATH,
  UTS_DEVICE_SIGN_OUT_PATH,
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_EMAIL_START_PATH,
  UTS_ENDPOINTS,
  UTS_OAUTH_PROVIDER_DISPLAY_NAMES,
  UTS_SIGNUP_PATH,
  UTS_SSO_START_PATH,
  UTS_SWITCH_ACCOUNT_PATH,
  isDynamicThirdPartyClientId,
  isPreregisteredThirdPartyClientId,
  resourceOriginOf,
  type UtsOAuthProvider,
  utsProviderStartPath,
} from '@kilocode/uts-contracts';
import {
  TURNSTILE_ACTION,
  TURNSTILE_CREATE_ACTION,
  TURNSTILE_RESPONSE_FIELD,
} from './email/turnstile';
import { RETRY_AFTER_SECONDS } from '../oauth/errors';
import { maskedAddress } from './email/address';
import { CHEVRON_MARK, EMAIL_MARK, PASSKEY_MARK, PROVIDER_MARKS, SSO_MARK } from './icons';
import type { LastMethod } from './last-method';
import { STAFF_STEP_UP_PURPOSE_METADATA, type StaffStepUpPurpose } from './passkey/step-up-purpose';
import { PERSONAL_ORG_VALUE, SERVICE_ACCOUNT_CREATE_VALUE } from './consent-form';
import { SIGNIN_SCRIPT_URL } from './script';
import { USER_CODE_GROUP_SIZE, USER_CODE_LENGTH } from './device/user-code';
import type { PasskeySignal, PendingDevice, UserCodeSource } from './store';
import { SIGNIN_NOSCRIPT_STYLE_URL, SIGNIN_STYLE_URL } from './style';

export { escapeHtml };

/**
 * The sign-in pages on the issuer origin (design 5.14). They are plain HTML with one same-origin
 * script (src/signin/script.ts) and stylesheet. There is no inline script or style, or framing
 * of the pages. The one third-party resource is Cloudflare Turnstile's widget on a sign-in page
 * that offers the email sign-in through Mailgun (design 5.3).
 * Every value a page shows is escaped.
 */

/** Shared Web admin secrets destination and re-auth fallback path. */
export const PRODUCTION_SECRETS_PATH = ADMIN_SECRETS_PRODUCTION_PATH;
export { PRODUCTION_SECRETS_REAUTH_PATH };

/** Turnstile's script; Cloudflare requires this exact URL, never a proxied or cached copy. */
const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';
// Explicit rendering: the page's script renders the widgets, so it can follow the card's width
// (src/signin/script.ts). `onload` names the global it defines, called once the API is ready.
const TURNSTILE_SCRIPT = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit&onload=utsTurnstileReady`;

/**
 * `form-action` also governs where a form submission redirects, so a page whose form ends in an
 * app's redirect names that URI's scheme beside `'self'`. A sign-in page whose form returns to an
 * authorization request that ends on a client's registered callback names only that callback's
 * origin (`clientReturnOrigin`, src/signin/form-action.ts); without one it names `'self'` alone.
 *
 * A page that runs a passkey ceremony also names `https://<rpId>/.well-known/webauthn` in
 * `connect-src`. In production the relying-party id is the app host, not the page's host, so the
 * browser fetches that URL itself to check that the page's origin is a related origin (WebAuthn
 * Level 3, section 5.11.1). The specification does not say whether the page's policy governs that
 * fetch (w3c/webauthn issue 2408). Chromium checks the URL and every redirect against the page's
 * enforced `connect-src` (components/webauthn/core/browser/remote_validation.cc) and today only
 * counts a refusal; a page that names the URL keeps working when a browser enforces the check. In
 * development the relying-party id is the page's own host, the browser fetches
 * nothing, and the entry is inert.
 *
 * A page with the Turnstile widget adds `https://challenges.cloudflare.com` to `script-src` and
 * `frame-src`, the two directives Cloudflare documents for the widget's script and frame.
 *
 * No `Permissions-Policy` is needed: the default allowlist of `publickey-credentials-get` and
 * `publickey-credentials-create` is `'self'`, which allows a top-level page. The allowlist names
 * the origins of frames, not relying parties, and the pages refuse every frame.
 */
function contentSecurityPolicy(formAction: string, rpId: string | null, turnstile = false): string {
  const connect = rpId === null ? "'self'" : `'self' https://${rpId}/.well-known/webauthn`;
  const script = turnstile ? `'self' ${TURNSTILE_ORIGIN}` : "'self'";
  const frame = turnstile ? ` frame-src ${TURNSTILE_ORIGIN};` : '';
  return `default-src 'none'; script-src ${script};${frame} connect-src ${connect}; img-src 'self'; style-src 'self'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`;
}

function securityHeaders(rpId: string | null, turnstile: boolean, clientOrigin: string | null) {
  const formAction = clientOrigin === null ? "'self'" : `'self' ${clientOrigin}`;
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': contentSecurityPolicy(formAction, rpId, turnstile),
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    // No referrer leaves for another origin. `no-referrer` would also make a browser send
    // `Origin: null` with the pages' own form posts, which `isSameOriginPost` then refuses.
    'Referrer-Policy': 'same-origin',
    // A page of another origin that opened this one keeps no handle to it, and this page none to
    // its opener: no client opens the issuer in a popup, so nothing relies on `window.opener`.
    'Cross-Origin-Opener-Policy': 'same-origin',
  };
}

/** The app (Web) origin of an environment, or null where the table names none. */
export function appOriginOf(environment: Parameters<typeof resourceOriginOf>[0]): string | null {
  return resourceOriginOf(environment, 'kilo-api');
}

/** The Web sign-in URL of an environment: the next step every dead-end page must offer. */
export function appSignInHref(environment: Parameters<typeof resourceOriginOf>[0]): string {
  const origin = appOriginOf(environment);
  return origin === null ? '/users/sign_in' : `${origin}/users/sign_in`;
}

/** The account-settings URL of an environment, or null where the table names no app origin. */
export function appProfileHref(environment: Parameters<typeof resourceOriginOf>[0]): string | null {
  const origin = appOriginOf(environment);
  return origin === null ? null : `${origin}/profile`;
}

/** Who asked for the grant the per-account cap refused: a Kilo app, or a third-party app. */
export type GrantLimitClient = 'first_party' | 'third_party';

/**
 * Where the user frees a slot of the per-account grant cap: the Web devices page for a Kilo app,
 * or this issuer's apps page for a third-party app. Null when the Web has no origin.
 */
export function grantLimitManageHref(
  environment: Parameters<typeof resourceOriginOf>[0],
  client: GrantLimitClient
): string | null {
  if (client === 'third_party') {
    return `${UTS_ENDPOINTS[environment].issuer}${UTS_APPS_PAGE_PATH}`;
  }
  const origin = appOriginOf(environment);
  return origin === null ? null : `${origin}/account/sessions`;
}

/**
 * The OAuth `error_description` of the per-account grant cap. A removed grant keeps its slot for
 * 20 minutes (`grantIssuanceAllowed`), so the copy names that wait instead of an immediate retry.
 */
export function grantLimitDescription(
  environment: Parameters<typeof resourceOriginOf>[0],
  client: GrantLimitClient
): string {
  const href = grantLimitManageHref(environment, client);
  const where = href === null ? 'in your Kilo account settings' : `at ${href}`;
  return client === 'third_party'
    ? `too many active app grants; disconnect an app ${where} and try again in about 20 minutes`
    : `too many active sign-ins; sign out of a device ${where} and try again in about 20 minutes`;
}

/**
 * What a page that runs a passkey ceremony adds: the relying-party id, for its `connect-src` and
 * for the script, and the notice the script shows in place of every `data-passkey` element when
 * the browser cannot use the relying party's passkeys on this origin (design 5.14).
 */
type PasskeyUse = { rpId: string; unavailable: string };

function render(
  title: string,
  pageName: string,
  body: string,
  status: number,
  passkey: PasskeyUse | null,
  turnstile = false,
  /** The client origin of `clientReturnOrigin`, which `form-action` names beside `'self'`. */
  clientOrigin: string | null = null,
  /** What needs JavaScript on this page, for a browser without it; null when nothing does. */
  noscript: string | null = null,
  /** Include the same-origin `<noscript>` fallback stylesheet for browsers without `@media (scripting: none)`. */
  noscriptStyle = false
): Response {
  const rpId = passkey === null ? '' : ` data-rp-id="${escapeHtml(passkey.rpId)}"`;
  const notice =
    passkey === null
      ? ''
      : `<p id="passkey-unavailable" class="notice notice-warning" role="alert" hidden>${escapeHtml(passkey.unavailable)}</p>\n`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="stylesheet" href="${SIGNIN_STYLE_URL}">
${noscriptStyle ? `<noscript><link rel="stylesheet" href="${escapeHtml(SIGNIN_NOSCRIPT_STYLE_URL)}"></noscript>\n` : ''}<script src="${SIGNIN_SCRIPT_URL}" defer></script>
${turnstile ? `<script src="${TURNSTILE_SCRIPT}" defer></script>\n` : ''}</head>
<body data-page="${escapeHtml(pageName)}"${rpId}>
<main class="auth-shell">
${KILO_BRAND}
<section class="card" aria-labelledby="page-title">
<h1 id="page-title">${escapeHtml(title)}</h1>
${notice}${body}
<p id="status" role="status" aria-live="polite"></p>
${noscript === null ? '' : `<noscript><p class="notice">${escapeHtml(noscript)}</p></noscript>\n`}</section>
</main>
</body>
</html>
`;
  return new Response(html, {
    status,
    headers: securityHeaders(passkey?.rpId ?? null, turnstile, clientOrigin),
  });
}

/**
 * One page: `page` names what the script wires up (`data-page`). A page whose form returns to an
 * authorization request passes the request's `clientReturnOrigin` (src/signin/form-action.ts).
 */
export function page(
  title: string,
  pageName: string,
  body: string,
  status = 200,
  clientOrigin: string | null = null
): Response {
  return render(title, pageName, body, status, null, false, clientOrigin);
}

/**
 * The secret-CRUD approval confirmation page: it runs a passkey ceremony, so it renders
 * with the relying-party id — `https://<rpId>/.well-known/webauthn` in `connect-src`,
 * `data-rp-id` on the body, and the passkey-unavailable notice — exactly as the other
 * ceremony pages do. On the UTS origin in production the rpId is the app host
 * (related-origin WebAuthn), so omitting it breaks the ceremony there.
 */
export function secretCrudConfirmPage(body: string, rpId: string): Response {
  return render(
    'Confirm secret change',
    'secret-crud-confirm',
    body,
    200,
    {
      rpId,
      unavailable:
        'This browser cannot use a Kilo passkey on this page. Update the browser or use another one to confirm this change.',
    },
    false,
    null,
    'Confirming with a passkey needs JavaScript.'
  );
}

/**
 * The passkey step-up page: a handle-backed session proves a fresh passkey so a
 * step-up-gated mint (a staff token) succeeds. It runs the same ceremony as the other
 * passkey pages, so it renders with the relying-party id and the unavailable notice.
 * `returnTo` is already validated and absolute on the Web app origin; `recoveryHref` is
 * the Web re-auth page the notice offers when the session behind the cookie lost its
 * handle or was replaced during the ceremony. `sessionId` is the issuer session the page
 * and its verification are bound to.
 */
export function passkeyStepUpPage(
  returnTo: string,
  rpId: string,
  recoveryHref: string,
  sessionId: string,
  stepUpPurpose: StaffStepUpPurpose | null = null
): Response {
  const prompt =
    stepUpPurpose === null
      ? 'Confirm with your passkey to continue to the admin page.'
      : STAFF_STEP_UP_PURPOSE_METADATA[stepUpPurpose].prompt;
  const purposeAttribute =
    stepUpPurpose === null ? '' : ` data-step-up-purpose="${escapeHtml(stepUpPurpose)}"`;
  return render(
    'Verify your identity',
    'passkey-step-up',
    `<p>${prompt}</p>
<div id="passkey-step-up" data-return-to="${escapeHtml(returnTo)}" data-session-id="${escapeHtml(sessionId)}"${purposeAttribute} hidden></div>
<p id="passkey-step-up-failed" class="notice notice-error" role="alert" hidden>This sign-in cannot complete the passkey step-up. <a href="${escapeHtml(recoveryHref)}">Sign in again through Kilo</a>.</p>
<button type="button" id="passkey-step-up-button" data-passkey>${marked(PASSKEY_MARK, 'Verify with your passkey')}</button>`,
    200,
    {
      rpId,
      unavailable:
        'This browser cannot use a Kilo passkey on this page. Update the browser or use another one to continue.',
    },
    false,
    null,
    'Verifying with a passkey needs JavaScript.'
  );
}

/** One provider tile of the sign-in page. */
export type ProviderTile = { provider: UtsOAuthProvider; name: string };

/**
 * Each provider's tile name and its place on the sign-in page: the first `MAIN_TILES` places sit
 * on the page in this order, the rest under "Other sign-in options". A record, so a new provider
 * cannot be left without a place.
 */
export const PROVIDER_TILES: Readonly<Record<UtsOAuthProvider, { name: string; place: number }>> = {
  anaconda: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.anaconda, place: 0 },
  google: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.google, place: 1 },
  github: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.github, place: 2 },
  openai: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.openai, place: 3 },
  anthropic: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.anthropic, place: 4 },
  apple: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.apple, place: 5 },
  gitlab: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.gitlab, place: 6 },
  discord: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.discord, place: 7 },
  linkedin: { name: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.linkedin, place: 8 },
};

/** A provider's display name, as its tile and the create card show it. */
export function providerDisplayName(provider: UtsOAuthProvider): string {
  return PROVIDER_TILES[provider].name;
}

/** The sign-in methods the page offers besides the passkey (`signInChoices`, src/signin/flows.ts). */
export type SignInChoices = {
  /** The path the sign-in returns to: the authorization URL that showed the page, or another. */
  returnTo: string;
  /**
   * The registered client origin the authorization request in `returnTo` redirects to, which the
   * page's `form-action` names beside `'self'` (`clientReturnOrigin`), or null.
   */
  clientOrigin: string | null;
  /** The relying-party id of the passkey sign-in (`WEBAUTHN_RP_ID`). */
  rpId: string;
  /** The tiles on the page, in page order. */
  providers: readonly ProviderTile[];
  /** The tiles under "Other sign-in options", in page order; no switcher without both lists. */
  otherProviders: readonly ProviderTile[];
  /**
   * The email sign-in, or null when it is not offered. `turnstileSiteKey` puts Cloudflare's
   * Turnstile widget in the form; it is null only for the development entry's recording port.
   */
  email: { turnstileSiteKey: string | null } | null;
  /**
   * Whether the environment offers SSO. With the email sign-in, its one address field starts SSO
   * for an address of an SSO domain (and offers the choice where the org's SSO is optional,
   * src/signin/email/routes.ts); without it, the page has the SSO form alone.
   */
  sso: boolean;
  /** The Web sign-in's validated routing hint: show the address form first. */
  ssoHint?: { domain: string | null };
  /**
   * Where the address form returns when the hinted SSO start fails or the person goes back: the
   * hinted request itself, so the form (not the old browser session's confirmation) shows again.
   */
  ssoHintReturnTo?: string;
  /** The request's validated `login_hint` address, which the address fields start with. */
  loginHint?: string;
  /**
   * The device page's sign-in, or null for any other. Its email form posts the tab's code from a
   * link (`device_code`), and `handoff` gives a continuation's code to the tab
   * (src/signin/device/continuation.ts).
   */
  device: { handoff: string | null } | null;
  /** The method the browser last signed in with (src/signin/last-method.ts): its "Last used" badge. */
  lastUsed: LastMethod | null;
  /**
   * `signup` asks for the create wording ("Create your Kilo account"); absent is the ordinary
   * sign-in. Display context only, validated from the request's one `mode` value.
   */
  mode?: 'signup';
  /** A warning shown above the sign-in methods, such as a different account already signed in. */
  notice?: string;
};

/** The terms line under the sign-in methods, in the wording and with the links of Web's sign-in. */
const LEGAL_LINE = `<p class="legal">By continuing, you are agreeing to the <a href="https://kilo.ai/terms" target="_blank" rel="noopener noreferrer">Terms &amp; Conditions</a> and the <a href="https://kilo.ai/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</p>`;

/**
 * The element that gives a continuation's code to the page script, which keeps it in the tab's
 * `sessionStorage` (src/signin/device/continuation.ts); nothing without one.
 */
function deviceCodeHandoff(code: string | null): string {
  return code === null
    ? ''
    : `\n<div id="device-code-handoff" data-code="${escapeHtml(code)}" hidden></div>`;
}

/**
 * A tile's label beside its mark; the mark is hidden from screen readers. The "Last used" badge
 * follows a space, so a screen reader reads it as its own words.
 */
function marked(mark: string, label: string, lastUsed = false): string {
  const badge = lastUsed ? ' <span class="badge">Last used</span>' : '';
  return `${mark}<span>${escapeHtml(label)}</span>${badge}`;
}

function providerTiles(
  tiles: readonly ProviderTile[],
  returnQuery: string,
  lastUsed: LastMethod | null
): string {
  return tiles
    .map(
      ({ provider, name }) =>
        `<li><a class="button button-outline" href="${escapeHtml(utsProviderStartPath(provider))}?${returnQuery}">${marked(PROVIDER_MARKS[provider], `Continue with ${name}`, provider === lastUsed)}</a></li>`
    )
    .join('');
}

/**
 * The page's one address form. With the email sign-in it posts to the email start, which starts
 * SSO for an address whose domain has an SSO connection and offers the choice for one whose org
 * enforces SSO only optionally (src/signin/email/routes.ts); without it, the form is the SSO
 * start's. A validated Web SSO hint names the domain above the field and in its placeholder. The
 * field's `webauthn` autocomplete token lets the browser offer the account's passkeys in its
 * autofill (src/signin/script.ts), and its button carries the "Last used" badge of an email or SSO
 * sign-in.
 */
function addressForm(choices: SignInChoices, returnTo: string): string {
  const domain = choices.ssoHint?.domain ?? null;
  const formReturnTo =
    choices.ssoHintReturnTo === undefined ? returnTo : escapeHtml(choices.ssoHintReturnTo);
  const intro =
    domain === null
      ? ''
      : `<p class="hint">Continue with your company account at ${escapeHtml(domain)}.</p>\n`;
  const placeholder = domain === null ? '' : ` placeholder="you@${escapeHtml(domain)}"`;
  const value = choices.loginHint === undefined ? '' : ` value="${escapeHtml(choices.loginHint)}"`;
  if (choices.email === null) {
    return `${intro}<form method="post" action="${UTS_SSO_START_PATH}" id="sso-form">
<input type="hidden" name="return_to" value="${formReturnTo}">
<div class="field">
<label for="sso-email">Work email address</label>
<input id="sso-email" name="email" type="email" autocomplete="email webauthn" maxlength="320"${placeholder}${value} required>
</div>
<button type="submit">${marked(SSO_MARK, 'Continue with SSO', choices.lastUsed === 'workos')}</button>
</form>`;
  }
  const siteKey = choices.email.turnstileSiteKey;
  // Shown only when Cloudflare needs the visitor to interact.
  const widget = siteKey === null ? '' : turnstileWidget(siteKey, 'interaction-only');
  const deviceCode =
    choices.device === null
      ? ''
      : '<input type="hidden" id="email-device-code" name="device_code" value="">\n';
  const ssoNote = choices.sso
    ? `\n<p class="hint" id="email-sso-note">${marked(SSO_MARK, 'A work address with single sign-on continues at your organization.')}</p>`
    : '';
  const describedBy = choices.sso ? ' aria-describedby="email-sso-note"' : '';
  return `${intro}<form method="post" action="${UTS_EMAIL_START_PATH}" id="email-form">
<input type="hidden" name="return_to" value="${formReturnTo}">
${deviceCode}<div class="field">
<label for="email-address">Email address</label>
<input id="email-address" name="email" type="email" autocomplete="email webauthn" maxlength="320"${placeholder}${value}${describedBy} required>${ssoNote}
<p id="email-length-note" role="status" hidden>This address is too long for a new account. If you already use it with Kilo, you can still try to sign in.</p>
</div>
${widget}<button type="submit">${marked(EMAIL_MARK, 'Continue with email', choices.lastUsed === 'email' || (choices.lastUsed === 'workos' && choices.sso))}</button>
</form>`;
}

/**
 * Cloudflare Turnstile's widget, dark and as wide as its form. `flexible` needs 300px; the page
 * script switches a narrower form's widget to `compact` before Cloudflare's script, which the page
 * loads after it, renders it (src/signin/script.ts).
 */
function turnstileWidget(
  siteKey: string,
  appearance: 'interaction-only' | 'always',
  action = TURNSTILE_ACTION
): string {
  const shown = appearance === 'always' ? '' : ` data-appearance="${appearance}"`;
  return `<div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey)}" data-action="${escapeHtml(action)}" data-response-field-name="${TURNSTILE_RESPONSE_FIELD}" data-theme="dark" data-size="flexible"${shown}></div>\n`;
}

/**
 * The one-click create card a new account sees after its sign-in proved an identity the identity
 * store does not have (src/signin/signup/routes.ts). It names the provider and the masked address
 * the card will create the account for, and it posts one same-origin form; an OAuth card also
 * carries the quiet Turnstile widget (`create-account`), and an email card carries none, because
 * the email start already passed Turnstile. The alternative link returns to the request that
 * started the sign-in, so the user can pick another method.
 */
export function signUpCardPage(view: {
  id: string;
  provider: UtsOAuthProvider | 'email';
  email: string;
  returnTo: string;
  siteKey: string | null;
  clientOrigin: string | null;
  notice: string | null;
  status?: number;
}): Response {
  const provider = view.provider === 'email' ? 'email' : providerDisplayName(view.provider);
  const notice =
    view.notice === null
      ? ''
      : `<p class="notice notice-error" role="alert">${escapeHtml(view.notice)}</p>\n`;
  const widget =
    view.siteKey === null
      ? ''
      : turnstileWidget(view.siteKey, 'interaction-only', TURNSTILE_CREATE_ACTION);
  const chatGptNote =
    view.provider === 'openai'
      ? `<p class="hint">You can't use this ChatGPT account with a different Kilo account later.</p>\n`
      : '';
  return render(
    'Create your Kilo account',
    'signup',
    `${notice}<p>Create your Kilo account with <strong>${escapeHtml(provider)}</strong> as ${escapeHtml(maskedAddress(view.email))}.</p>
${chatGptNote}<form method="post" action="${UTS_SIGNUP_PATH}" id="signup-form" data-turnstile="required">
<input type="hidden" name="id" value="${escapeHtml(view.id)}">
${widget}<button type="submit">Create account and continue</button>
</form>
<p><a href="${escapeHtml(view.returnTo)}" class="back-link">Use another sign-in method</a></p>`,
    view.status ?? 200,
    null,
    view.siteKey !== null,
    view.clientOrigin
  );
}

/**
 * The create card's `step_up` answer: the account's existing sign-in methods are providers the
 * Web create will only link after the visitor has authenticated with one. Each tile starts that
 * provider's ordinary sign-in, returning to the same authorization request the card came from.
 */
export function signUpStepUpPage(view: {
  providers: readonly UtsOAuthProvider[];
  returnTo: string;
}): Response {
  return page(
    'Sign in to Kilo',
    'signup-step-up',
    `<p class="notice notice-error" role="alert">Creating your account requires verifying this email with one of the sign-in methods below.</p>
${stepUpTiles(view.providers, view.returnTo)}
<p><a href="${escapeHtml(view.returnTo)}" class="back-link">Back</a></p>`
  );
}

function stepUpTiles(providers: readonly UtsOAuthProvider[], returnTo: string): string {
  const query = escapeHtml(new URLSearchParams({ return_to: returnTo }).toString());
  const tiles = providers
    .map(
      provider =>
        `<li><a class="button button-outline" href="${escapeHtml(utsProviderStartPath(provider))}?${query}">${marked(PROVIDER_MARKS[provider], `Continue with ${providerDisplayName(provider)}`)}</a></li>`
    )
    .join('');
  return `<ul class="providers" role="list">${tiles}</ul>`;
}

/**
 * The account's own sign-in providers as the next step of a sign-in that cannot finish with the
 * method used. Every tile is shown directly and only links, so the page posts no form.
 */
export function existingMethodsPage(view: {
  tone: 'status' | 'alert';
  status: 200 | 409;
  notice: string;
  providers: readonly UtsOAuthProvider[];
  returnTo: string;
  back: string;
}): Response {
  const notice =
    view.tone === 'alert'
      ? `<p class="notice notice-error" role="alert">${escapeHtml(view.notice)}</p>`
      : `<p class="notice" role="status">${escapeHtml(view.notice)}</p>`;
  return page(
    'Sign in to Kilo',
    'oauth-step-up',
    `${notice}
${stepUpTiles(view.providers, view.returnTo)}
<p><a href="${escapeHtml(view.back)}" class="back-link">Back</a></p>`,
    view.status
  );
}

/**
 * The step-up answer when none of the account's sign-in methods can be used here: creating the
 * account cannot continue. It never presumes an existing account, only the verification this
 * sign-up needs.
 */
export function signUpStepUpUnavailablePage(nextHref: string | null = null): Response {
  return messagePage(
    'Create your Kilo account',
    'Creating your account requires additional verification that is not available here. This sign-up cannot continue. Start again from the app.',
    409,
    nextHref
  );
}

/**
 * The sign-in page an interaction shows: the provider tiles (Anaconda, Google, GitHub, ChatGPT,
 * Claude, and an in-place "Other sign-in options" switcher that stacks primary and secondary
 * providers in one grid cell so switching causes zero layout shift, toggled by a native checkbox
 * control so pointer and keyboard activation switch views even if the page script fails to load,
 * starting on the secondary view when the browser's last method sits in it, and showing both lists
 * when scripting is disabled), the one address form, the passkey, and the terms line. After a
 * passkey sign-in the script navigates to `returnTo` (the page's selector-free request); a
 * provider, SSO or email sign-in returns there too. A browser that cannot use the relying party's
 * passkeys here sees the other methods only (design 5.14). A validated Web SSO hint puts the
 * address form first.
 */
export function signInPage(choices: SignInChoices): Response {
  const returnTo = escapeHtml(choices.returnTo);
  const returnQuery = escapeHtml(new URLSearchParams({ return_to: choices.returnTo }).toString());
  const { lastUsed } = choices;
  const form = choices.email !== null || choices.sso ? addressForm(choices, returnTo) : null;
  const parts: string[] = [];
  if (form !== null && choices.ssoHint !== undefined) parts.push(form);
  const showOther = choices.otherProviders.some(({ provider }) => provider === lastUsed);
  const hasSwitcher = choices.providers.length > 0 && choices.otherProviders.length > 0;
  if (hasSwitcher) {
    const view = showOther ? 'other' : 'main';
    const checked = showOther ? ' checked' : '';
    parts.push(`<div class="provider-views" id="provider-views" data-view="${view}">
<div class="provider-views-panels">
<div class="provider-view provider-view-main" id="provider-view-main">
<ul class="providers" role="list">${providerTiles(choices.providers, returnQuery, lastUsed)}</ul>
</div>
<div class="provider-view provider-view-other" id="provider-view-other">
<ul class="providers" role="list">${providerTiles(choices.otherProviders, returnQuery, lastUsed)}</ul>
</div>
</div>
<div class="provider-views-control">
<input type="checkbox" id="other-providers-state" class="provider-views-state" aria-controls="provider-view-other"${checked}>
<label for="other-providers-state" class="button button-ghost provider-views-toggle" id="other-providers-toggle">
<span class="provider-views-open-label"><span>Other sign-in options</span>${CHEVRON_MARK}</span>
<span class="provider-views-close-label">${CHEVRON_MARK}<span>Back to main options</span></span>
</label>
</div>
</div>`);
  } else if (choices.providers.length > 0 || choices.otherProviders.length > 0) {
    const only = choices.providers.length > 0 ? choices.providers : choices.otherProviders;
    parts.push(
      `<ul class="providers" role="list">${providerTiles(only, returnQuery, lastUsed)}</ul>`
    );
  }
  if (form !== null && choices.ssoHint === undefined) {
    if (parts.length > 0) parts.push('<div class="divider"><span>or</span></div>');
    parts.push(form);
  }
  // After a passkey sign-in the script navigates to this page's return path, not the page itself:
  // a picker shown on the way to an unusable connection, or from "Use another sign-in method",
  // must not come back after the sign-in completes. `returnTo` is already the request without
  // those hints; the script accepts only a same-origin relative path.
  const passkeyDivider = parts.length > 0 ? '<div class="divider"><span>or</span></div>\n' : '';
  parts.push(`<div class="stack" data-passkey>
${passkeyDivider}<button type="button" id="passkey-sign-in" data-return-to="${returnTo}"${form === null ? '' : ' class="button-outline"'}>${marked(PASSKEY_MARK, 'Sign in with a passkey', lastUsed === 'passkey')}</button>
</div>`);
  const otherMethods = parts.length > 1;
  const turnstile = choices.email !== null && choices.email.turnstileSiteKey !== null;
  // Without JavaScript the provider tiles, an SSO address and an email sign-in that Turnstile does
  // not guard still work; the passkey never does, nor does the email code where Turnstile guards it.
  const scriptFree =
    choices.providers.length > 0 ||
    choices.otherProviders.length > 0 ||
    choices.sso ||
    (choices.email !== null && !turnstile);
  const needs = turnstile
    ? 'The passkey and the email code need JavaScript.'
    : 'The passkey sign-in needs JavaScript.';
  const noscript = scriptFree ? `${needs} The other sign-in methods work without it.` : needs;
  const title =
    choices.mode === 'signup' ? 'Create your Kilo account' : 'Sign in or create an account';
  const lead =
    choices.mode === 'signup' ? '<p>Choose a method to create your Kilo account.</p>\n' : '';
  const notice =
    choices.notice === undefined
      ? ''
      : `<p class="notice notice-warning" role="status">${escapeHtml(choices.notice)}</p>\n`;
  // The passkey refusal of an address whose organization requires SSO. The script fills the
  // notice with the verified address the server answered and, where the page has an address form
  // and offers SSO, offers that form's own submit; otherwise it shows the message alone. Hidden
  // until the refusal, so it adds nothing to the card an ordinary sign-in shows.
  const ssoNotice = `<div class="notice notice-error stack" id="passkey-sso-notice" role="alert" hidden>
<p><strong>Your organization requires single sign-on.</strong></p>
<p id="passkey-sso-body">Passkeys cannot sign in to this account. Continue through your organization instead.</p>
${form === null || !choices.sso ? '' : '<button type="button" id="passkey-sso-continue">Continue with SSO</button>\n'}</div>
`;
  return render(
    title,
    'sign-in',
    lead +
      ssoNotice +
      notice +
      [...parts, LEGAL_LINE].join('\n') +
      deviceCodeHandoff(choices.device?.handoff ?? null),
    200,
    {
      rpId: choices.rpId,
      unavailable: otherMethods
        ? 'This browser cannot use a Kilo passkey on this page. Sign in another way below.'
        : 'This browser cannot use a Kilo passkey on this page. Update the browser or use another one.',
    },
    turnstile,
    choices.clientOrigin,
    noscript,
    hasSwitcher
  );
}

/**
 * The answer to the SSO start form: a page that navigates on to the identity provider. A form
 * post that answered with a redirect would put the provider's own redirects (WorkOS to the org's
 * identity provider) under the sign-in page's `form-action`, which browsers enforce on every hop;
 * a navigation from this page is not a form submission, so no hop is blocked. `clearDeviceCode`
 * ends the tab's device code before the navigation, because the device page asks for it again
 * once the sign-in ends and must not replay the one already submitted.
 */
export function continuePage(message: string, url: string, clearDeviceCode = false): Response {
  const target = escapeHtml(url);
  return page(
    'Sign in to Kilo',
    'continue',
    `<meta http-equiv="refresh" content="0;url=${target}">
${clearDeviceCode ? '<div id="device-code-clear" hidden></div>\n' : ''}<p>${escapeHtml(message)}</p>
<a class="button" href="${target}" id="continue">Continue</a>`
  );
}

/**
 * The device approval's session-bound "Sign in again", for an answer to the approval page's SSO
 * start: it ends the session the stale approval was made in (the same sign-out the approval page
 * posts), so the user reaches a fresh sign-in instead of `/device` with the old cookie. Rendered
 * only for an approval binding that matches the request's live session.
 */
function deviceSignInAgainForm(approvalSession: string | null): string {
  if (approvalSession === null) return '';
  return `\n<form method="post" action="${UTS_DEVICE_SIGN_OUT_PATH}" id="device-sign-in-again-form">
<input type="hidden" name="approval_session" value="${escapeHtml(approvalSession)}">
<button type="submit" id="device-sign-in-again">Sign in again</button>
</form>`;
}

/** A page that tells the user one thing, with a way back to `back` when there is one. */
export function messagePage(
  title: string,
  message: string,
  status: number,
  back: string | null,
  deviceRecoveryApprovalSession: string | null = null
): Response {
  const link =
    back === null ? '' : `\n<p><a href="${escapeHtml(back)}" class="back-link">Back</a></p>`;
  const notice = status >= 400 ? ' class="notice notice-error" role="alert"' : '';
  return page(
    title,
    'message',
    `<p${notice}>${escapeHtml(message)}</p>${deviceSignInAgainForm(deviceRecoveryApprovalSession)}${link}`,
    status
  );
}

/** The route field that sends an address to the email sign-in without the SSO-domain lookup. */
export const EMAIL_ROUTE_FIELD = 'route';
export const EMAIL_ROUTE = 'email';
export const EMAIL_RECOVERY_START_PATH = '/signin/email/recovery/start';
export const EMAIL_RECOVERY_CODE_PATH = '/signin/email/recovery/code';
export const EMAIL_RECOVERY_FIELD = 'mailbox_recovery';

/**
 * The email branch's check step (src/signin/email/routes.ts): the address form posted without a
 * Turnstile token (the widget had not finished, failed, or never loaded), or with one Cloudflare
 * refused. The page shows the widget and posts the same address, now straight to the email
 * sign-in, with the token. `data-turnstile="required"` tells the script this form waits for the
 * token and never posts without it.
 */
export function emailCheckPage(view: {
  email: string;
  returnTo: string;
  deviceCode: string | null;
  siteKey: string;
  refused: boolean;
  mailboxRecovery?: string;
}): Response {
  const notice = view.refused
    ? '<p class="notice notice-error" role="alert">The check that you are a person did not pass. Try again.</p>\n'
    : '';
  const deviceCode =
    view.deviceCode === null
      ? ''
      : `<input type="hidden" name="device_code" value="${escapeHtml(view.deviceCode)}">\n`;
  return render(
    'Sign in to Kilo',
    'email-check',
    `${notice}<p>Confirm that you are a person, and we send a sign-in email to <strong>${escapeHtml(view.email)}</strong>.</p>
<form method="post" action="${view.mailboxRecovery === undefined ? UTS_EMAIL_START_PATH : EMAIL_RECOVERY_START_PATH}" id="email-check-form" data-turnstile="required">
<input type="hidden" name="return_to" value="${escapeHtml(view.returnTo)}">
<input type="hidden" name="${EMAIL_ROUTE_FIELD}" value="${EMAIL_ROUTE}">
<input type="hidden" name="email" value="${escapeHtml(view.email)}">
${recoveryField(view.mailboxRecovery)}${deviceCode}${turnstileWidget(view.siteKey, 'always')}<button type="submit">${marked(EMAIL_MARK, 'Send the sign-in email')}</button>
</form>
<p><a href="${escapeHtml(view.returnTo)}" class="back-link">Back</a></p>`,
    view.refused ? 400 : 200,
    null,
    true,
    null,
    'The check needs JavaScript. Go back and sign in another way.'
  );
}

/**
 * The choice the address form shows for a domain whose org enforces SSO only optionally
 * (src/signin/email/routes.ts): the org's identity provider, or the email. A required org never
 * gets here, and would refuse the email with `sso_required` anyway. Both forms carry the address
 * and the return path, the email form the tab's device code too; the email route keeps every check
 * of the email branch (Turnstile, the recipient rule, a required org), because a choice is not an
 * override.
 */
export function ssoChoicePage(view: {
  email: string;
  returnTo: string;
  deviceCode: string | null;
}): Response {
  const back = escapeHtml(view.returnTo);
  const address = escapeHtml(view.email);
  const domain = escapeHtml(view.email.slice(view.email.lastIndexOf('@') + 1));
  const deviceCode =
    view.deviceCode === null
      ? ''
      : `<input type="hidden" name="device_code" value="${escapeHtml(view.deviceCode)}">\n`;
  return page(
    'Sign in to Kilo',
    'sso-choice',
    `<p>Your address is at <strong>${domain}</strong>, which signs in with single sign-on. Continue with your organization, or get a sign-in email instead.</p>
<form method="post" action="${UTS_SSO_START_PATH}" id="sso-choice-form">
<input type="hidden" name="return_to" value="${back}">
<input type="hidden" name="email" value="${address}">
<button type="submit">${marked(SSO_MARK, 'Continue with single sign-on')}</button>
</form>
<form method="post" action="${UTS_EMAIL_START_PATH}" id="email-choice-form">
<input type="hidden" name="return_to" value="${back}">
<input type="hidden" name="${EMAIL_ROUTE_FIELD}" value="${EMAIL_ROUTE}">
<input type="hidden" name="email" value="${address}">
${deviceCode}<button type="submit" class="button button-outline">${marked(EMAIL_MARK, 'Continue with email')}</button>
</form>
<p><a href="${back}" class="back-link">Back</a></p>`,
    200
  );
}

/**
 * The continuation of a sign-in that the account's organization requires SSO for, with the
 * address this sign-in proved already filled in: one click instead of a refusal whose form the
 * user types again. The address stays editable, because the organization's connection serves the
 * address's domain and the provider's address need not be it. The email sign-in is left out on
 * purpose: a required-SSO org refuses it.
 */
export function ssoContinuationPage(view: { email: string; returnTo: string }): Response {
  const back = escapeHtml(view.returnTo);
  return page(
    'Sign in to Kilo',
    'sso-continuation',
    `<p class="notice" role="status">Your account signs in with single sign-on. Continue with the work email address your organization signs you in with.</p>
<form method="post" action="${UTS_SSO_START_PATH}" id="sso-continuation-form">
<input type="hidden" name="return_to" value="${back}">
<div class="field">
<label for="sso-continuation-email">Work email address</label>
<input id="sso-continuation-email" name="email" type="email" autocomplete="email" maxlength="320" value="${escapeHtml(view.email)}" required>
</div>
<button type="submit">${marked(SSO_MARK, 'Continue with single sign-on')}</button>
</form>
<p><a href="${back}" class="back-link">Back</a></p>`,
    200
  );
}

/**
 * A refused sign-in whose account already exists under the same address, such as an SSO sign-in
 * of an org whose SSO is optional for an account that has only its email method. With the email
 * sign-in offered, the page has its own email form: it posts with the email route, so the address
 * skips the SSO-domain lookup and gets the email, with every check of that branch (Turnstile, the
 * recipient rule, an org that requires SSO). The address is pre-filled only where the sign-in
 * already proved it (`email_in_use`); otherwise the address is typed.
 */
function recoveryField(selector: string | undefined) {
  return selector === undefined
    ? ''
    : `<input type="hidden" name="${EMAIL_RECOVERY_FIELD}" value="${escapeHtml(selector)}">\n`;
}

export function emailRecoveryPage(
  message: string,
  returnTo: string,
  prefilledEmail?: string | null,
  mailboxRecovery?: string
): Response {
  const back = escapeHtml(returnTo);
  // Only a bare device return takes the tab's code; a named flow uses its own cookie.
  const deviceCode =
    returnTo === UTS_DEVICE_VERIFICATION_PATH
      ? '<input type="hidden" id="email-device-code" name="device_code" value="">\n'
      : '';
  const value = prefilledEmail ? ` value="${escapeHtml(prefilledEmail)}"` : '';
  return page(
    'Sign in to Kilo',
    'email-recovery',
    `<p class="notice notice-error" role="alert">${escapeHtml(message)}</p>
<form method="post" action="${mailboxRecovery === undefined ? UTS_EMAIL_START_PATH : EMAIL_RECOVERY_START_PATH}" id="email-recovery-form">
<input type="hidden" name="return_to" value="${back}">
<input type="hidden" name="${EMAIL_ROUTE_FIELD}" value="${EMAIL_ROUTE}">
${recoveryField(mailboxRecovery)}${deviceCode}<div class="field">
<label for="recovery-email">Email address</label>
<input id="recovery-email" name="email" type="email" autocomplete="email" maxlength="320" required${value}>
</div>
<button type="submit">${marked(EMAIL_MARK, 'Email me a sign-in link')}</button>
</form>
<p><a href="${back}" class="back-link">Back</a></p>`,
    409
  );
}

/**
 * The page the emailed link opens (src/signin/email/routes.ts). It holds no token: the script
 * reads the fragment and posts it, or shows the notice when the fragment is missing or malformed,
 * as when a mail scanner or link rewriter dropped it. The fragment never leaves the browser, so
 * the page keeps the `same-origin` referrer policy, which the script's form post needs.
 */
export function emailLinkLandingPage(nextHref: string | null = null): Response {
  return render(
    'Sign in to Kilo',
    'email-link-landing',
    `<p id="email-link-opening">Opening your sign-in link.</p>
<p id="email-link-missing" class="notice notice-error" role="alert" hidden>This link is incomplete or expired. Request a new link.${nextHref === null ? '' : ` <a href="${escapeHtml(nextHref)}" class="back-link">Start sign-in again</a>`}</p>`,
    200,
    null,
    false,
    null,
    'Opening the link needs JavaScript. If the email has a code, enter it on the sign-in page; otherwise turn on JavaScript or sign in another way.'
  );
}

/**
 * What the script hands the browser's passkey provider through the WebAuthn Level 3 signals: the
 * account's address (`data-name`) for each user handle (`data-user-ids`, space-separated), and,
 * only where UTS is the account's passkey authority, the credentials each handle still has
 * (`data-accepted`, `<userId>:<credentialId>,…` entries). Base64url never holds a space, `:` or
 * `,`. An account without a passkey for the relying party has nothing to signal.
 */
function passkeySignalMarkup(signal: PasskeySignal | null): string {
  if (signal === null || signal.users.length === 0) return '';
  const userIds = signal.users.map(user => user.userId).join(' ');
  const accepted = signal.accepted
    ? ` data-accepted="${escapeHtml(signal.users.map(user => `${user.userId}:${user.credentialIds.join(',')}`).join(' '))}"`
    : '';
  return `\n<div id="passkey-signal" data-name="${escapeHtml(signal.name)}" data-user-ids="${escapeHtml(userIds)}"${accepted} hidden></div>`;
}

/**
 * The page where a signed-in user adds a passkey (a tier A action, design 5.11). A browser that
 * cannot use the relying party's passkeys here cannot add one either: the page says so and asks
 * for no challenge (design 5.14). `signal` names the account's passkeys for the browser's passkey
 * provider (`passkeySignalMarkup`).
 */
export function passkeysPage(
  rpId: string,
  profileHref: string | null = null,
  signal: PasskeySignal | null = null
): Response {
  return render(
    'Add a passkey',
    'passkeys',
    `<p>A passkey lets you sign in without a password.</p>
<form method="post" id="passkey-register-form">
<div class="stack" data-passkey>
<div class="field">
<label for="passkey-name">Passkey name (optional)</label>
<input id="passkey-name" name="name" maxlength="100" autocomplete="off">
</div>
<button type="submit" id="passkey-register">${marked(PASSKEY_MARK, 'Add a passkey')}</button>
</div>
</form>${passkeySignalMarkup(signal)}${profileHref === null ? '' : `\n<p><a href="${escapeHtml(profileHref)}" class="back-link">Return to account settings</a></p>`}`,
    200,
    {
      rpId,
      unavailable:
        'This browser cannot add a passkey for your Kilo account on this page. Update the browser or use another one to add a passkey. Your other sign-in methods keep working.',
    },
    false,
    null,
    'Adding a passkey needs JavaScript.'
  );
}

/**
 * The device page: the user enters the code and posts it to the same path. The script fills the
 * field with the tab's code from a link (src/signin/device/continuation.ts) and sets the hidden
 * `linked_code`, which lets the POST tell a code the user kept from one the user typed. After a
 * lookup that found no code (`message`) the page is `device-retry`, which ends the tab's code.
 */
export function deviceCodeEntryPage(
  message: string | null,
  handoff: string | null,
  dropLinkCode = false
): Response {
  const notice =
    message === null
      ? ''
      : `<p id="device-code-error" class="notice notice-error" role="alert">${escapeHtml(message)}</p>\n`;
  const invalid =
    message === null ? '' : ' aria-invalid="true" aria-describedby="device-code-error"';
  const drop = dropLinkCode ? ' data-drop-link-code="1"' : '';
  return page(
    'Sign in on a device',
    message === null ? 'device-entry' : 'device-retry',
    `${notice}<form method="post" action="${UTS_DEVICE_VERIFICATION_PATH}" id="device-code-form"${drop}>
<p id="linked-code-note" hidden>Check that this code matches the code on your device.</p>
<input type="hidden" id="linked-code" name="linked_code" value="">
<div class="field">
<label for="user-code" id="user-code-label">Code shown on your device</label>
<input id="user-code" name="user_code" value="" autocomplete="off" autocapitalize="characters" maxlength="16" required${invalid}>
<div class="code-slots" id="user-code-slots" role="group" aria-labelledby="user-code-label" hidden>${deviceCodeSlots(invalid)}</div>
</div>
<button type="submit">Continue</button>
</form>${deviceCodeHandoff(handoff)}`
  );
}

/**
 * The eight boxes of the device code (four, a dash, four), hidden without the page script: the
 * plain field above posts the code then, and the script hides it and keeps its value in step with
 * these boxes. The dash is decoration, so a screen reader reads the eight boxes in order.
 */
function deviceCodeSlots(invalid: string): string {
  const boxes = Array.from({ length: USER_CODE_LENGTH }, (_, index) => {
    const character = index + 1;
    // The first box accepts a code from a browser's one-time-code autofill; the script spreads
    // the whole code over the boxes.
    const autocomplete = index === 0 ? 'one-time-code' : 'off';
    return `<input class="code-slot" id="user-code-${character}" type="text" inputmode="text" autocomplete="${autocomplete}" autocapitalize="characters" spellcheck="false" aria-label="Code character ${character} of ${USER_CODE_LENGTH}"${invalid}>`;
  });
  return `${boxes.slice(0, USER_CODE_GROUP_SIZE).join('\n')}
<span class="code-dash" aria-hidden="true">-</span>
${boxes.slice(USER_CODE_GROUP_SIZE).join('\n')}`;
}

/**
 * Whether the approval page shows the no-passkey notice instead of an Approve button: the session
 * can pass neither check the decision accepts (a typed code on a recent sign-in, or a fresh gate
 * step-up), so only a passkey of its own would let it approve. `noEligibleOrganization` already
 * explains why an organization-only request has no Approve.
 */
export function deviceNoPasskeyBlocked(
  source: UserCodeSource,
  device: PendingDevice,
  noEligibleOrganization: boolean
): boolean {
  return (
    !noEligibleOrganization &&
    (source === 'link' || !device.recent) &&
    !device.hasFreshStepUp &&
    !device.hasPasskey
  );
}

/**
 * The organization a first-party code names (`org` on `/device_authorization`), as its approval
 * page shows it. `ssoAvailable` is whether this refusal can offer that organization's SSO now.
 */
export type DeviceOrganizationView = {
  id: string;
  name: string | null;
  member: boolean;
  roleDenied: boolean;
  ssoRequired: boolean;
  eligible: boolean;
  ssoAvailable: boolean;
};

/**
 * A device sign-in waiting for the user (RFC 8628 section 5.4): what asks, from where. `source`
 * goes back with the decision: a code from a link needs a passkey check to approve, and a typed
 * code needs one when the sign-in is older than 10 minutes.
 *
 * An approval that needs a check the session cannot pass renders `#device-no-passkey-notice`
 * with the one recovery that can: typing the code instead for a fresh link page, SSO or a new
 * sign-in otherwise. The page also renders it hidden for a session that can approve now, so the
 * script can show it when a passkey is removed or the sign-in ages past 10 minutes before the
 * press. `ssoAvailable` is whether this page may offer the SSO recovery form: on a blocked page,
 * whether the address's domain can start domain SSO now; on an approvable page, whether SSO is
 * configured so the hidden form is ready if a reactive refusal confirms it.
 *
 * `organization` is the organization a first-party code is bound to. When the session may not
 * approve for it (no membership, or its required SSO is unsatisfied), the page shows the refusal
 * and the one recovery that can help instead of an Approve button.
 */
export function deviceApprovalPage(
  userCode: string,
  source: UserCodeSource,
  clientName: string,
  device: PendingDevice,
  rpId: string,
  approvalSession: string,
  ssoAvailable: boolean,
  thirdParty?: {
    deviceCodeId: string;
    page: string;
    deny: string;
    personal: string | undefined;
    organizations: ReadonlyMap<string, string>;
    lines: ConsentView['lines'];
    picker: OrganizationPicker;
    authorizationDetails?: readonly string[];
  },
  /** The first-party page's proof of the code, source and browser it showed (src/signin/script.ts). */
  approvalBinding?: string,
  /** The organization a first-party code is bound to (`org`), when it names one. */
  organization?: DeviceOrganizationView,
  /** The approving browser's country, compared with the requesting device's (RFC 10027). */
  approverCountry: string | null = null
): Response {
  const place = [device.city, device.country].filter(part => part !== null).join(', ');
  // RFC 10027: a code relayed by an attacker is requested from the attacker's network. Flag a
  // requester country that differs from this browser's; either side unknown shows no flag.
  const locationMismatch =
    device.country !== null && approverCountry !== null && device.country !== approverCountry
      ? `\n<p class="notice notice-error" id="device-location-mismatch" role="alert">This sign-in was requested from ${escapeHtml(device.country)}, but you are in ${escapeHtml(approverCountry)}. If you are not using a VPN or a remote machine, deny it.</p>`
      : '';
  // An organization-only request with no eligible membership cannot be approved: render the
  // refusal instead of an Approve button the decision would always refuse.
  const noEligibleOrganization =
    thirdParty !== undefined &&
    !thirdParty.picker.allowPersonal &&
    thirdParty.picker.organizations.length === 0;
  // A first-party code bound to an organization the session may not approve for has no Approve
  // to offer either: the decision would always refuse it.
  const organizationBlocked = organization !== undefined && !organization.eligible;
  // The decision passes a typed code on a session signed in within 10 minutes, and any code on a
  // fresh gate step-up, so only a session with neither needs a passkey of its own.
  const noPasskeyBlocked = deviceNoPasskeyBlocked(
    source,
    device,
    noEligibleOrganization || organizationBlocked
  );
  // A request with no Approve to press shows its access read-only: no scope boxes and no
  // organization picker, which only the approval would send.
  const cannotApprove = noEligibleOrganization || organizationBlocked || noPasskeyBlocked;
  const noPasskeyMode =
    source === 'link' && device.recent
      ? 'type_code'
      : device.sso && ssoAvailable
        ? 'sso'
        : 'sign_in';
  const accountEmail = escapeHtml(device.accountEmail);
  // Escaped once, at the paragraph below: the address goes in raw here so an apostrophe or an
  // ampersand is not escaped twice.
  const noPasskeyBody =
    noPasskeyMode === 'type_code'
      ? `Approving a link for ${device.accountEmail} requires a passkey. Type the code from your device instead.`
      : noPasskeyMode === 'sso'
        ? `Approving requires a passkey or a recent sign-in. Continue with SSO for ${device.accountEmail}, then type the code from your device.`
        : `Approving requires a passkey or a recent sign-in. Sign in again as ${device.accountEmail}, then type the code from your device.`;
  const escapedApprovalSession = escapeHtml(approvalSession);
  const scopes =
    thirdParty === undefined || cannotApprove
      ? device.scopes.map(scope => `<li><code>${escapeHtml(scope)}</code></li>`).join('')
      : '';
  // RFC 9396 section 5: surface authorization_details alongside the scope list before approval.
  const requestedDetails =
    thirdParty?.authorizationDetails === undefined || thirdParty.authorizationDetails.length === 0
      ? ''
      : `\n<dt>How the app says it will use this access</dt><dd><ul id="device-authorization-details">${thirdParty.authorizationDetails
          .map(line => `<li>${escapeHtml(line)}</li>`)
          .join(
            ''
          )}</ul><p class="hint">The app sent these details. Kilo records them with the access but does not limit the access to them: allowing grants all the access requested above.</p></dd>`;
  const linkNotice =
    source === 'link' && !noPasskeyBlocked
      ? `\n<p id="device-link-notice">This code came in a link, so approving asks for your passkey. No passkey? <a id="type-code" href="${UTS_DEVICE_VERIFICATION_PATH}">Type the code from your device</a> instead.</p>`
      : '';
  const approve = cannotApprove
    ? ''
    : `<button type="button" id="device-approve"${source === 'link' ? ' data-passkey' : ''}>Approve</button>`;
  const noOrganization = noEligibleOrganization
    ? `<p class="notice notice-warning" id="device-no-organization">Your account has no organization this app can use. Deny this request, or sign in with another account.</p>`
    : '';
  // A first-party code's organization: its name where the live authority answered with one, and
  // the id the code is bound to. A first-party code with no bound organization approves for the
  // personal account, so label that scope explicitly instead of omitting the row. A refusal shows
  // the recovery that can change the outcome.
  const organizationDetails =
    organization !== undefined
      ? `<dt>Organization</dt><dd id="device-organization">${
          organization.name === null ? '' : `${escapeHtml(organization.name)} `
        }<code>${escapeHtml(organization.id)}</code></dd>`
      : thirdParty === undefined
        ? `<dt>Organization</dt><dd id="device-organization">Personal account</dd>`
        : '';
  const organizationNotice =
    organization === undefined || !organizationBlocked
      ? ''
      : `<p class="notice notice-warning" id="device-no-first-party-organization">${
          !organization.member
            ? 'Your account is not a member of this organization. Deny this request, or sign in with another account.'
            : organization.roleDenied
              ? 'Your role in this organization cannot approve the requested access. Deny this request, or ask an organization owner to change your role.'
              : organization.ssoRequired
                ? 'Approving this device asks for your organization&#39;s single sign-on. Continue with your organization to return and approve this device.'
                : 'Your account cannot approve this device for this organization. Deny this request, or sign in with another account.'
        }</p>${
          organization.ssoAvailable
            ? `<form method="post" action="${UTS_DEVICE_VERIFICATION_PATH}" id="device-organization-sso-form">
<input type="hidden" name="user_code" value="${escapeHtml(userCode)}">
<input type="hidden" name="approval_session" value="${escapedApprovalSession}">
<input type="hidden" name="sso_org" value="1">
<input type="hidden" name="approval_binding" value="${escapeHtml(approvalBinding ?? '')}">
<button type="submit" id="device-organization-sso">Continue with SSO</button>
</form>`
            : ''
        }`;
  const noPasskeyNotice =
    noEligibleOrganization || organizationBlocked
      ? ''
      : `<div class="notice notice-error stack" id="device-no-passkey-notice" role="alert" data-account-email="${accountEmail}"${noPasskeyBlocked ? '' : ' hidden'}>
<p><strong>This account has no passkey.</strong></p>
<p id="device-no-passkey-body">${escapeHtml(noPasskeyBody)}</p>
<a class="button" id="device-no-passkey-type-code" href="${UTS_DEVICE_VERIFICATION_PATH}"${noPasskeyMode === 'type_code' ? '' : ' hidden'}>Type the code instead</a>
${
  device.sso && ssoAvailable
    ? `<form method="post" action="${UTS_SSO_START_PATH}" id="device-no-passkey-sso-form"${noPasskeyMode === 'sso' ? '' : ' hidden'}>
<input type="hidden" name="email" value="${accountEmail}">
<input type="hidden" name="return_to" value="${UTS_DEVICE_VERIFICATION_PATH}">
<input type="hidden" name="approval_session" value="${escapedApprovalSession}">
<button type="submit" id="device-no-passkey-sso">Continue with SSO</button>
</form>
`
    : ''
}<form method="post" action="${UTS_DEVICE_SIGN_OUT_PATH}" id="device-no-passkey-sign-in-form"${noPasskeyMode === 'sign_in' ? '' : ' hidden'}>
<input type="hidden" name="approval_session" value="${escapedApprovalSession}">
<button type="submit" id="device-no-passkey-sign-in">Sign in again</button>
</form>
</div>
`;
  return render(
    'Approve a device sign-in',
    'device-approval',
    `${noPasskeyNotice}<p class="notice notice-warning">${
      thirdParty === undefined
        ? 'Only approve this if you started the sign-in yourself and the code matches your device.'
        : 'Only approve if you started this sign-in yourself on another device'
    }</p>
<p class="notice notice-warning" id="device-phishing-warning">Never approve a code someone sent you or asked you to enter, even if they say they are from Kilo. Approving gives them access to your account.</p>${locationMismatch}${linkNotice}
<div class="account">
<p>Signed in as <strong>${escapeHtml(device.accountEmail)}</strong></p>
<form method="post" action="${UTS_DEVICE_SIGN_OUT_PATH}" id="device-sign-out-form">
<input type="hidden" name="approval_session" value="${escapedApprovalSession}">
<button type="submit" id="device-sign-out">Not you? Sign out</button>
</form>
</div>
<div class="details-panel">
<div class="code-hero">
<span class="code-hero-label">Confirm code matches your device</span>
<span class="code-hero-value" id="device-user-code" data-user-code="${escapeHtml(userCode)}" data-code-source="${source}" data-approval-session="${escapedApprovalSession}" data-device-code-id="${escapeHtml(device.deviceCodeId)}" data-session-id="${escapeHtml(device.sessionId)}"${
      approvalBinding === undefined ? '' : ` data-approval-binding="${escapeHtml(approvalBinding)}"`
    }>${escapeHtml(userCode)}</span>
</div>
<dl class="details">
<dt>Application</dt><dd>${escapeHtml(clientName)}</dd>
${thirdParty === undefined ? '' : thirdPartyClientDetails(device.clientId)}
${organizationDetails}
<dt>Requested</dt><dd>${escapeHtml(device.createdAt.toISOString())}</dd>
<dt>From</dt><dd>${escapeHtml(place === '' ? 'unknown location' : place)}</dd>
<dt>Device</dt><dd>${escapeHtml(device.userAgent ?? 'unknown')}</dd>
${thirdParty === undefined || cannotApprove ? `<dt>Access</dt><dd><ul>${scopes}</ul></dd>` : ''}${requestedDetails}
</dl>
</div>
${organizationNotice}
${noOrganization}
${
  thirdParty === undefined
    ? ''
    : cannotApprove
      ? `<div id="device-consent" data-device-code-id="${escapeHtml(thirdParty.deviceCodeId)}" data-page-binding="${escapeHtml(thirdParty.page)}" data-denial-binding="${escapeHtml(thirdParty.deny)}" hidden></div>`
      : `<div id="device-consent" data-device-code-id="${escapeHtml(thirdParty.deviceCodeId)}" data-page-binding="${escapeHtml(thirdParty.page)}" data-denial-binding="${escapeHtml(thirdParty.deny)}"${thirdParty.personal === undefined ? '' : ` data-personal-binding="${escapeHtml(thirdParty.personal)}"`}>
${organizationPicker(thirdParty.picker, thirdParty.organizations)}
${consentBoxes(thirdParty.lines)}
</div>`
}
<a class="button" id="device-manage-devices" target="_blank" rel="noopener noreferrer" hidden>${
      thirdParty === undefined ? 'Manage signed-in devices' : 'Manage connected apps'
    }</a>
<div class="actions" id="device-actions">
${approve}
<button type="button" class="button-outline" id="device-deny">Deny</button>
</div>`,
    200,
    noPasskeyBlocked || organizationBlocked
      ? null
      : {
          rpId,
          unavailable:
            source === 'link'
              ? 'This browser cannot use your passkey on this page, so it cannot approve a code that came in a link. Type the code from your device instead.'
              : 'This browser cannot use your passkey on this page, and a typed code needs one when you signed in more than 10 minutes ago. Sign in again, then type the code from your device.',
        },
    false,
    null,
    noPasskeyBlocked || organizationBlocked
      ? 'Denying a device needs JavaScript.'
      : 'Approving or denying a device needs JavaScript.'
  );
}

/** A device page that only tells the user something, such as too many wrong codes. */
export function deviceMessagePage(
  message: string,
  status: number,
  back: string | null = UTS_DEVICE_VERIFICATION_PATH,
  backLabel = 'Open device sign-in'
): Response {
  const link =
    back === null
      ? ''
      : `\n<p><a href="${escapeHtml(back)}" class="back-link">${escapeHtml(backLabel)}</a></p>`;
  return page(
    'Sign in on a device',
    'device-message',
    `<p class="notice notice-error" role="alert">${escapeHtml(message)}</p>${link}`,
    status
  );
}

function confirmationField(binding: string | undefined): string {
  return binding === undefined
    ? ''
    : `<input type="hidden" name="confirmation" value="${escapeHtml(binding)}">`;
}

/** Plain-English lines for the first-party scopes a sign-in most often asks for. */
const SCOPE_LABELS: ReadonlyMap<string, string> = new Map([
  [KILO_API_UTS_SCOPES.permissionPolicyRead, 'Read organization rules and settings'],
  [SESSION_SYNC_GRANTS_EXCHANGE_SCOPE, 'Sync chat sessions across your devices'],
  [KILO_API_PROFILE_READ_SCOPE, 'Read your Kilo profile and organizations'],
  [KILO_GATEWAY_INFERENCE_SCOPE, 'Send AI model requests through Kilo Gateway'],
  [KILO_API_AUTO_ROUTING_READ_SCOPE, 'Read Kilo Auto Routing settings'],
  [KILO_API_AUTO_ROUTING_WRITE_SCOPE, 'Change Kilo Auto Routing settings'],
  [AUTO_ROUTING_UTS_SCOPES.decide, 'Use Kilo Auto Routing'],
  [AUTO_ROUTING_UTS_SCOPES.evalPlan, 'Run Kilo Auto Routing evaluations'],
  [AUTO_ROUTING_UTS_SCOPES.evalCase, 'Run Kilo Auto Routing evaluations'],
  [AUTO_ROUTING_UTS_SCOPES.evalResult, 'Run Kilo Auto Routing evaluations'],
]);

/** The line a confirm page shows for one scope: its plain-English label when known, else the scope itself. */
function scopeLabel(scope: string): string {
  const label = SCOPE_LABELS.get(scope);
  return label === undefined ? `<code>${escapeHtml(scope)}</code>` : escapeHtml(label);
}

/** The host of a Client ID Metadata Document URL client id; null for pre-registered or dynamic ids. */
function metadataDocumentHost(clientId: string): string | null {
  if (isPreregisteredThirdPartyClientId(clientId) || isDynamicThirdPartyClientId(clientId)) {
    return null;
  }
  try {
    const { protocol, hostname } = new URL(clientId);
    return protocol === 'https:' && hostname !== '' ? hostname : null;
  } catch {
    return null;
  }
}

/** Visible destination summary for RFC 8252 §8.6 disclosure without dumping raw callback noise. */
function redirectTargetSummary(redirectUri: string): string {
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.host;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return redirectUri;
  }
}

/** The fields of the "Switch account" form an approval page renders for its browser session. */
export type SwitchAccount = { returnTo: string; approvalSession: string };

/** The form that ends this browser session and returns to the same request to sign in again. */
export function switchAccountForm(switchAccount: SwitchAccount, label = 'Switch account'): string {
  return `<form method="post" action="${UTS_SWITCH_ACCOUNT_PATH}" id="switch-account-form">
<input type="hidden" name="return_to" value="${escapeHtml(switchAccount.returnTo)}">
<input type="hidden" name="approval_session" value="${escapeHtml(switchAccount.approvalSession)}">
<button type="submit" class="button-outline" id="switch-account">${escapeHtml(label)}</button>
</form>\n`;
}

/** "Signed in as" with, when given, the form to switch to another account. */
function signedInLine(email: string | null | undefined, switchAccount?: SwitchAccount): string {
  if (email === undefined || email === null) return '';
  return `<div class="account">
<p>Signed in as <strong>${escapeHtml(email)}</strong></p>
${switchAccount === undefined ? '' : switchAccountForm(switchAccount)}</div>\n`;
}

/**
 * The confirm page of a native app, which receives its code on a loopback address or a
 * private-use URI scheme (RFC 8252 section 8.6): the form posts the same authorization URL back
 * from this origin, which the hand-off approves and redirects to `redirectUri`, so the page's
 * `form-action` allows that redirect's origin (loopback) or scheme (private use).
 * `organizationName` names the organization when the caller already read it live; without one
 * the page falls back to the raw organization id. `allowDenial` shows the Deny button on flows
 * whose POST handles a denial. `clientId` names a third-party client; a Client ID Metadata
 * Document URL shows its host beside the app name (CIMD section 10.6).
 */
type ConfirmAppView = {
  appName: string;
  redirectUri: string;
  clientId?: string;
  scopes?: readonly string[];
  selected?: { organizationId: string; binding: string } | undefined;
  confirmation?: string;
  organizationId?: string | undefined;
  signedInAs?: string | null;
  switchAccount?: SwitchAccount;
  organizationName?: string | null;
  allowDenial?: boolean;
  /** Explicit POST target (`/authorize?...`), required when initiated via POST /authorize. */
  formAction?: string;
  /** Quiet Turnstile widget configuration for mobile browser admission confirmation. */
  turnstile?: { siteKey: string; action: string };
  /** Error notice displayed above the form (for example after a failed Turnstile check). */
  notice?: string;
  status?: number;
};

export function confirmAppPage({
  appName,
  redirectUri,
  clientId,
  scopes = [],
  selected,
  confirmation,
  organizationId,
  signedInAs,
  switchAccount,
  organizationName,
  allowDenial,
  formAction,
  turnstile,
  notice,
  status,
}: ConfirmAppView): Response {
  const accessLines = [...new Set(scopes.map(scopeLabel))];
  const access =
    accessLines.length === 0
      ? ''
      : `<dl class="details"><dt>Access requested</dt><dd><ul>${accessLines
          .map(line => `<li>${line}</li>`)
          .join('')}</ul></dd></dl>\n`;
  const name = organizationName ?? null;
  const orgId = selected?.organizationId ?? organizationId;
  const organization =
    orgId === undefined
      ? ''
      : name !== null && name !== ''
        ? `<p>${selected !== undefined ? 'Selected organization' : 'Organization'}: <strong>${escapeHtml(name)}</strong></p>`
        : `<p>${selected !== undefined ? 'Selected organization' : 'Organization'}: <code>${escapeHtml(orgId)}</code></p>`;
  const signedIn = signedInLine(signedInAs, switchAccount);
  const clientHost = clientId === undefined ? null : metadataDocumentHost(clientId);
  const registeredAt =
    clientId !== undefined && isDynamicThirdPartyClientId(clientId)
      ? '\n<p>Unverified local app (dynamically registered without domain verification)</p>'
      : clientHost === null
        ? ''
        : `\n<p>Registered at <code>${escapeHtml(clientHost)}</code></p>`;
  const noticeBlock =
    notice === undefined
      ? ''
      : `<p class="notice notice-error" role="alert">${escapeHtml(notice)}</p>\n`;
  const widget =
    turnstile === undefined
      ? ''
      : turnstileWidget(turnstile.siteKey, 'interaction-only', turnstile.action);
  const body = `${noticeBlock}${signedIn}<p>Open ${escapeHtml(appName)} signed in as you? Only continue if you started this sign-in in the app yourself.</p>${registeredAt}
<details><summary>Sign-in destination: <code>${escapeHtml(redirectTargetSummary(redirectUri))}</code></summary><p>The app receives the sign-in at <code>${escapeHtml(redirectUri)}</code>.</p></details>
${organization}${access}<form method="post"${formAction === undefined ? '' : ` action="${escapeHtml(formAction)}"`} id="confirm-app-form"${turnstile === undefined ? '' : ' data-turnstile="required"'}>
${confirmationField(selected?.binding ?? confirmation)}
${widget}<button type="submit" id="confirm-app">Continue</button>
${allowDenial === true ? '<button type="submit" name="decision" value="deny" id="confirm-app-deny" data-turnstile-bypass="true" class="button-outline">Deny</button>' : ''}
</form>`;
  const response =
    turnstile === undefined
      ? page('Continue to the app', 'confirm-app', body, status ?? 200)
      : render(
          'Continue to the app',
          'confirm-app',
          body,
          status ?? 200,
          null,
          true,
          null,
          'Continuing to the app needs JavaScript.'
        );
  response.headers.set(
    'Content-Security-Policy',
    contentSecurityPolicy(formActionFor(redirectUri), null, turnstile !== undefined)
  );
  return response;
}

export function cliOrgSsoPage(
  organizationId: string,
  binding: string,
  redirectUri: string,
  organizationName?: string | null,
  formAction?: string
): Response {
  const organization =
    organizationName !== undefined && organizationName !== null && organizationName !== ''
      ? `<strong>${escapeHtml(organizationName)}</strong>`
      : `<code>${escapeHtml(organizationId)}</code>`;
  return page(
    'Organization sign-in required',
    'cli-org-sso',
    `<p>To continue with Kilo CLI for organization ${organization}, sign in with that organization's single sign-on.</p>
<form method="post"${formAction === undefined ? '' : ` action="${escapeHtml(formAction)}"`}>
${confirmationField(binding)}
<button type="submit">Continue with SSO</button>
<button type="submit" name="decision" value="deny" class="button-outline">Deny</button>
    </form>`,
    200,
    formActionFor(redirectUri)
  );
}

/**
 * The IdP-initiated confirmation card (a WorkOS Initiate Login URI arrival): the organization the
 * named connection belongs to, and one same-origin form that posts the confirmation binding back
 * to the same authorization URL. Nothing starts from a cross-site GET, so no third-party page can
 * plant a session; the alternative link returns to the same request without the connection hint,
 * which shows the ordinary sign-in page.
 */
export function idpSsoPage(input: {
  domains: readonly string[];
  binding: string;
  alternative: string;
  signedIn: boolean;
  formAction?: string;
}): Response {
  const label = input.domains.map(domain => escapeHtml(domain)).join(', ');
  const lead = input.signedIn
    ? "<p>You are already signed in to Kilo. Continue with your organization's single sign-on?</p>"
    : `<p>Your organization signs in with <strong>${label}</strong>.</p>`;
  return page(
    'Continue to Kilo',
    'idp-confirm',
    `${lead}
<form method="post"${input.formAction === undefined ? '' : ` action="${escapeHtml(input.formAction)}"`} id="idp-confirm-form">
${confirmationField(input.binding)}
<button type="submit" id="idp-confirm">Continue with ${label} SSO</button>
</form>
<p><a href="${escapeHtml(input.alternative)}" class="back-link">Use another sign-in method</a></p>`
  );
}

/**
 * A page whose store call failed: 503 with `Retry-After` when a retry can succeed, else 500. `back`
 * is where the user tries again: the page that started the step, when the route knows it.
 */
export function unavailablePage(
  retryable: boolean,
  back: string | null = null,
  deviceRecoveryApprovalSession: string | null = null,
  fallbackHref: string | null = null,
  fallbackLabel = 'Return to Kilo'
): Response {
  // A retryable failure retries where the step started; a permanent one must never loop back to
  // the failing URL, so it prefers the safe exit and only then the step's own page.
  const target = retryable ? (back ?? fallbackHref) : (fallbackHref ?? back);
  const fromBack = back !== null && target === back && (retryable || fallbackHref === null);
  const link =
    target === null
      ? ''
      : `\n<p><a href="${escapeHtml(target)}" class="back-link">${escapeHtml(fromBack ? 'Back' : fallbackLabel)}</a></p>`;
  const copy = retryable
    ? 'Sign-in is not available right now. Try again in a moment.'
    : 'Sign-in could not complete because of a server error. Start again to continue.';
  const response = page(
    'Kilo sign-in',
    'unavailable',
    `<p class="notice notice-error" role="alert">${escapeHtml(copy)}</p>${deviceSignInAgainForm(deviceRecoveryApprovalSession)}${link}`,
    retryable ? 503 : 500
  );
  if (retryable) response.headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return response;
}

/**
 * Where a form whose answer redirects to `redirectUri` may go: this origin and that URI's origin,
 * or its scheme for a private-use scheme. Browsers apply `form-action` to every redirect of a form
 * submission, so the consent form needs the client's redirect target too.
 */
function formActionFor(redirectUri: string): string {
  const url = new URL(redirectUri);
  // CSP3 `host-source` has no IPv6 literal syntax; POST responses returning to `http://[::1]` use
  // `ipv6LoopbackRedirectPage` instead of a 302 redirect, so `form-action` stays `'self'`.
  if (url.protocol === 'http:' && url.hostname === '[::1]') return `'self'`;
  const target = url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : url.protocol;
  return `'self' ${target}`;
}

/**
 * Minimal auto-redirect page for `http://[::1]:<port>` loopback callbacks after a confirm/consent
 * POST. Keeps `form-action 'self'` strict on the form page (CSP3 cannot express IPv6 host
 * sources) and strips `Referer` / prevents caching so the authorization code never leaks.
 */
export function ipv6LoopbackRedirectPage(location: URL): Response {
  if (location.protocol !== 'http:' || location.hostname !== '[::1]') {
    throw new Error('ipv6LoopbackRedirectPage accepts only http://[::1] destinations');
  }
  const href = escapeHtml(location.toString());
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${href}">
<title>Returning to app</title>
<link rel="stylesheet" href="${SIGNIN_STYLE_URL}">
</head>
<body data-page="loopback-redirect">
<main class="auth-shell">
${KILO_BRAND}
<section class="card" aria-labelledby="page-title">
<h1 id="page-title">Returning to app</h1>
<p>If the app does not open automatically, select Continue below.</p>
<a class="button" href="${href}">Continue</a>
</section>
</main>
</body>
</html>
`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

/**
 * The end-session confirmation (OIDC RP-Initiated Logout 1.0 section 2): one same-origin form that
 * posts `binding` (proof the page was rendered for this browser's issuer session) and the
 * already-validated return back to the end-session endpoint. When the return is a registered
 * `post_logout_redirect_uri`, the page names its host and its `form-action` allows that redirect.
 * `retry` renders it as the retryable 503 of a sign-out that did not finish: posting again ends
 * the same session once the store or the revocation feed recovers.
 */
export function logoutConfirmPage(view: {
  action: string;
  binding: string;
  clientId: string | null;
  postLogoutRedirectUri: string | null;
  state: string | null;
  retry: boolean;
}): Response {
  const hidden = (name: string, value: string | null) =>
    value === null ? '' : `\n<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
  const destination =
    view.postLogoutRedirectUri === null
      ? ''
      : `\n<p>Afterwards you return to <code>${escapeHtml(redirectTargetSummary(view.postLogoutRedirectUri))}</code>.</p>`;
  const notice = view.retry
    ? '<p class="notice notice-error" role="alert">Signing out did not finish. Try again in a moment.</p>\n'
    : '';
  const response = page(
    'Sign out of Kilo',
    'logout',
    `${notice}<p>Sign out of Kilo in this browser? Apps you connected stay connected.</p>${destination}
<form method="post" action="${escapeHtml(view.action)}" id="logout-form">
<input type="hidden" name="logout_binding" value="${escapeHtml(view.binding)}">${hidden('client_id', view.clientId)}${hidden('post_logout_redirect_uri', view.postLogoutRedirectUri)}${hidden('state', view.state)}
<button type="submit" id="logout">Sign out</button>
</form>`,
    view.retry ? 503 : 200
  );
  if (view.retry) response.headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  if (view.postLogoutRedirectUri !== null) {
    response.headers.set(
      'Content-Security-Policy',
      contentSecurityPolicy(formActionFor(view.postLogoutRedirectUri), null)
    );
  }
  return response;
}

function thirdPartyClientDetails(clientId: string): string {
  if (isDynamicThirdPartyClientId(clientId)) {
    return `<dt>Registration</dt><dd>Unverified local app (dynamically registered)</dd><dt>Client ID</dt><dd><code>${escapeHtml(clientId)}</code></dd>`;
  }
  const label = isPreregisteredThirdPartyClientId(clientId) ? 'Client ID' : 'Registered at';
  return `<dt>${label}</dt><dd><code>${escapeHtml(clientId)}</code></dd>`;
}

export type OrganizationPicker = {
  /** The account's organizations, each with the name the picker shows. */
  organizations: readonly {
    id: string;
    name: string;
    canManageServiceAccounts?: boolean;
    serviceAccounts?: readonly { kiloUserId: string; name: string }[];
  }[];
  selected: string | null;
  allowPersonal: boolean;
  /**
   * A previously submitted choice is no longer available: nothing is pre-selected, the select
   * is required, and the user must choose explicitly instead of silently submitting a substitute.
   */
  requireExplicitChoice?: boolean;
};

export { PERSONAL_ORG_VALUE } from './consent-form';

function organizationPicker(
  picker: OrganizationPicker,
  bindings?: ReadonlyMap<string, string>,
  personalValue = '',
  /** The organizations whose consent the store reuses; the others need the passkey check. */
  stepUp?: {
    required: boolean;
    consentedOrgs?: ReadonlySet<string | null> | undefined;
  }
): string {
  if (picker.organizations.length === 0) {
    if (picker.requireExplicitChoice === true && picker.allowPersonal && personalValue !== '') {
      return `<div class="field"><label for="consent-organization">Organization</label><div class="select-wrap"><select name="organization" id="consent-organization" required><option value="" disabled selected>Select where to grant access</option><option value="${escapeHtml(personalValue)}"${stepUp?.required === true && stepUp.consentedOrgs?.has(null) !== true ? ' data-step-up="true"' : ''}>Personal account</option></select></div></div>`;
    }
    // A form with no picker would post no `organization`, and the hand-off would fall back to the
    // request's organization hint. A personal-capable request names its choice explicitly instead.
    return picker.allowPersonal && personalValue !== ''
      ? `<input type="hidden" name="organization" value="${escapeHtml(personalValue)}">`
      : '';
  }
  // The selected organization decides whether Allow needs the step-up, so the option itself says
  // it: a browser without the script keeps the gate, and the script moves it with the selection.
  const options = picker.organizations
    .map(({ id, name, canManageServiceAccounts }) => {
      const binding = bindings?.get(id);
      return `<option value="${escapeHtml(id)}"${picker.requireExplicitChoice === true || picker.selected !== id ? '' : ' selected'}${binding === undefined ? '' : ` data-approval-binding="${escapeHtml(binding)}"`}${stepUp?.required === true && stepUp.consentedOrgs?.has(id) !== true ? ' data-step-up="true"' : ''}${canManageServiceAccounts === true ? ' data-can-manage-sa="true"' : ''}>${escapeHtml(name.length > 0 ? name : id)}</option>`;
    })
    .join('');
  const explicit = picker.requireExplicitChoice === true;
  const personalSelected = explicit || picker.selected !== null ? '' : ' selected';
  const personal = `<option value="${escapeHtml(personalValue)}"${personalSelected}${stepUp?.required === true && stepUp.consentedOrgs?.has(null) !== true ? ' data-step-up="true"' : ''}>Personal account</option>`;
  const empty = explicit
    ? `<option value="" disabled selected>Select an organization</option>${picker.allowPersonal ? personal : ''}`
    : picker.allowPersonal
      ? personal
      : `<option value="" disabled${personalSelected}>Select an organization</option>`;
  return `<div class="field"><label for="consent-organization">Organization</label><div class="select-wrap"><select name="organization" id="consent-organization"${explicit || !picker.allowPersonal ? ' required' : ''}>${empty}${options}</select></div></div>`;
}

export type ConsentView = {
  clientName: string;
  /** A pre-registered client ID or the URL of its Client ID Metadata Document. */
  clientId: string;
  /** One line per requested scope, in the order of `scopes`: the registry's consent text. */
  lines: readonly { scope: string; text: string }[];
  /**
   * One line per RFC 9396 authorization detail the request carries; absent without any. The page
   * presents them as the app's own description, never as a limit on the access it grants.
   */
  authorizationDetails?: readonly string[];
  orgId: string | null;
  picker?: OrganizationPicker | undefined;
  redirectUri: string;
  rpId: string;
  confirmation?: string;
  /** The browser session this page rendered for: its passkey step-up must name it. */
  sessionId: string;
  /**
   * `ask`: the first view. `untick`: the form came back without every box ticked. `gate`: the
   * session's sign-in is older than 10 minutes, so allowing needs a passkey check first.
   */
  state: 'ask' | 'untick' | 'gate';
  stepUp?: boolean;
  /**
   * The session needs a step-up but the account has no passkey to run it with: the page offers
   * a fresh sign-in (`signInAgainHref`) instead of the doomed passkey Allow.
   */
  stepUpBlocked?: boolean;
  /** The same authorization request with the sign-in choice forced, if step-up cannot run. */
  signInAgainHref?: string;
  /** The signed-in account's primary email, shown so the user knows whose consent this is. */
  signedInAs?: string | null;
  /** The form that ends this session and returns to the same request for another account. */
  switchAccount?: SwitchAccount;
  /**
   * The organizations (and `null` for the account itself) whose active exact-scope consent the
   * store reuses without the tier B check. Absent when the page did not read them.
   */
  consentedOrgs?: ReadonlySet<string | null>;
  /** The scopes whose boxes stay ticked when the page renders again after a rejected form. */
  checkedScopes?: ReadonlySet<string>;
  /** Why a previously submitted choice is not offered any more; the user must choose again. */
  warning?: string;
  /** True when an org admin can delegate this inference-only consent to a Service Account. */
  allowServiceAccount?: boolean;
  /** Submitted Service Account ID preserved across form re-renders. */
  serviceAccountId?: string;
  newServiceAccountName?: string;
  /** Explicit POST target (`/authorize?...`), required when initiated via POST /authorize. */
  formAction?: string;
};

function consentBoxes(lines: ConsentView['lines'], checkedScopes?: ReadonlySet<string>): string {
  if (lines.length === 0) return '';
  const plural = lines.length > 1;
  const boxes = lines
    .map(
      (line, index) =>
        `<label class="consent-option" for="consent-${index}"><input type="checkbox" id="consent-${index}" name="consent" value="${escapeHtml(line.scope)}"${checkedScopes?.has(line.scope) === true ? ' checked' : ''} required><span>${escapeHtml(line.text)}</span></label>`
    )
    .join('\n');
  return `<fieldset class="consent-permissions" aria-describedby="consent-permissions-hint">
<legend>${plural ? 'Requested permissions' : 'Requested permission'}</legend>
<p class="hint" id="consent-permissions-hint">${plural ? 'Every listed permission must be checked to allow access, or select Deny.' : 'The listed permission must be checked to allow access, or select Deny.'}</p>
${boxes}
</fieldset>`;
}

/**
 * The consent screen of a third-party client. The form posts the same authorization URL back from
 * this origin with one ticked box per line; allowing writes the consent and redirects to the
 * client with the code, denying redirects with `access_denied`. A tier B check stands before the
 * consent (design 5.11): when the sign-in is older than 10 minutes, the Allow button runs a
 * passkey step-up (`data-step-up`, src/signin/script.ts) and then submits. `stepUp` pre-arms it on
 * the first `ask` view, so a stale sign-in needs one click rather than a rejected POST.
 */
export function consentPage(view: ConsentView): Response {
  const requiresStepUp = view.state === 'gate' || view.stepUp === true;
  // The option a browser actually selects: the listed organization the picker names, else the
  // first option, which is Personal account when it is offered, else the disabled placeholder.
  // A stale or former organization hint is never a selection, though the picker still carries it.
  const picker = view.picker;
  const listed =
    picker === undefined
      ? null
      : (picker.organizations.find(org => org.id === picker.selected) ?? null);
  const initialOrg =
    picker === undefined
      ? view.orgId
      : listed !== null
        ? listed.id
        : picker.organizations.length === 0 || picker.allowPersonal
          ? null
          : undefined;
  // One that holds this exact consent needs no tier B check, because the store reuses the consent
  // before its gate runs. A gate refused the organization it re-rendered, so it stays armed.
  const initialConsented =
    view.state !== 'gate' &&
    view.consentedOrgs !== undefined &&
    initialOrg !== undefined &&
    view.consentedOrgs.has(initialOrg);
  const initialNeedsStepUp = requiresStepUp && !initialConsented;
  // No passkey to step up with: an organization that needs the check offers a fresh sign-in to
  // the same request instead of the doomed passkey Allow, while one whose consent the store
  // reuses allows at once. Both actions render, the one the initial selection does not need
  // hidden, so the picker can switch between them client-side (src/signin/script.ts).
  const bothActions = view.stepUpBlocked === true && view.signInAgainHref !== undefined;
  const stepUpBlocked = bothActions && initialNeedsStepUp;
  const notices = {
    ask: bothActions
      ? `<p id="consent-step-up-notice" class="notice" role="status"${initialNeedsStepUp ? '' : ' hidden'}>You signed in more than 10 minutes ago, and this account has no passkey. Sign in again to allow this app.</p>\n`
      : requiresStepUp
        ? `<p id="consent-step-up-notice" class="notice" role="status"${initialNeedsStepUp ? ' data-passkey' : ' hidden'}>You signed in more than 10 minutes ago. Confirm with your passkey to allow this app.</p>\n`
        : '',
    untick:
      '<p class="notice notice-error" role="alert">Tick each box to allow this access, or deny it.</p>\n',
    gate: stepUpBlocked
      ? '<p id="consent-step-up-notice" class="notice notice-warning" role="alert">You signed in more than 10 minutes ago, and this account has no passkey. Sign in again to allow this app.</p>\n'
      : '<p id="consent-step-up-notice" class="notice notice-warning" role="alert" data-passkey>You signed in more than 10 minutes ago. Select Allow with passkey to confirm.</p>\n',
  } as const;
  const org =
    view.orgId === null
      ? ''
      : `\n<dt>Organization</dt><dd><code>${escapeHtml(view.orgId)}</code></dd>`;
  const noEligibleOrganization =
    picker !== undefined && !picker.allowPersonal && picker.organizations.length === 0;
  const stepUp = initialNeedsStepUp && !stepUpBlocked ? ' data-step-up data-passkey' : '';
  const signedInAs = signedInLine(view.signedInAs, view.switchAccount);
  const warning =
    view.warning !== undefined
      ? `<p class="notice notice-warning" role="alert">${escapeHtml(view.warning)}</p>\n`
      : noEligibleOrganization
        ? '<p class="notice notice-warning" role="alert">Your account has no organization this app can use.</p>\n'
        : '';
  // Beside RFC 9396 details the full scope list stays in view: the details never read as the grant.
  const requestedAccess =
    (noEligibleOrganization || view.authorizationDetails !== undefined) && view.lines.length > 0
      ? `\n<dt>Access requested</dt><dd><ul>${view.lines
          .map(line => `<li>${escapeHtml(line.text)}</li>`)
          .join('')}</ul></dd>`
      : '';
  const requestedDetails =
    view.authorizationDetails === undefined
      ? ''
      : `\n<dt>How the app says it will use this access</dt><dd><ul id="consent-authorization-details">${view.authorizationDetails
          .map(line => `<li>${escapeHtml(line)}</li>`)
          .join(
            ''
          )}</ul><p class="hint">The app sent these details. Kilo records them with the access but does not limit the access to them: allowing grants all the access requested above.</p></dd>`;
  const allowAction = `<button type="submit" name="decision" value="allow" id="consent-allow"${stepUpBlocked ? ' hidden' : stepUp}>${initialNeedsStepUp && !stepUpBlocked ? 'Allow with passkey' : 'Allow'}</button>${
    requiresStepUp && view.signInAgainHref !== undefined
      ? `
<a class="button" data-step-up-blocked="${bothActions}" id="consent-sign-in-again" href="${escapeHtml(view.signInAgainHref)}"${stepUpBlocked ? '' : ' hidden'}>Sign in again to allow</a>`
      : ''
  }`;
  const orgsWithServiceAccounts =
    view.allowServiceAccount && picker !== undefined
      ? picker.organizations.filter(
          organization =>
            organization.serviceAccounts !== undefined && organization.serviceAccounts.length > 0
        )
      : [];
  const hasAnyManageableOrg =
    view.allowServiceAccount &&
    picker !== undefined &&
    picker.organizations.some(organization => organization.canManageServiceAccounts === true);
  const serviceAccountOptions = orgsWithServiceAccounts
    .map(organization => {
      const label = organization.name.length > 0 ? organization.name : organization.id;
      const items = (organization.serviceAccounts ?? [])
        .map(account => {
          const isSelected = view.serviceAccountId === account.kiloUserId;
          return `<option value="${escapeHtml(account.kiloUserId)}"${isSelected ? ' selected' : ''}>${escapeHtml(account.name)} (${escapeHtml(account.kiloUserId)})</option>`;
        })
        .join('');
      return `<optgroup label="${escapeHtml(label)}" data-org-id="${escapeHtml(organization.id)}">${items}</optgroup>`;
    })
    .join('');
  const createOption = hasAnyManageableOrg
    ? `<option value="${SERVICE_ACCOUNT_CREATE_VALUE}"${view.serviceAccountId === SERVICE_ACCOUNT_CREATE_VALUE ? ' selected' : ''}>+ Create new Service Account…</option>`
    : '';
  const showNewNameInitially = view.serviceAccountId === SERVICE_ACCOUNT_CREATE_VALUE;
  const serviceAccountField =
    view.allowServiceAccount && (orgsWithServiceAccounts.length > 0 || hasAnyManageableOrg)
      ? `<fieldset id="consent-service-account-fieldset" class="picker">
<legend>Act as Organization Service Account (optional)</legend>
<div class="field">
<label for="consent-service-account">Account</label>
<div class="select-wrap"><select id="consent-service-account" name="service_account_id" aria-describedby="consent-service-account-hint"${requiresStepUp ? ' data-session-stale="true"' : ''}>
<option value="">My own account</option>${serviceAccountOptions}${createOption}
</select></div>
</div>
${
  hasAnyManageableOrg
    ? `<div id="consent-new-service-account-row"${showNewNameInitially ? '' : ' hidden'}>
<label for="consent-new-service-account-name">New Service Account name</label>
<input id="consent-new-service-account-name" name="new_service_account_name" type="text" maxlength="100" autocomplete="off" placeholder="e.g. Agency Automation Bot"${view.newServiceAccountName ? ` value="${escapeHtml(view.newServiceAccountName)}"` : ''}${showNewNameInitially ? ' required' : ''} />
</div>`
    : ''
}
<p class="hint" id="consent-service-account-hint">Org owners/admins: select an active Service Account or create a new one inline to connect this app as an org bot instead of your personal account.</p>
</fieldset>`
      : '';
  const formBody = noEligibleOrganization
    ? `${confirmationField(view.confirmation)}<div class="actions">
<button type="submit" class="button-outline" name="decision" value="deny" id="consent-deny" formnovalidate>Deny</button>
</div>`
    : `${confirmationField(view.confirmation)}${view.picker === undefined ? '' : organizationPicker(view.picker, undefined, PERSONAL_ORG_VALUE, { required: requiresStepUp, consentedOrgs: view.consentedOrgs })}${serviceAccountField}${consentBoxes(view.lines, view.checkedScopes)}
<div class="actions">
${allowAction}
<button type="submit" class="button-outline" name="decision" value="deny" id="consent-deny" formnovalidate>Deny</button>
</div>`;
  const intro = isDynamicThirdPartyClientId(view.clientId)
    ? `<p><strong>${escapeHtml(view.clientName)}</strong> is an unverified local app registered without domain verification. Only allow it if you just started sign-in on this device.</p>`
    : `<p><strong>${escapeHtml(view.clientName)}</strong> asks for access to your Kilo account. Only allow apps you trust.</p>`;
  const response = render(
    `Allow ${view.clientName}?`,
    'consent',
    `${warning}${noEligibleOrganization ? '' : notices[view.state]}${signedInAs}${intro}
<dl class="details">
<dt>App</dt><dd>${escapeHtml(view.clientName)}</dd>
${thirdPartyClientDetails(view.clientId)}${org}
<dt>Returns to</dt><dd><code>${escapeHtml(view.redirectUri)}</code></dd>${requestedAccess}${requestedDetails}
</dl>
<form method="post"${view.formAction === undefined ? '' : ` action="${escapeHtml(view.formAction)}"`} id="consent-form" data-session-id="${escapeHtml(view.sessionId)}">
${formBody}
</form>`,
    view.state === 'ask' ? 200 : view.state === 'untick' ? 400 : 403,
    {
      rpId: view.rpId,
      unavailable:
        'This browser cannot use your passkey on this page, and allowing an app needs one when you signed in more than 10 minutes ago. Sign in again, then allow the app.',
    },
    false,
    null,
    // A blocked step-up needs no JavaScript: its action is a plain sign-in link.
    !noEligibleOrganization && initialNeedsStepUp && !stepUpBlocked
      ? 'Allowing this app needs a passkey check, which needs JavaScript.'
      : null
  );
  response.headers.set(
    'Content-Security-Policy',
    contentSecurityPolicy(formActionFor(view.redirectUri), view.rpId)
  );
  return response;
}

/** One app on the apps page. */
export type AppListing = {
  consentId: string;
  clientName: string;
  clientId: string;
  lines: readonly string[];
  orgId: string | null;
  grantedAt: Date;
};

/**
 * The apps page (design 5.9): every third-party app that holds a consent of the signed-in account,
 * each with a Withdraw button. Withdrawing posts the consent id to the same path from this origin.
 */
export function appsPage(
  apps: readonly AppListing[],
  message: string | null,
  status = 200,
  account?: { accountId: string; primaryEmail: string },
  actionPath: string = UTS_APPS_PAGE_PATH,
  nextPath: string | null = null
): Response {
  const notice =
    message === null ? '' : `<p class="notice" role="status">${escapeHtml(message)}</p>\n`;
  const identity =
    account === undefined
      ? ''
      : `<div class="account">
<p>Signed in as <strong>${escapeHtml(account.primaryEmail)}</strong></p>
</div>
`;
  const expected =
    account === undefined
      ? ''
      : `<input type="hidden" name="expected_account" value="${escapeHtml(account.accountId)}">\n`;
  const items = apps
    .map((app, index) => {
      const unverified = isDynamicThirdPartyClientId(app.clientId) ? ' (unverified local app)' : '';
      const org =
        app.orgId === null ? '' : ` for organization <code>${escapeHtml(app.orgId)}</code>`;
      const lines = app.lines.map(line => `<li>${escapeHtml(line)}</li>`).join('');
      return `<li>
<p><strong>${escapeHtml(app.clientName)}</strong>${unverified}${org}, allowed ${escapeHtml(app.grantedAt.toISOString())}</p>
<p><code>${escapeHtml(app.clientId)}</code></p>
<ul>${lines}</ul>
<form method="post" action="${escapeHtml(actionPath)}" id="withdraw-${index}">
<input type="hidden" name="consent_id" value="${escapeHtml(app.consentId)}">
${expected}<button type="submit">Withdraw access</button>
</form>
</li>`;
    })
    .join('\n');
  const older =
    nextPath === null ? '' : `\n<p><a href="${escapeHtml(nextPath)}">Older apps</a></p>`;
  const body =
    apps.length === 0
      ? '<p>No app has access to your Kilo account.</p>'
      : `<p>These apps can act for you within the access you allowed. Withdrawing ends their access within a minute.</p>
<ul class="app-list" role="list">
${items}
</ul>${older}`;
  return page('Apps with access', 'apps', `${notice}${identity}${body}`, status);
}
