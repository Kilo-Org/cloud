import {
  UTS_DEVICE_VERIFICATION_PATH,
  UTS_SIGNUP_PATH,
  UTS_SIGNUP_JA4_DIGEST_RE,
  UTS_SIGNUP_STEP_UP_PROVIDERS,
  UtsOAuthProviderSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { clientGeoContext } from '@kilocode/worker-utils/client-geo';
import { classifyFailure } from '../../oauth/errors';
import { randomCredential, sha256 } from '../../token/credentials';
import {
  DEVICE_CONTINUATION_PARAM,
  continuedReturnPath,
  openReturnPath,
  plainReturnPath,
} from '../device/continuation';
import { TURNSTILE_CREATE_ACTION, TURNSTILE_RESPONSE_FIELD } from '../email/turnstile';
import {
  type SignInMethods,
  completedReturnPath,
  cookieHeaderBinder,
  rateLimitedPage,
  readForm,
  signedInRedirect,
  upstreamFailurePage,
} from '../flows';
import { clientReturnOrigin } from '../form-action';
import { anonymousWriteRetryAfter } from '../limits';
import { requestNetwork } from '../network';
import {
  appSignInHref,
  messagePage,
  signUpCardPage,
  signUpStepUpPage,
  signUpStepUpUnavailablePage,
  unavailablePage,
} from '../pages';
import type { CompleteSignUpResult, PendingSignUp } from '../providers/store';
import { isSameOriginPost } from '../requests';
import { replacedSession } from '../session';
import { clearedSignUpCookie, signUpCookieName } from './cookie';

/**
 * The one-click create card (src/signin/pages.ts `signUpCardPage`): a proven identity the identity
 * store does not have waits here until the visitor confirms. `GET` shows the card the pending row
 * names; `POST` runs the Web create once and, when it is ready, signs the method in and returns to
 * the exact request that started the sign-in.
 *
 * Nothing the request carries names the identity: the row plus the binder cookie are the proof,
 * and every value the create sends comes from the row. The row's one admission id becomes the Web
 * user id, so the create is idempotent and a retry after a lost answer creates nothing twice.
 */

const ID_FORMAT = z.uuid();

function siteKeyOf(methods: SignInMethods): string | null {
  const mail = methods.settings.mail;
  return mail.status === 'on' ? mail.turnstile.siteKey : null;
}

/**
 * Whether this card must pass Turnstile before the create: every OAuth identity, and an email
 * identity whose start ran no Turnstile of its own (a native start proves the device instead)
 * unless mail is off entirely. Mail that is configured but currently unavailable or
 * misconfigured still requires the check, so the card fails closed with a retryable 503 on
 * both the render and the submission instead of skipping verification during an outage. Only
 * the development recording port (mail `off`) has no check to run. The render and the
 * submission read this one predicate, so a card that must verify always renders the widget
 * and a verifier that disappears keeps the card retryable, never skips.
 */
function requiresVerification(pending: PendingSignUp, methods: SignInMethods): boolean {
  if (pending.provider !== 'email') return true;
  const devMailOff =
    methods.settings.mail.status === 'off' && methods.config.environment === 'development';
  return !pending.turnstilePassed && !devMailOff;
}

function expiredPage(nextHref: string | null = null): Response {
  return messagePage(
    'Create your Kilo account',
    'This sign-up expired. Start again from the app.',
    400,
    nextHref
  );
}

/** The card of one pending sign-up, as a path to retry or return to. */
function cardPath(pending: { id: string }): string {
  return `${UTS_SIGNUP_PATH}?${new URLSearchParams({ id: pending.id }).toString()}`;
}

/**
 * A stored return path this issuer may link or redirect to: a relative path (or this issuer's
 * own absolute URL) without control characters. Anything else is refused.
 */
function safeReturnTo(raw: string, issuerOrigin: string): string | null {
  for (const character of raw) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return null;
  }
  let url: URL;
  try {
    url = new URL(raw, issuerOrigin);
  } catch {
    return null;
  }
  return url.origin === issuerOrigin ? raw : null;
}

/** True for a device-page return path that holds a code the email hash key must open. */
function sealedContinuation(raw: string, issuerOrigin: string): boolean {
  try {
    const url = new URL(raw, issuerOrigin);
    return (
      url.pathname === UTS_DEVICE_VERIFICATION_PATH &&
      url.searchParams.has(DEVICE_CONTINUATION_PARAM)
    );
  } catch {
    return false;
  }
}

/**
 * The expired card of a request that presented this pending id's binder cookie: the terminal
 * answer ends the cookie too. A request without the binder keeps whatever cookie it holds.
 */
function expiredPageWithCleared(
  request: Request,
  id: string,
  nextHref: string | null = null
): Response {
  const response = expiredPage(nextHref);
  if (cookieHeaderBinder(request.headers.get('Cookie') ?? '', signUpCookieName(id)) !== null) {
    response.headers.append('Set-Cookie', clearedSignUpCookie(id));
  }
  return response;
}

export async function handleSignUpRequest(
  request: Request,
  pathname: string,
  methods: SignInMethods
): Promise<Response | null> {
  if (pathname !== UTS_SIGNUP_PATH) return null;
  if (request.method === 'GET') return await readCard(request, methods);
  if (request.method !== 'POST') {
    const response = messagePage(
      'Create your Kilo account',
      'This page takes GET or POST.',
      405,
      appSignInHref(methods.config.environment)
    );
    response.headers.set('Allow', 'GET, POST');
    return response;
  }
  return await createAccount(request, methods);
}

/** The pending row a card request names, or null; the binder cookie must match its hash. */
async function loadPending(
  request: Request,
  id: string,
  methods: SignInMethods
): Promise<PendingSignUp | null> {
  const cookie = cookieHeaderBinder(request.headers.get('Cookie') ?? '', signUpCookieName(id));
  if (cookie === null) return null;
  const cookieHash = await sha256(cookie);
  return await methods.store(store => store.readSignUp(id, cookieHash));
}

/**
 * Ends a pending row on a terminal create refusal, so a script that keeps the binder cannot
 * replay it against Web and Bouncer. A failed consume only leaves the row to its expiry.
 */
async function consumePending(request: Request, id: string, methods: SignInMethods) {
  const cookie = cookieHeaderBinder(request.headers.get('Cookie') ?? '', signUpCookieName(id));
  if (cookie === null) return;
  const cookieHash = await sha256(cookie);
  await methods
    .store(store => store.consumeSignUp(id, cookieHash))
    .catch((error: unknown) =>
      console.error(
        JSON.stringify({ event: 'uts.signin.signup_consume_failed', error: String(error) })
      )
    );
}

function cardPage(
  pending: PendingSignUp,
  methods: SignInMethods,
  view: { notice: string | null; status?: number }
): Response {
  if (pending.provider === 'workos') return expiredPage(appSignInHref(methods.config.environment));
  const origin = new URL(methods.config.endpoints.issuer).origin;
  const returnTo = safeReturnTo(pending.returnTo, origin);
  if (returnTo === null) return expiredPage(appSignInHref(methods.config.environment));
  const siteKey = requiresVerification(pending, methods) ? siteKeyOf(methods) : null;
  // A card whose check cannot render has no usable submit. Keep the row and send the browser
  // back to the same card instead of showing an enabled button with no widget.
  if (requiresVerification(pending, methods) && siteKey === null) {
    return unavailablePage(true, cardPath(pending));
  }
  return signUpCardPage({
    id: pending.id,
    provider: pending.provider,
    email: pending.email,
    returnTo: plainReturnPath(returnTo),
    siteKey,
    clientOrigin: clientReturnOrigin(returnTo, methods.config.environment),
    notice: view.notice,
    ...(view.status === undefined ? {} : { status: view.status }),
  });
}

async function readCard(request: Request, methods: SignInMethods): Promise<Response> {
  const id = ID_FORMAT.safeParse(new URL(request.url).searchParams.get('id'));
  if (!id.success) return expiredPage(appSignInHref(methods.config.environment));
  // A request without the sign-up cookie reads no pending row and spends none of the shared
  // card-read window legitimate reads need: it ends on the expired page before the charge.
  if (cookieHeaderBinder(request.headers.get('Cookie') ?? '', signUpCookieName(id.data)) === null) {
    return expiredPageWithCleared(request, id.data, appSignInHref(methods.config.environment));
  }
  // Every format-valid id and cookie reads the primary: the card's own window bounds them.
  const retryAfter = anonymousWriteRetryAfter(requestNetwork(request).clientIp, 'signup_card_read');
  if (retryAfter !== null) return rateLimitedPage(retryAfter, null);
  let pending: PendingSignUp | null;
  try {
    pending = await loadPending(request, id.data, methods);
  } catch (error) {
    const retryable = classifyFailure(error, 'signup_card') === 'retryable';
    return unavailablePage(
      retryable,
      retryable ? cardPath({ id: id.data }) : null,
      null,
      appSignInHref(methods.config.environment)
    );
  }
  // A read that matched no pending row ends nothing: clearing the binder cookie could kill
  // an unrelated in-progress sign-up, and a stale binder expires by Max-Age on its own. Only
  // a matched terminal outcome (the create POST below) ends the cookie.
  if (pending === null) return expiredPage(appSignInHref(methods.config.environment));
  return cardPage(pending, methods, { notice: null });
}

const CfSchema = z.looseObject({
  botManagement: z.looseObject({ ja4: z.string().optional() }).optional(),
});

/** Cloudflare's client fingerprint, when it is the shape the Web request schema admits. */
function ja4Of(request: Request): string | undefined {
  const cf = CfSchema.safeParse(request.cf).data;
  const value = cf?.botManagement?.ja4?.trim().toLowerCase();
  return value !== undefined && UTS_SIGNUP_JA4_DIGEST_RE.test(value) ? value : undefined;
}

async function createAccount(request: Request, methods: SignInMethods): Promise<Response> {
  if (!isSameOriginPost(request)) {
    return messagePage(
      'Create your Kilo account',
      'This sign-up must come from Kilo.',
      403,
      appSignInHref(methods.config.environment)
    );
  }
  const form = await readForm(request);
  const id = ID_FORMAT.safeParse(form?.get('id'));
  if (form === null || !id.success) return expiredPage(appSignInHref(methods.config.environment));

  const network = requestNetwork(request);
  const retryAfter = anonymousWriteRetryAfter(network.clientIp, 'signup_create');
  if (retryAfter !== null) return rateLimitedPage(retryAfter, cardPath({ id: id.data }));

  let pending: PendingSignUp | null;
  try {
    pending = await loadPending(request, id.data, methods);
  } catch (error) {
    const retryable = classifyFailure(error, 'signup_card') === 'retryable';
    return unavailablePage(
      retryable,
      retryable ? cardPath({ id: id.data }) : appSignInHref(methods.config.environment)
    );
  }
  // A row that is gone, expired or consumed answers plainly; no identity is echoed.
  if (pending === null)
    return expiredPageWithCleared(request, id.data, appSignInHref(methods.config.environment));

  const origin = new URL(methods.config.endpoints.issuer).origin;
  const storedReturnTo = safeReturnTo(pending.returnTo, origin);
  const cleared = clearedSignUpCookie(pending.id);
  const withCleared = (response: Response): Response => {
    response.headers.append('Set-Cookie', cleared);
    return response;
  };
  if (storedReturnTo === null)
    return withCleared(expiredPage(appSignInHref(methods.config.environment)));
  const back = plainReturnPath(storedReturnTo);
  const retry = cardPath(pending);

  const create = methods.create;
  if (create === undefined || pending.provider === 'workos') {
    return withCleared(
      messagePage(
        'Create your Kilo account',
        'Creating an account is not available right now. Try again in a moment.',
        500,
        back
      )
    );
  }

  // A card that must verify passes Turnstile here; only an email start's own passed check,
  // stored on the row, exempts it.
  if (requiresVerification(pending, methods)) {
    const check = methods.turnstile ?? null;
    if (check === null) {
      // The check this card rendered with is gone: keep the row and the binder, and send the
      // browser back to the same card instead of silently skipping verification.
      return upstreamFailurePage(true, retry);
    } else {
      const checked = await check(
        form.get(TURNSTILE_RESPONSE_FIELD),
        network.clientIp,
        TURNSTILE_CREATE_ACTION,
        await clientGeoContext(request, { hashKey: methods.clientGeoHashKey })
      );
      if (checked === 'refused') {
        return cardPage(pending, methods, {
          notice: 'The check that you are a person did not pass. Try again.',
          status: 400,
        });
      }
      if (checked === 'retryable') return upstreamFailurePage(true, retry);
      if (checked === 'misconfigured') {
        return withCleared(
          messagePage(
            'Create your Kilo account',
            'Creating an account is not available right now. Try again in a moment.',
            500,
            back
          )
        );
      }
    }
  }

  // The create schema requires the connecting address; without one, never call Web.
  const clientIp = network.clientIp;
  if (clientIp === null) return upstreamFailurePage(true, retry);
  const ja4 = pending.vercelJa4 ?? ja4Of(request);

  let result;
  try {
    result =
      pending.provider === 'email'
        ? await create({
            provider: 'email',
            email: pending.email,
            admissionId: pending.admissionId,
            clientIp,
            ...(ja4 === undefined ? {} : { ja4 }),
          })
        : await createOAuth(create, pending, clientIp, ja4);
  } catch {
    return upstreamFailurePage(true, retry);
  }
  if (result === null) {
    await consumePending(request, pending.id, methods);
    return withCleared(
      messagePage(
        'Create your Kilo account',
        'Creating an account is not available right now. Try again in a moment.',
        500,
        back
      )
    );
  }

  switch (result.outcome) {
    case 'ready':
      return await settle(request, methods, pending, result.accountId, withCleared);
    case 'retry':
      return upstreamFailurePage(true, retry);
    case 'rate_limited':
      return rateLimitedPage(60, retry);
    case 'step_up': {
      const providers = result.methods.flatMap(method => {
        const parsed = UtsOAuthProviderSchema.safeParse(method);
        if (!parsed.success) return [];
        const provider = parsed.data;
        if (!(UTS_SIGNUP_STEP_UP_PROVIDERS as readonly string[]).includes(provider)) return [];
        return methods.settings.providers[provider].status === 'on' ? [provider] : [];
      });
      const destination = await stepUpDestination(methods, pending, origin);
      if (destination === null) return upstreamFailurePage(true, retry);
      await consumePending(request, pending.id, methods);
      if (providers.length === 0) {
        return withCleared(signUpStepUpUnavailablePage(appSignInHref(methods.config.environment)));
      }
      const response = withCleared(signUpStepUpPage({ providers, returnTo: destination.returnTo }));
      for (const cookie of destination.cookies) response.headers.append('Set-Cookie', cookie);
      return response;
    }
    case 'email_in_use':
      await consumePending(request, pending.id, methods);
      return withCleared(existingAccountPage(back));
    case 'sso_required':
      await consumePending(request, pending.id, methods);
      return withCleared(
        messagePage(
          'Sign in to Kilo',
          'Your organization requires single sign-on. Continue with your organization.',
          403,
          back
        )
      );
    case 'email_signup_disabled':
      await consumePending(request, pending.id, methods);
      return withCleared(
        messagePage(
          'Create your Kilo account',
          'Creating an account with an email address is not available. Continue with a sign-in provider.',
          403,
          back
        )
      );
    case 'invalid_email':
      await consumePending(request, pending.id, methods);
      return withCleared(
        messagePage('Create your Kilo account', 'Enter a valid email address.', 400, back)
      );
    default:
      await consumePending(request, pending.id, methods);
      return withCleared(
        messagePage(
          'Create your Kilo account',
          'This sign-up could not be completed. Start again from the app.',
          400,
          back
        )
      );
  }
}

/** The OAuth branch's create request, or null when the row cannot carry a strict request. */
async function createOAuth(
  create: NonNullable<SignInMethods['create']>,
  pending: PendingSignUp,
  clientIp: string,
  ja4: string | undefined
) {
  if (pending.provider === 'email' || pending.provider === 'workos') return null;
  if (pending.clientId === null || !pending.emailProven) return null;
  return await create({
    provider: pending.provider,
    subject: pending.subject,
    email: pending.email,
    emailVerified: true,
    admissionId: pending.admissionId,
    clientId: pending.clientId,
    ...(pending.name === null ? {} : { name: pending.name }),
    ...(pending.imageUrl === null ? {} : { imageUrl: pending.imageUrl }),
    ...(pending.hostedDomain === null ? {} : { hostedDomain: pending.hostedDomain }),
    clientIp,
    ...(ja4 === undefined ? {} : { ja4 }),
  });
}

/**
 * The return a step-up tile keeps: an email row's sealed device code opens with the email hash
 * key (a retryable answer when that key is momentarily unavailable), and every other row takes
 * the ordinary continuation, which keeps a live `/device?flow=` page and its cookie.
 */
async function stepUpDestination(
  methods: SignInMethods,
  pending: PendingSignUp,
  origin: string
): Promise<{ returnTo: string; cookies: string[] } | null> {
  if (pending.provider !== 'email') return continuedReturnPath(pending.returnTo);
  if (sealedContinuation(pending.returnTo, origin)) {
    if (methods.emailHashKey === undefined) return null;
    return await openReturnPath(methods.emailHashKey, pending.returnTo);
  }
  return continuedReturnPath(pending.returnTo);
}

function existingAccountPage(back: string): Response {
  return messagePage(
    'Sign in to Kilo',
    'This email is already in use on Kilo, and none of its sign-in methods can be used here, so this sign-up cannot continue. Sign in with a method the account has set up.',
    409,
    back
  );
}

/** The ready create: one session for the account, the row consumed in the same transaction. */
async function settle(
  request: Request,
  methods: SignInMethods,
  pending: PendingSignUp,
  accountId: string,
  withCleared: (response: Response) => Response
): Promise<Response> {
  if (pending.provider === 'workos') return withCleared(expiredPage());
  const origin = new URL(methods.config.endpoints.issuer).origin;
  if (
    pending.provider === 'email' &&
    sealedContinuation(pending.returnTo, origin) &&
    methods.emailHashKey === undefined
  ) {
    // Keep the row: a retry after the key is restored still carries the device code.
    return upstreamFailurePage(true, cardPath(pending));
  }
  const cookie = cookieHeaderBinder(
    request.headers.get('Cookie') ?? '',
    signUpCookieName(pending.id)
  );
  if (cookie === null) return expiredPage();
  const sessionToken = randomCredential();
  let completed;
  try {
    completed = await methods.store(async store =>
      store.completeSignUp({
        environment: methods.config.environment,
        id: pending.id,
        cookieHash: await sha256(cookie),
        expectedAccount: accountId,
        sessionTokenHash: await sha256(sessionToken),
        ...(await replacedSession(request)),
        network: requestNetwork(request),
      })
    );
  } catch (error) {
    return unavailablePage(
      classifyFailure(error, 'signup_complete') === 'retryable',
      cardPath(pending)
    );
  }
  return await settledRedirect(methods, pending, completed, sessionToken, withCleared);
}

async function settledRedirect(
  methods: SignInMethods,
  pending: PendingSignUp,
  completed: CompleteSignUpResult,
  sessionToken: string,
  withCleared: (response: Response) => Response
): Promise<Response> {
  const origin = new URL(methods.config.endpoints.issuer).origin;
  if (completed.outcome === 'signed_in') {
    const stored = safeReturnTo(completed.returnTo, origin);
    if (stored === null) return withCleared(expiredPage());
    const destination =
      pending.provider === 'email' && methods.emailHashKey !== undefined
        ? await openReturnPath(methods.emailHashKey, stored)
        : continuedReturnPath(stored);
    const method = pending.provider === 'email' ? 'email' : pending.provider;
    // The account exists and is signed in, so the create card's sign-in hint is spent: the
    // redirect drops it. Every failure page above keeps its way back hinted.
    return withCleared(
      signedInRedirect(sessionToken, completedReturnPath(destination.returnTo), method, [
        ...destination.cookies,
      ])
    );
  }
  const storedBack = safeReturnTo(pending.returnTo, origin);
  const back = storedBack === null ? null : plainReturnPath(storedBack);
  if (completed.outcome === 'account_missing' || completed.outcome === 'link_required') {
    // The mirror may still be landing; the row and its admission id make the retry safe.
    return cardPage(pending, methods, {
      notice: 'Your account is still being set up. Try again in a moment.',
    });
  }
  if (completed.outcome === 'expired') return withCleared(expiredPage());
  if (completed.outcome === 'sso_required') {
    return withCleared(
      messagePage(
        'Sign in to Kilo',
        'Your organization requires single sign-on. Continue with your organization.',
        403,
        back
      )
    );
  }
  return withCleared(
    messagePage(
      'Create your Kilo account',
      'This sign-up could not be completed. Start again from the app.',
      400,
      back
    )
  );
}
