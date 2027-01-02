import { EMAIL_VERIFICATION_CODE_PATTERN } from '@kilocode/app-shared/auth';
import {
  UTS_AUTHORIZE_PATH,
  UTS_EMAIL_CODE_PATH,
  UTS_EMAIL_LINK_PATH,
  UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_EMAIL_START_PATH,
  UTS_SIGNED_IN_PATH,
  UTS_SIGNIN_CHOICE_PARAM,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { clientGeoContext } from '@kilocode/worker-utils/client-geo';
import { RETRY_AFTER_SECONDS, classifyFailure } from '../../oauth/errors';
import { jsonResponse } from '../../responses';
import { isRandomCredential, randomCredential, sha256 } from '../../token/credentials';
import {
  type SignInMethods,
  flowBinder,
  logSignInOutcome,
  lazyImportRefusal,
  logStepUp,
  offeredStepUpProviders,
  provedSignupJa4,
  readForm,
  refusalPage,
  returnPathOf,
  signedInRedirect,
  signUpRedirect,
  completedReturnPath,
  rateLimitedPage,
  upstreamFailurePage,
} from '../flows';
import {
  EMAIL_RECOVERY_CODE_PATH,
  EMAIL_RECOVERY_FIELD,
  EMAIL_RECOVERY_START_PATH,
  EMAIL_ROUTE,
  EMAIL_ROUTE_FIELD,
  appSignInHref,
  continuePage,
  emailCheckPage,
  emailLinkLandingPage,
  escapeHtml,
  existingMethodsPage,
  messagePage,
  page,
  ssoChoicePage,
  unavailablePage,
} from '../pages';
import { lastMethodCookie } from '../last-method';
import { replacedSession, sessionCookie } from '../session';
import { logMisconfigured, recipientAllowed } from '../providers/config';
import { requestNetwork } from '../network';
import { isSameOriginPost } from '../requests';
import { anonymousWriteRetryAfter } from '../limits';
import { clientReturnOrigin } from '../form-action';
import { cookies } from '../cookies';
import {
  deviceFlowCookieCode,
  deviceFlowOf,
  emailReturnPath,
  openReturnPath,
  plainReturnPath,
} from '../device/continuation';
import { mailAddress, maskedAddress } from './address';
import { EMAIL_CODE_DIGITS, emailHashes, emailHashOf, newCode } from './codes';
import { sendSignInEmail } from './delivery';
import { issueMailboxProof, openMailboxRecovery, readMailboxRecovery } from './recovery';
import type { RedeemedEmail, ResolvedEmailSignIn } from '../providers/store';
import { TURNSTILE_RESPONSE_FIELD } from './turnstile';
import { startSso } from '../sso/routes';

/**
 * Email sign-in (design 5.1, 5.3): one email carries a link and, unless codes are stopped for the
 * address, a six-digit code; both live 10 minutes.
 *
 * * `POST /signin/email/start` (the sign-in page's one address form) first counts one lookup in
 *   its own window and asks the authority port how the address's domain takes SSO
 *   (`ssoDispatchOf`) while SSO is on; a failed lookup answers 503 so the user can retry. A domain
 *   whose org requires SSO starts SSO at once; a domain whose org does not require it gets the
 *   email sign-in, and an `optional` org offers the choice between the two (`ssoChoicePage`,
 *   src/signin/pages.ts): the page has no separate SSO form beside the email sign-in, and an
 *   email-only account, or one whose identity provider is down, must keep a way in. Choosing the
 *   email posts this route with `route=email`, which skips the lookup and keeps every check of the
 *   email branch below. The lookup counts in its own window, so the start it leads to keeps its
 *   own slot. SSO sends nothing and so needs no Turnstile check. Any other address gets the email:
 *   the start counts one write in the shared window, stores the email's hashes in one statement,
 *   then hands the message to the mail port, and shows the code entry. An address of a domain
 *   whose org requires SSO but has no usable connection is refused (`sso_required`). It takes only
 *   a plain addr-spec (`mailAddress`), so one mailbox has one spelling and one set of limits. With
 *   the Mailgun sender it first refuses a request whose Turnstile token does not pass, then an
 *   address the environment's recipient rule does not allow, so nothing is stored or sent for them,
 *   and nobody learns the allow-list without passing Turnstile.
 * * `POST /signin/email/code` checks the newest code sent to the address. The fifth wrong entry
 *   exhausts the code; the email's link still works, so wrong entries by someone else cannot lock
 *   the address's owner out (design 5.3). A client network (IPv4 /24, IPv6 /48) may enter 30
 *   wrong codes an hour over all addresses, a miss included (`network_limited` past that), so one
 *   network cannot guess or probe across many addresses. Only the browser that started the email
 *   (its binder cookie) follows the start's stored return path and learns the entries left; a
 *   code typed anywhere else returns to the submitting form's own path.
 * * The emailed link is `GET /signin/email/link#t=<token>`. The token sits in the fragment, which
 *   the browser never sends, so no request URL, log or `Referer` holds it. The landing page reads
 *   nothing from the store; its script (src/signin/script.ts) drops the fragment from the address
 *   bar and posts the token with `step=review`, which shows the confirmation page. A mail scanner
 *   that opens the link, even one that runs the script, changes nothing: only the confirmation
 *   page's own POST (`step=confirm`) consumes the link. A link from before the fragment form
 *   (`?token=`) is answered as expired, without the token and without a store call: links live
 *   10 minutes, the same email carries the code, and no route takes a link token from a URL.
 * * From the device page's sign-in, the start also takes the tab's device code (`device_code`, a
 *   body field) and stores it sealed in the email's return path; the code or the link opens it in
 *   the browser that finishes the sign-in (src/signin/device/continuation.ts), so a link opened in
 *   another tab or browser returns to a filled device page. Every stored return path is opened
 *   or stripped before a page or redirect uses it.
 *
 * The address and the code are stored only as HMAC-SHA-256 values under `SIGNIN_EMAIL_HASH_KEY`
 * (a code has a million values, so a plain hash would fall to a table), and the link token as its
 * SHA-256. Every form post must come from the issuer's own pages (`Origin`), so another site
 * cannot sign a visitor into an account it chose.
 */

const EMAIL_COOKIE_PREFIX = '__Host-uts_email_';

/** The binder cookie of one sign-in email, named after its link hash, like a flow's. */
function emailCookieName(linkHash: Uint8Array): string {
  const hex = [...linkHash.slice(0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${EMAIL_COOKIE_PREFIX}${hex}`;
}

/** The most email binders a code entry hashes: one per start this browser made in 10 minutes. */
const MAX_EMAIL_BINDERS = 10;

/**
 * The SHA-256 of each email binder cookie the request carries, newest last: the starts this
 * browser made. A code entry follows a start's stored return path only with that start's binder.
 */
async function emailBinderHashes(request: Request): Promise<Uint8Array[]> {
  const binders = [];
  for (const [name, value] of cookies(request.headers.get('Cookie'))) {
    if (name.startsWith(EMAIL_COOKIE_PREFIX) && isRandomCredential(value)) binders.push(value);
  }
  return await Promise.all(binders.slice(-MAX_EMAIL_BINDERS).map(binder => sha256(binder)));
}

const EMAIL_COOKIE_MAX_AGE_SECONDS = UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS;
/** The challenge lifetime in the minutes the message text names. */
const EMAIL_CHALLENGE_MINUTES = UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS / 60;

/**
 * The code entry. The code's POST redirects to the sign-in's `returnTo`, so the page's
 * `form-action` names that request's `clientOrigin` (`clientReturnOrigin`) beside `'self'`.
 * The validated `returnTo` rides back in the form, so a re-render after a wrong or malformed
 * code keeps both that origin and the plain return path as its way back.
 */
export function codeEntryPage(
  email: string,
  withCode: boolean,
  clientOrigin: string | null,
  message: string | null,
  status = 200,
  nextHref: string | null = null,
  returnTo: string | null = null,
  recovery?: { deadline?: Date }
) {
  const address = maskedAddress(email);
  const duration =
    recovery?.deadline === undefined
      ? `for ${EMAIL_CHALLENGE_MINUTES} minutes`
      : `in this browser until ${recovery.deadline.toISOString().slice(11, 19)} UTC`;
  const intro =
    recovery !== undefined && recovery.deadline === undefined
      ? 'Enter the code from your email.'
      : withCode
        ? `We sent a sign-in link and a six-digit code to ${address}. Open the link, or enter the code here. Both work ${duration}.`
        : `We sent a sign-in link to ${address}. It works ${duration}.`;
  const form = withCode
    ? `<form method="post" action="${recovery === undefined ? UTS_EMAIL_CODE_PATH : EMAIL_RECOVERY_CODE_PATH}" id="email-code-form">
<input type="hidden" name="email" value="${escapeHtml(email)}">
${returnTo === null ? '' : `<input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">\n`}<div class="field">
<label for="email-code" id="email-code-label">Code</label>
<input id="email-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[\\s\\-]*(?:[0-9][\\s\\-]*){${EMAIL_CODE_DIGITS}}" maxlength="${EMAIL_CODE_DIGITS * 2}" required${message === null ? '' : ' aria-invalid="true" aria-describedby="email-code-error"'}>
<div class="code-slots code-slots-6" id="email-code-slots" role="group" aria-labelledby="email-code-label" hidden>${Array.from(
        { length: EMAIL_CODE_DIGITS },
        (_, index) =>
          `<input class="code-slot" id="email-code-${index + 1}" type="text" inputmode="numeric" autocomplete="${index === 0 ? 'one-time-code' : 'off'}" aria-label="Code digit ${index + 1} of ${EMAIL_CODE_DIGITS}"${message === null ? '' : ' aria-invalid="true" aria-describedby="email-code-error"'}>`
      )
        .slice(0, 3)
        .join('\n')}\n<span class="code-dash" aria-hidden="true">-</span>\n${Array.from(
        { length: EMAIL_CODE_DIGITS },
        (_, index) =>
          `<input class="code-slot" id="email-code-${index + 1}" type="text" inputmode="numeric" autocomplete="${index === 0 ? 'one-time-code' : 'off'}" aria-label="Code digit ${index + 1} of ${EMAIL_CODE_DIGITS}"${message === null ? '' : ' aria-invalid="true" aria-describedby="email-code-error"'}>`
      )
        .slice(3)
        .join('\n')}</div>
</div>
<button type="submit">Sign in</button>
</form>`
    : '';
  const note =
    message === null
      ? ''
      : `<p id="email-code-error" class="notice notice-error" role="alert">${escapeHtml(message)}</p>\n`;
  const next =
    nextHref === null
      ? ''
      : `\n<p><a href="${escapeHtml(nextHref)}" class="back-link">Use another email or sign-in method</a></p>`;
  return page(
    'Check your email',
    'email-code',
    `${note}<p>${escapeHtml(intro)}</p>\n${form}${next}`,
    status,
    clientOrigin
  );
}

/**
 * The answer to a link with its token in the query, the form before the fragment. It shows no
 * token, and `no-referrer` keeps the page's URL out of the `Referer` of its script request.
 */
function queryLinkPage(nextHref: string | null = null): Response {
  const response = messagePage(
    'Sign in to Kilo',
    'This link has expired. Request a new link.',
    400,
    nextHref
  );
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

/**
 * The link's confirmation page, for a browser other than the one that asked for the email: it
 * names the account's address, says so, and its button confirms that, because a link someone
 * else asked for would sign the reader into that person's account. Its POST redirects to the
 * email's `returnTo`, whose `clientOrigin` the page's `form-action` names beside `'self'`.
 * The token travels in the form body only.
 */
export function linkConfirmPage(
  token: string,
  email: string,
  clientOrigin: string | null
): Response {
  const address = escapeHtml(maskedAddress(email));
  const text = `<p class="notice notice-warning">This sign-in link was requested in another browser. Sign in as ${address} only if you asked for it yourself; if you did not, close this page.</p>`;
  return page(
    'Sign in to Kilo',
    'email-link',
    `${text}
<form method="post" action="${UTS_EMAIL_LINK_PATH}" id="email-link-form">
<input type="hidden" name="step" value="confirm">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<input type="hidden" name="other_browser" value="confirmed">
<button type="submit">Sign in as ${address}</button>
</form>`,
    200,
    clientOrigin
  );
}

/** The link form's step: `review` from the landing page, `confirm` from the confirmation page. */
const LinkStepSchema = z.enum(['review', 'confirm']);

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/** A retryable review failure left the link unconsumed, so the same POST can retry it. */
function linkReviewRetryPage(
  token: string,
  environment: Parameters<typeof appSignInHref>[0]
): Response {
  const response = page(
    'Sign in to Kilo',
    'message',
    `<p class="notice notice-error" role="alert">Sign-in is not available right now. Try again in a moment.</p>
<form method="post" action="${UTS_EMAIL_LINK_PATH}" id="email-link-retry-form">
<input type="hidden" name="step" value="review">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit">Try again</button>
</form>
<p><a href="${escapeHtml(appSignInHref(environment))}" class="back-link">Start sign-in again</a></p>`,
    503
  );
  response.headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return response;
}

export async function handleEmailRequest(
  request: Request,
  pathname: string,
  methods: SignInMethods
): Promise<Response | null> {
  const recoveryStart = pathname === EMAIL_RECOVERY_START_PATH;
  const recoveryCode = pathname === EMAIL_RECOVERY_CODE_PATH;
  if (
    !recoveryStart &&
    !recoveryCode &&
    pathname !== UTS_EMAIL_START_PATH &&
    pathname !== UTS_EMAIL_CODE_PATH &&
    pathname !== UTS_EMAIL_LINK_PATH
  ) {
    return null;
  }
  const setting = methods.email;
  if (setting.status === 'off') return null;
  if (setting.status === 'unavailable')
    return unavailablePage(true, null, null, appSignInHref(methods.config.environment));
  if (setting.status === 'misconfigured') {
    logMisconfigured('email', setting.missing);
    return messagePage(
      'Sign in to Kilo',
      'Email sign-in is not available.',
      500,
      appSignInHref(methods.config.environment)
    );
  }
  const { hashKey, delivery } = setting;
  const { environment, endpoints } = methods.config;

  if (pathname === UTS_EMAIL_LINK_PATH && request.method === 'GET') {
    return new URL(request.url).searchParams.has('token')
      ? queryLinkPage(appSignInHref(environment))
      : emailLinkLandingPage(appSignInHref(environment));
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (!isSameOriginPost(request)) return jsonResponse({ error: 'forbidden_origin' }, 403);
  const form = await readForm(request);
  if (form === null) return jsonResponse({ error: 'invalid_request' }, 400);
  const network = requestNetwork(request);

  if (recoveryStart || pathname === UTS_EMAIL_START_PATH) {
    const returnTo = returnPathOf(form.get('return_to'));
    const restartPath = returnTo === UTS_SIGNED_IN_PATH ? appSignInHref(environment) : returnTo;
    if (recoveryStart !== form.has(EMAIL_RECOVERY_FIELD))
      return jsonResponse({ error: 'invalid_request' }, 400);
    const recovery = await readMailboxRecovery(
      request,
      form.getAll(EMAIL_RECOVERY_FIELD),
      hashKey,
      returnTo
    );
    if (recovery.kind === 'invalid' || (recovery.kind === 'bound' && methods.resolve === undefined))
      return restartRecovery(restartPath);
    const email = mailAddress(form.get('email'));
    if (email === null) {
      return messagePage('Sign in to Kilo', 'Enter a valid email address.', 400, returnTo);
    }
    const sso = methods.settings.sso;
    // The email route (the check step and the recovery form) has decided already: no lookup.
    if (
      recovery.kind === 'ordinary' &&
      sso.status === 'on' &&
      form.get(EMAIL_ROUTE_FIELD) !== EMAIL_ROUTE
    ) {
      if (methods.ssoDispatchOf === undefined) return unavailablePage(true, returnTo);
      // The lookup tells how the domain takes SSO, so every lookup, hit or miss, counts in the
      // lookup window first: its own window, so the start it may lead to still has its own slot.
      const ssoRetryAfter = anonymousWriteRetryAfter(network.clientIp, 'sso_domain_lookup');
      if (ssoRetryAfter !== null) return rateLimitedPage(ssoRetryAfter, returnTo);
      let dispatch;
      try {
        dispatch = await methods.ssoDispatchOf(email.split('@')[1]);
      } catch (error) {
        return unavailablePage(classifyFailure(error, 'sso_lookup') === 'retryable', returnTo);
      }
      if (dispatch === 'unavailable') return unavailablePage(true, returnTo);
      // An org that enforces SSO optionally keeps the email beside it, so an account that signs in
      // with its email only (or whose identity provider is down) is not pushed at WorkOS with no
      // way back; the email form there still passes every check of this branch.
      if (dispatch === 'optional') {
        return ssoChoicePage({ email, returnTo, deviceCode: form.get('device_code') });
      }
      if (dispatch === 'sso') {
        return await startSso(request, methods, sso, form, email, returnTo);
      }
    }
    const checkPage = (siteKey: string, refused: boolean) =>
      emailCheckPage({
        email,
        returnTo,
        deviceCode: form.get('device_code'),
        siteKey,
        refused,
        ...(recovery.kind === 'bound' ? { mailboxRecovery: recovery.selector } : {}),
      });
    const token = form.get(TURNSTILE_RESPONSE_FIELD);
    // No token (the widget had not finished, failed or never loaded): the check step, which
    // stores and sends nothing, so it counts no write.
    if (delivery.kind === 'mailgun' && !token) return checkPage(delivery.siteKey, false);
    // The start stores an email row and sends mail before anyone is signed in.
    const retryAfter = anonymousWriteRetryAfter(network.clientIp, 'email_sign_in_start');
    if (retryAfter !== null) return rateLimitedPage(retryAfter, returnTo);
    if (delivery.kind === 'mailgun') {
      const checked = await delivery.turnstile(
        token,
        network.clientIp,
        undefined,
        await clientGeoContext(request, { hashKey: methods.clientGeoHashKey })
      );
      if (checked === 'refused') return checkPage(delivery.siteKey, true);
      if (checked === 'retryable') return upstreamFailurePage(true, returnTo);
      if (checked === 'misconfigured') {
        logMisconfigured('email', ['UTS_TURNSTILE_SECRET_KEY']);
        return messagePage('Sign in to Kilo', 'Email sign-in is not available.', 500, returnTo);
      }
      if (!recipientAllowed(delivery.recipients, email)) {
        console.error(JSON.stringify({ event: 'uts.signin.mail_recipient_refused', environment }));
        return refusalPage('recipient_not_allowed', returnTo);
      }
    }
    const linkToken = randomCredential();
    const linkHash = await sha256(linkToken);
    const binder = randomCredential();
    const code = newCode();
    const { emailHash, codeHash, sendLimitHash } = await emailHashes(hashKey, email, code);
    let stored;
    // Only the device page's sign-in returns with the tab's code. The stored target keeps the
    // sign-in hint: a failure page's way back shows the hinted form again, and only a completed
    // sign-in drops it (`completedReturnPath` on the `signed_in` redirect).
    const flow = deviceFlowOf(returnTo);
    const deviceCode =
      flow === null ? form.get('device_code') : deviceFlowCookieCode(request, flow);
    const storedReturnTo = await emailReturnPath(hashKey, returnTo, deviceCode);
    try {
      stored = await methods.store(async store =>
        store.startEmail({
          environment,
          email,
          emailHash,
          sendLimitHash,
          linkHash,
          codeHash,
          binderHash: await sha256(binder),
          returnTo: storedReturnTo,
          clientIp: network.clientIp,
          turnstilePassed: delivery.kind === 'mailgun',
          ...(recovery.kind === 'bound' ? { recovery: recovery.transfer } : {}),
        })
      );
    } catch (error) {
      return unavailablePage(classifyFailure(error, 'email_start') === 'retryable', returnTo);
    }
    if (stored.outcome === 'rate_limited') {
      await logSignInOutcome(request, 'email', null, stored.outcome, methods.clientGeoHashKey);
      return rateLimitedPage(stored.retryAfterSeconds, returnTo);
    }
    if (stored.outcome === 'invalid_recovery') return restartRecovery(restartPath);
    if (stored.outcome !== 'stored') {
      await logSignInOutcome(request, 'email', null, stored.outcome, methods.clientGeoHashKey);
      return refusalPage(stored.outcome, returnTo);
    }
    const sent = await sendSignInEmail(
      methods.store,
      delivery.mailer,
      stored,
      {
        issuer: endpoints.issuer,
        email,
        emailHash,
        sendLimitHash,
        linkToken,
        code,
        ...(recovery.kind === 'bound' ? { recovery: true } : {}),
      },
      methods.background
    );
    if (sent !== 'sent') {
      console.error(
        JSON.stringify({
          event: 'uts.signin.mail_failed',
          result: sent.outcome,
          ...(sent.reason === undefined ? {} : { reason: sent.reason }),
        })
      );
      if (recovery.kind === 'ordinary')
        return upstreamFailurePage(sent.outcome === 'retryable', plainReturnPath(returnTo));
      const failed = restartRecovery(restartPath, sent.outcome === 'retryable' ? 503 : 502);
      failed.headers.append('Set-Cookie', recovery.clearCookie);
      return failed;
    }
    const plainReturn = plainReturnPath(returnTo);
    const response = codeEntryPage(
      email,
      stored.withCode,
      clientReturnOrigin(returnTo, environment),
      null,
      200,
      changeMethodHref(plainReturn),
      plainReturn,
      recovery.kind === 'bound' ? { deadline: stored.expiresAt } : undefined
    );
    if (recovery.kind === 'bound') response.headers.append('Set-Cookie', recovery.clearCookie);
    // Ties the email to this browser: its link signs in here without the other-browser warning.
    response.headers.append(
      'Set-Cookie',
      `${emailCookieName(linkHash)}=${binder}; Path=/; Max-Age=${EMAIL_COOKIE_MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=Lax`
    );
    return response;
  }

  if (recoveryCode || pathname === UTS_EMAIL_CODE_PATH) {
    // Every entry reaches the primary and can compare a guess: the entry window bounds it per
    // writer, before the network's durable hourly cap the statement charges.
    const entryRetryAfter = anonymousWriteRetryAfter(network.clientIp, 'email_code_entry');
    if (entryRetryAfter !== null)
      return rateLimitedPage(entryRetryAfter, null, null, appSignInHref(environment));
    const sessionToken = randomCredential();
    const session = {
      environment,
      network,
      sessionTokenHash: await sha256(sessionToken),
      ...(await replacedSession(request)),
    };
    const email = mailAddress(form.get('email'));
    // Pasted codes arrive with the spaces or hyphens people copy them with; strip both.
    const code = form.get('code')?.replace(/[\s-]+/g, '') ?? '';
    if (email === null) {
      return messagePage(
        'Sign in to Kilo',
        'Enter the six-digit code from the email.',
        400,
        appSignInHref(environment)
      );
    }
    if (!EMAIL_VERIFICATION_CODE_PATTERN.test(code)) {
      // A malformed code keeps the user on this screen to fix it, not back at a fresh sign-in:
      // the form's validated return path keeps its client origin and its way back.
      const returnTo = returnPathOf(form.get('return_to'));
      const plainReturn = plainReturnPath(returnTo);
      const binderHashes = recoveryCode ? await emailBinderHashes(request) : [];
      let recoveryDeadline: Date | undefined;
      if (binderHashes.length > 0) {
        try {
          const emailHash = await emailHashOf(hashKey, email);
          recoveryDeadline = await methods.store(store =>
            store.readRecoveryDeadline({ emailHash, binderHashes })
          );
        } catch (error) {
          return unavailablePage(
            classifyFailure(error, 'email_code_deadline') === 'retryable',
            plainReturn
          );
        }
      }
      return codeEntryPage(
        email,
        true,
        clientReturnOrigin(returnTo, environment),
        'Enter the six-digit code from the email.',
        400,
        changeMethodHref(plainReturn),
        plainReturn,
        recoveryCode ? { deadline: recoveryDeadline } : undefined
      );
    }
    const rawFormReturn = form.get('return_to');
    const formReturn =
      rawFormReturn === null || rawFormReturn === ''
        ? null
        : plainReturnPath(returnPathOf(rawFormReturn));
    const { emailHash, sendLimitHash, codeHash } = await emailHashes(hashKey, email, code);
    const binderHashes = await emailBinderHashes(request);
    let result;
    try {
      result = await methods.store(store =>
        store.verifyEmailCode({
          ...session,
          emailHash,
          sendLimitHash,
          codeHash,
          binderHashes,
          purpose: recoveryCode ? 'mailbox_recovery' : 'sign_in',
          // A code typed in a browser that did not start its email returns to this form's own
          // path: the start's stored path may name another browser's authorization request.
          unboundReturnTo: formReturn ?? UTS_SIGNED_IN_PATH,
          ...(methods.resolve === undefined ? {} : { redeemOnly: true, deferConsume: true }),
        })
      );
    } catch (error) {
      return unavailablePage(
        classifyFailure(error, 'email_code') === 'retryable',
        null,
        null,
        appSignInHref(environment)
      );
    }
    if (result.outcome === 'redeemed_email') {
      const resolved = await completeRedeemedEmail(request, methods, result, 'email_code', session);
      if (resolved instanceof Response) return resolved;
      result = resolved;
    }
    if (result.outcome === 'signed_in') {
      const back = await openReturnPath(hashKey, result.returnTo);
      // The sign-in is complete, so the hinted request is spent: the old browser session's
      // confirmation must not follow this redirect.
      const completed = completedReturnPath(back.returnTo);
      const targetOrigin = clientReturnOrigin(completed, environment);
      // If the page's form-action did not name this cross-origin web return (e.g. a pre-deploy
      // form without `return_to` after a typo), break the form-action redirect chain with the
      // same CSP-safe continue page used for magic-link review.
      if (targetOrigin !== null && clientReturnOrigin(formReturn, environment) !== targetOrigin) {
        const response = continuePage('Signing you in.', completed);
        response.headers.append('Set-Cookie', sessionCookie(sessionToken));
        response.headers.append('Set-Cookie', lastMethodCookie('email'));
        for (const cookie of back.cookies) response.headers.append('Set-Cookie', cookie);
        return response;
      }
      return signedInRedirect(sessionToken, completed, 'email', back.cookies);
    }
    if (result.outcome === 'account_missing')
      return refusalPage('link_required', plainReturnPath(result.returnTo));
    await logSignInOutcome(request, 'email_code', null, result.outcome, methods.clientGeoHashKey);
    if (result.outcome === 'invalid_code') {
      // A deferred proof consumed concurrently or expired before settlement has no attempt
      // count left to share: answer like an unbound miss.
      if (!hasInvalidCodeAttempts(result)) {
        return codeEntryPage(
          email,
          true,
          clientReturnOrigin(formReturn, environment),
          'That code is not right. If no code is waiting, request a new email.',
          400,
          formReturn === null ? null : changeMethodHref(formReturn),
          formReturn,
          recoveryCode ? {} : undefined
        );
      }
      // Use only the submitting form's own validated return path on a wrong guess so a bad code
      // can never leak another browser's stored OAuth authorization URL or state. Only the
      // browser that started the email learns its tries left: a miss and any other browser's
      // wrong guess read the same, so nobody can poll whether a sign-in is pending.
      return codeEntryPage(
        email,
        true,
        clientReturnOrigin(formReturn, environment),
        result.bound
          ? `That code is not right. ${result.entriesLeft} tries left.`
          : 'That code is not right. If no code is waiting, request a new email.',
        400,
        formReturn === null ? null : changeMethodHref(formReturn),
        formReturn,
        recoveryCode ? { deadline: result.bound ? result.recoveryDeadline : undefined } : undefined
      );
    }
    if (result.outcome === 'invalid_link')
      return refusalPage('invalid_link', null, null, appSignInHref(environment));
    // A caller without the start's binder reads a stopped or locked code exactly like an
    // unbound wrong guess: neither outcome may tell it a sign-in is pending for the address.
    if (
      (result.outcome === 'codes_stopped' || result.outcome === 'code_locked') &&
      result.bound === false
    ) {
      return codeEntryPage(
        email,
        true,
        clientReturnOrigin(formReturn, environment),
        'That code is not right. If no code is waiting, request a new email.',
        400,
        formReturn === null ? null : changeMethodHref(formReturn),
        formReturn,
        recoveryCode ? {} : undefined
      );
    }
    if (result.outcome === 'codes_stopped')
      return refusalPage('codes_stopped', null, null, appSignInHref(environment));
    if (result.outcome === 'network_limited')
      return refusalPage('network_limited', null, null, appSignInHref(environment));
    if (result.outcome === 'code_locked') {
      // Exhausting attempts never proved mailbox ownership, so never echo the stored return path.
      return refusalPage('code_locked', formReturn, null, appSignInHref(environment));
    }
    return refusalPage(
      result.outcome,
      plainReturnPath(result.returnTo),
      null,
      appSignInHref(environment)
    );
  }

  // A link post reads the primary for any well-formed token: it counts in the entry window too.
  const linkRetryAfter = anonymousWriteRetryAfter(network.clientIp, 'email_code_entry');
  if (linkRetryAfter !== null)
    return rateLimitedPage(linkRetryAfter, null, null, appSignInHref(environment));
  const step = LinkStepSchema.safeParse(form.get('step'));
  const token = form.get('token');
  if (!step.success || token === null || !isRandomCredential(token)) {
    return refusalPage('invalid_link', null, null, appSignInHref(environment));
  }
  const linkHash = await sha256(token);
  const binder = flowBinder(request, emailCookieName(linkHash));
  const reviewing = step.data === 'review';
  // A review from the browser that asked for this email already proved it holds the binder
  // cookie (and the POST above proved same-origin): complete the sign-in in one store operation
  // instead of reading the link and then opening a second one to consume it. Without a binder
  // the review stays read-only, so another browser sees the confirmation warning first.
  if (reviewing && binder === null) {
    let read;
    try {
      read = await methods.store(store => store.readEmailLink(linkHash));
    } catch (error) {
      if (classifyFailure(error, 'email_link_page') === 'retryable')
        return linkReviewRetryPage(token, environment);
      return unavailablePage(false, null, null, appSignInHref(environment));
    }
    if (read === null) return refusalPage('invalid_link', null, null, appSignInHref(environment));
    if (read.recovery) return restartRecovery(appSignInHref(environment));
    return linkConfirmPage(
      token,
      read.email,
      clientReturnOrigin(plainReturnPath(read.returnTo), environment)
    );
  }
  const binderHash = binder === null ? null : await sha256(binder);
  const sessionToken = randomCredential();
  const session = {
    environment,
    network,
    sessionTokenHash: await sha256(sessionToken),
    ...(await replacedSession(request)),
  };
  let result;
  try {
    result = await methods.store(store =>
      store.completeEmailLink({
        ...session,
        linkHash,
        binderHash,
        otherBrowser: reviewing ? false : form.get('other_browser') === 'confirmed',
        ...(methods.resolve === undefined ? {} : { redeemOnly: true, deferConsume: true }),
      })
    );
  } catch (error) {
    const retryable = classifyFailure(error, 'email_link') === 'retryable';
    // The review's transaction rolls back and leaves the link unconsumed, so the same POST can
    // retry it even though the landing script already stripped the token from the address bar.
    if (reviewing && retryable) return linkReviewRetryPage(token, environment);
    return unavailablePage(retryable, null, null, appSignInHref(environment));
  }
  if (result.outcome === 'redeemed_email') {
    const resolved = await completeRedeemedEmail(request, methods, result, 'email_link', session);
    if (resolved instanceof Response) {
      // A retryable settlement failure leaves the proof open: keep the binder cookie so the
      // same browser can retry it, and re-render the review form because the landing script
      // already stripped the fragment token from the address bar.
      if (resolved.status === 503) {
        if (reviewing) return linkReviewRetryPage(token, environment);
        return resolved;
      }
      resolved.headers.append(
        'Set-Cookie',
        `${emailCookieName(linkHash)}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
      );
      return resolved;
    }
    result = resolved;
  }
  if (result.outcome === 'signed_in') {
    const back = await openReturnPath(hashKey, result.returnTo);
    const completed = completedReturnPath(back.returnTo);
    const clearedBinder = `${emailCookieName(linkHash)}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
    // The review POST came from the landing page, whose `form-action` is `'self'` alone:
    // browsers enforce it on every redirect hop, so a 303 here would block a cross-origin
    // return (an authorization request that redirects on to the web app). The continue page
    // breaks the chain with a meta refresh that is not a form submission, carrying the exact
    // cookies the redirect would set. The confirmation page names its client origin in its own
    // `form-action`, so its POST keeps the redirect.
    if (step.data === 'review') {
      const response = continuePage('Signing you in.', completed);
      response.headers.append('Set-Cookie', sessionCookie(sessionToken));
      response.headers.append('Set-Cookie', lastMethodCookie('email'));
      response.headers.append('Set-Cookie', clearedBinder);
      for (const cookie of back.cookies) response.headers.append('Set-Cookie', cookie);
      return response;
    }
    return signedInRedirect(sessionToken, completed, 'email', [clearedBinder, ...back.cookies]);
  }
  if (result.outcome === 'account_missing') {
    const response = refusalPage('link_required', plainReturnPath(result.returnTo));
    response.headers.append(
      'Set-Cookie',
      `${emailCookieName(linkHash)}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
    );
    return response;
  }
  await logSignInOutcome(request, 'email_link', null, result.outcome, methods.clientGeoHashKey);
  if (result.outcome === 'invalid_code')
    return refusalPage('invalid_link', null, null, appSignInHref(environment));
  if (result.outcome === 'confirm_other_browser') {
    // Re-render the confirmation page here, where the user already is, instead of sending
    // them back to reopen the email. The completion outcome carries the locked row's address.
    return linkConfirmPage(
      token,
      result.email,
      clientReturnOrigin(plainReturnPath(result.returnTo), environment)
    );
  }
  if (reviewing && binderHash !== null && result.outcome === 'invalid_link') {
    // A recovery link is refused outside the browser that started it (`invalid_link` rather
    // than `confirm_other_browser`): restart recovery as the read-only review would.
    let read;
    try {
      read = await methods.store(store => store.readEmailLink(linkHash));
    } catch (error) {
      return unavailablePage(
        classifyFailure(error, 'email_link_page') === 'retryable',
        null,
        null,
        appSignInHref(environment)
      );
    }
    if (read?.recovery && !sameBytes(binderHash, read.binderHash))
      return restartRecovery(appSignInHref(environment));
  }
  return refusalPage(
    result.outcome,
    result.outcome === 'invalid_link' ? null : plainReturnPath(result.returnTo),
    null,
    appSignInHref(environment)
  );
}

type InvalidCodeAttempts = {
  outcome: 'invalid_code';
  entriesLeft: number;
  returnTo: string | null;
  bound: boolean;
  recoveryDeadline?: Date;
};

function hasInvalidCodeAttempts(result: {
  outcome: 'invalid_code';
}): result is InvalidCodeAttempts {
  return 'entriesLeft' in result && 'bound' in result;
}

function restartRecovery(returnTo: string, status: 409 | 502 | 503 = 409) {
  const response = messagePage(
    'Sign in to Kilo',
    status === 503
      ? 'Sign-in is temporarily unavailable. Start again with your original sign-in provider.'
      : 'Email recovery cannot finish here. Start again with your original sign-in provider.',
    status,
    plainReturnPath(returnTo)
  );
  if (status === 503) response.headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return response;
}

async function completeRedeemedEmail(
  request: Request,
  methods: SignInMethods,
  proof: RedeemedEmail,
  method: ResolvedEmailSignIn['method'],
  session: Pick<
    ResolvedEmailSignIn,
    'environment' | 'network' | 'sessionTokenHash' | 'replacedSessionTokenHash'
  >
) {
  const observedAt = new Date().toISOString();
  const resolve = methods.resolve;
  if (resolve === undefined) throw new Error('Redeemed email has no resolver');
  const restartPath =
    proof.returnTo === UTS_SIGNED_IN_PATH ? appSignInHref(session.environment) : proof.returnTo;
  const challengeId = proof.challengeId;
  const consumeProof = async (): Promise<boolean> => {
    if (challengeId === undefined) return true;
    return await methods.store(
      async store => (await store.consumeEmailChallenge?.(challengeId, method)) ?? false
    );
  };
  const consumeAndReturn = async (response: Response): Promise<Response> => {
    await consumeProof();
    return response;
  };
  try {
    if (proof.mailboxRecovery !== undefined) {
      if (methods.email.status !== 'on')
        return await consumeAndReturn(restartRecovery(restartPath));
      const recovery = await openMailboxRecovery(methods.email.hashKey, proof.mailboxRecovery);
      if (!recovery) return await consumeAndReturn(restartRecovery(restartPath));
      const local = await methods.store(store => store.localSignInOwner('email', proof.email));
      if (local !== undefined && local !== recovery.accountId)
        return await consumeAndReturn(restartRecovery(restartPath));
      const resolved = await resolve(
        { provider: recovery.provider, subject: recovery.subject },
        {
          observedAt: recovery.observedAt,
          mailboxRecovery: { accountId: recovery.accountId, email: proof.email },
        }
      );
      if (
        resolved.outcome === 'retry' ||
        resolved.outcome === 'mailbox_unverified' ||
        (resolved.outcome === 'ready' && resolved.mailboxRecovery !== true)
      )
        return restartRecovery(restartPath, 503);
      if (resolved.outcome !== 'ready' || resolved.accountId !== recovery.accountId)
        return await consumeAndReturn(restartRecovery(restartPath));
      const signedIn = await methods.store(store =>
        store.finishResolvedEmail({
          ...session,
          proof,
          method,
          expectedAccount: recovery.accountId,
          recoveryObservedAt: recovery.observedAt,
        })
      );
      return signedIn.outcome === 'signed_in' ? signedIn : restartRecovery(restartPath);
    }
    const settle = (expectedAccount?: string) =>
      methods.store(store =>
        store.finishResolvedEmail({
          ...session,
          proof,
          method,
          ...(expectedAccount === undefined ? {} : { expectedAccount }),
        })
      );
    // The store finds the local email owner itself and settles in one transaction; without a
    // local owner it reports `account_missing` before opening one, and Web resolves the account.
    const settled = await settle();
    if (settled.outcome !== 'account_missing') return settled;
    const resolved = await resolve(
      { provider: 'email', subject: proof.email },
      { oauthStepUp: true }
    );
    if (resolved.outcome === 'mailbox_step_up') {
      // The proof finishes on the next provider callback in this browser, so only the browser
      // that started the email may hold it: a forwarded link or code must not bind another
      // person's mailbox to the account whose provider the confirming browser signs in with.
      if (!proof.bound) {
        logStepUp('oauth_step_up_unbound', 'email');
        return messagePage(
          'Sign in to Kilo',
          'Start again and open a new email link or enter a new code in the same browser where you started signing in, or sign in with a method your Kilo account already uses.',
          409,
          plainReturnPath(proof.returnTo) || appSignInHref(session.environment)
        );
      }
      const offered = offeredStepUpProviders(methods, resolved.providers);
      const mail = methods.email;
      if (offered.length === 0 || mail.status !== 'on') {
        logStepUp('oauth_step_up_unavailable', 'email');
        return await consumeAndReturn(
          messagePage(
            'Sign in to Kilo',
            'Email sign-in cannot continue here because no existing sign-in method is available. Start again and sign in with a method your Kilo account already uses.',
            409,
            plainReturnPath(proof.returnTo) || appSignInHref(session.environment)
          )
        );
      }
      // The provider callback that finishes this sign-in has no sealed value to open, so the
      // device code opens here into this browser's continuation.
      const dest = await openReturnPath(mail.hashKey, proof.returnTo);
      const returnTo = returnPathOf(dest.returnTo);
      const proofCookie = await issueMailboxProof(mail.hashKey, {
        accountId: resolved.accountId,
        email: proof.email,
        method,
        observedAt,
        returnTo,
      });
      if (proofCookie === null) return unavailablePage(false, plainReturnPath(dest.returnTo));
      if (!(await consumeProof()))
        return method === 'email_link'
          ? refusalPage('invalid_link', null, null, appSignInHref(session.environment))
          : messagePage(
              'Sign in to Kilo',
              'That code is not right. If no code is waiting, request a new email.',
              400,
              plainReturnPath(proof.returnTo) || appSignInHref(session.environment)
            );
      const response = existingMethodsPage({
        tone: 'status',
        status: 200,
        notice: `Your email address is confirmed. To finish signing in, continue with a sign-in method your Kilo account already uses, in this browser within ${EMAIL_CHALLENGE_MINUTES} minutes.`,
        providers: offered,
        returnTo,
        back:
          proof.returnTo === UTS_SIGNED_IN_PATH
            ? appSignInHref(session.environment)
            : changeMethodHref(plainReturnPath(dest.returnTo)),
      });
      response.headers.append('Set-Cookie', proofCookie);
      for (const cookie of dest.cookies) response.headers.append('Set-Cookie', cookie);
      logStepUp('oauth_step_up', 'email');
      return response;
    }
    if (resolved.outcome !== 'ready') {
      // A verified mailbox with no account gets the create card with no second email. The card
      // skips its own Turnstile only when the redeemed challenge's start passed one: a native
      // start proved the device instead, so its card still runs the check.
      if (resolved.outcome === 'missing' && methods.create !== undefined) {
        const vercelJa4 = await provedSignupJa4(request, methods, proof.returnTo);
        const pending = await methods.store(store =>
          store.beginSignUp({
            environment: methods.config.environment,
            provider: 'email',
            subject: proof.email,
            email: proof.email,
            emailProven: true,
            method,
            turnstilePassed: proof.turnstilePassed,
            returnTo: proof.returnTo,
            clientId: null,
            hostedDomain: null,
            name: null,
            imageUrl: null,
            ...(challengeId === undefined ? {} : { emailChallenge: { id: challengeId, method } }),
            ...(vercelJa4 === undefined ? {} : { vercelJa4 }),
          })
        );
        return signUpRedirect(pending, plainReturnPath(proof.returnTo));
      }
      const refusal = lazyImportRefusal(
        resolved.outcome,
        proof.returnTo,
        proof.email,
        false,
        'signup_unavailable',
        methods.settings.sso.status === 'on',
        undefined,
        resolved.outcome === 'refused' ? resolved.reason : undefined
      );
      return resolved.outcome === 'retry' || resolved.outcome === 'missing'
        ? refusal
        : await consumeAndReturn(refusal);
    }
    return await settle(resolved.accountId);
  } catch (error) {
    const retryable = classifyFailure(error, 'email_settlement') === 'retryable';
    if (!retryable) await consumeProof().catch(() => undefined);
    return proof.mailboxRecovery === undefined
      ? unavailablePage(retryable, plainReturnPath(proof.returnTo))
      : restartRecovery(restartPath, retryable ? 503 : 409);
  }
}

/** For an `/authorize` return path, keep `choose_method=1` on the change-method Back link only. */
function changeMethodHref(returnPath: string): string {
  if (!returnPath.startsWith(`${UTS_AUTHORIZE_PATH}?`)) return returnPath;
  const parsed = new URL(returnPath, 'https://issuer.invalid');
  parsed.searchParams.set(UTS_SIGNIN_CHOICE_PARAM, '1');
  return `${parsed.pathname}${parsed.search}`;
}
