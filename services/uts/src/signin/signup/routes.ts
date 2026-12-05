import { UTS_SIGNUP_PATH, UtsOAuthProviderSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { classifyFailure } from '../../oauth/errors';
import { randomCredential, sha256 } from '../../token/credentials';
import {
  continuedReturnPath,
  openReturnPath,
  plainReturnPath,
} from '../device/continuation';
import { TURNSTILE_CREATE_ACTION, TURNSTILE_RESPONSE_FIELD } from '../email/turnstile';
import {
  type SignInMethods,
  cookieHeaderBinder,
  rateLimitedPage,
  readForm,
  signedInRedirect,
  upstreamFailurePage,
} from '../flows';
import { clientReturnOrigin } from '../form-action';
import { anonymousWriteRetryAfter } from '../limits';
import { requestNetwork } from '../network';
import { messagePage, signUpCardPage, signUpStepUpPage, unavailablePage } from '../pages';
import type { CompleteSignUpResult, PendingSignUp } from '../providers/store';
import { isSameOriginPost } from '../requests';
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

function expiredPage(): Response {
  return messagePage(
    'Create your Kilo account',
    'This sign-up expired. Start again from the app.',
    400,
    null
  );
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
      null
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

function cardPage(
  pending: PendingSignUp,
  methods: SignInMethods,
  view: { notice: string | null; status?: number }
): Response {
  if (pending.provider === 'workos') return expiredPage();
  return signUpCardPage({
    id: pending.id,
    provider: pending.provider,
    email: pending.email,
    returnTo: plainReturnPath(pending.returnTo),
    siteKey: pending.provider === 'email' ? null : siteKeyOf(methods),
    clientOrigin: clientReturnOrigin(pending.returnTo, methods.config.environment),
    notice: view.notice,
    ...(view.status === undefined ? {} : { status: view.status }),
  });
}

async function readCard(request: Request, methods: SignInMethods): Promise<Response> {
  const id = ID_FORMAT.safeParse(new URL(request.url).searchParams.get('id'));
  if (!id.success) return expiredPage();
  let pending: PendingSignUp | null;
  try {
    pending = await loadPending(request, id.data, methods);
  } catch (error) {
    return unavailablePage(classifyFailure(error, 'signup_card') === 'retryable');
  }
  if (pending === null) return expiredPage();
  return cardPage(pending, methods, { notice: null });
}

const JA4 = /^[a-z0-9_]{1,128}$/;
const CfSchema = z.looseObject({
  botManagement: z.looseObject({ ja4: z.string().optional() }).optional(),
});

/** Cloudflare's client fingerprint, when it is the shape the Web request schema admits. */
function ja4Of(request: Request): string | undefined {
  const cf = CfSchema.safeParse(request.cf).data;
  const value = cf?.botManagement?.ja4?.trim().toLowerCase();
  return value !== undefined && JA4.test(value) ? value : undefined;
}

async function createAccount(request: Request, methods: SignInMethods): Promise<Response> {
  if (!isSameOriginPost(request)) {
    return messagePage('Create your Kilo account', 'This sign-up must come from Kilo.', 403, null);
  }
  const form = await readForm(request);
  const id = ID_FORMAT.safeParse(form?.get('id'));
  if (form === null || !id.success) return expiredPage();

  const network = requestNetwork(request);
  const retryAfter = anonymousWriteRetryAfter(network.clientIp, 'signup_create');
  if (retryAfter !== null) return rateLimitedPage(retryAfter, null);

  let pending: PendingSignUp | null;
  try {
    pending = await loadPending(request, id.data, methods);
  } catch (error) {
    return unavailablePage(classifyFailure(error, 'signup_card') === 'retryable');
  }
  // A row that is gone, expired or consumed answers plainly; no identity is echoed.
  if (pending === null) return expiredPage();

  const back = plainReturnPath(pending.returnTo);
  const cleared = clearedSignUpCookie(pending.id);
  const withCleared = (response: Response): Response => {
    response.headers.append('Set-Cookie', cleared);
    return response;
  };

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

  // An OAuth card always passes Turnstile here; an email card already passed it at the start (the
  // Mailgun start), so only a start that ran without one (the development recording port) asks
  // again, and then only where Turnstile is configured.
  if (pending.provider !== 'email' || !pending.turnstilePassed) {
    const check = methods.turnstile ?? null;
    if (check === null) {
      if (pending.provider !== 'email') {
        return withCleared(
          messagePage(
            'Create your Kilo account',
            'Creating an account is not available right now. Try again in a moment.',
            500,
            back
          )
        );
      }
    } else {
      const checked = await check(
        form.get(TURNSTILE_RESPONSE_FIELD),
        network.clientIp,
        TURNSTILE_CREATE_ACTION
      );
      if (checked === 'refused') {
        return cardPage(pending, methods, {
          notice: 'The check that you are a person did not pass. Try again.',
          status: 400,
        });
      }
      if (checked === 'retryable') return upstreamFailurePage(true, back);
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
  if (clientIp === null) return upstreamFailurePage(true, back);
  const ja4 = ja4Of(request);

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
    return upstreamFailurePage(true, back);
  }
  if (result === null) {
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
      return await settle(request, methods, pending, result.accountId, withCleared, back);
    case 'retry':
      return upstreamFailurePage(true, back);
    case 'rate_limited':
      return rateLimitedPage(60, back);
    case 'step_up': {
      const providers = result.methods.flatMap(method => {
        const parsed = UtsOAuthProviderSchema.safeParse(method);
        if (!parsed.success) return [];
        const provider = parsed.data;
        if (provider !== 'google' && provider !== 'apple') return [];
        return methods.settings.providers[provider].status === 'on' ? [provider] : [];
      });
      if (providers.length === 0) {
        return withCleared(existingAccountPage(back));
      }
      return withCleared(signUpStepUpPage({ providers, returnTo: back }));
    }
    case 'email_in_use':
      return withCleared(existingAccountPage(back));
    case 'sso_required':
      return withCleared(
        messagePage(
          'Sign in to Kilo',
          'Your organization requires single sign-on. Continue with your organization.',
          403,
          back
        )
      );
    case 'email_signup_disabled':
      return withCleared(
        messagePage(
          'Create your Kilo account',
          'Creating an account with an email address is not available. Continue with a sign-in provider.',
          403,
          back
        )
      );
    case 'invalid_email':
      return withCleared(
        messagePage('Create your Kilo account', 'Enter a valid email address.', 400, back)
      );
    default:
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

function existingAccountPage(back: string): Response {
  return messagePage(
    'Sign in to Kilo',
    'An account with this email already exists. Sign in with the method that account uses.',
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
  withCleared: (response: Response) => Response,
  back: string
): Promise<Response> {
  if (pending.provider === 'workos') return withCleared(expiredPage());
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
        network: requestNetwork(request),
      })
    );
  } catch (error) {
    return unavailablePage(classifyFailure(error, 'signup_complete') === 'retryable', back);
  }
  return await settledRedirect(methods, pending, completed, sessionToken, withCleared, back);
}

async function settledRedirect(
  methods: SignInMethods,
  pending: PendingSignUp,
  completed: CompleteSignUpResult,
  sessionToken: string,
  withCleared: (response: Response) => Response,
  back: string
): Promise<Response> {
  if (completed.outcome === 'signed_in') {
    const destination =
      pending.provider === 'email' && methods.email.status === 'on'
        ? await openReturnPath(methods.email.hashKey, completed.returnTo)
        : continuedReturnPath(completed.returnTo);
    const method = pending.provider === 'email' ? 'email' : pending.provider;
    return withCleared(
      signedInRedirect(sessionToken, destination.returnTo, method, [...destination.cookies])
    );
  }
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
