import type { nextAuthHttpHandler as NextAuthHttpHandler } from '@/lib/user/next-auth-options';
// Lazy-load NextAuth provider options so UTS `/api/auth/session` fast path does not eagerly
// initialize all OAuth providers, Stripe, and Bouncer on cold start.
const nextAuthHttpHandler: typeof NextAuthHttpHandler = async (...args) =>
  (await import('@/lib/user/next-auth-options')).nextAuthHttpHandler(...args);
import { withWebSignInDevice } from '@/lib/auth/web-sign-in-device';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  issuesNextAuthSession,
  withAfterSignInAttributionProof,
} from '@/lib/auth/after-sign-in-attribution-proof-response';
import { authAuditRequestFromHeaders, recordAuthEvent } from '@/lib/auth/auth-audit';
import {
  hasScopedOAuthAttempt,
  legacyOAuthAttemptOptions,
  withLegacyBrowserAttempt,
} from '@/lib/auth/legacy-browser-attempt';
import {
  getBrowserSessionState,
  getBrowserSessionStateWithAuthority,
  readSessionAuthOptions,
} from '@kilocode/web-shared/lib/user/server';
import {
  browserProblemResponse,
  browserSessionResponse,
  browserSessionSetup,
  clearedCookie,
  endBrowserSession,
  nextAuthSessionCookieWrite,
  safeReturnPath,
  signInNotConfirmedResponse,
  type BrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { utsStartHref } from '@/lib/auth/uts-start-path';
import {
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  readBrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionCookieNames,
  cookieValues,
  isSecureBrowserAuthority,
  SessionCheckUnavailableError,
  utsBrowserSessionEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { LINKING_COOKIE_NAME, peekAccountLinkingSession } from '@/lib/account-linking-session';
import getSignInCallbackUrl, { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { NextRequest, NextResponse } from 'next/server';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import { DEFAULT_BOUNDED_BODY_DEADLINE_MS } from '@/lib/auth/bounded-json';
import { revokeLocalWebSession } from '@/lib/auth/revoke-local-web-session';
import { z } from 'zod';

const MAX_POST_BODY_BYTES = 64 * 1024;
const NamedLegacySignOutTokenSchema = z.object({
  kiloUserId: z.string().min(1),
  webSessionId: z.string().min(1),
});

// GitHub recently started appending `&iss=https://github.com/login/oauth` to
// their OAuth callback URL (per RFC 9207). NextAuth v4's openid-client sees
// the `iss` param and tries to validate it, but GithubProvider has no issuer
// configured (it's plain OAuth, not OIDC), causing the error: "issuer must be
// configured on the issuer". Stripping the param before NextAuth processes it
// fixes the issue without reducing security — we already validate `state`.
function stripGitHubIssParam(request: NextRequest): NextRequest {
  const url = request.nextUrl.clone();
  if (url.pathname.includes('/callback/github') && url.searchParams.has('iss')) {
    url.searchParams.delete('iss');
    return new NextRequest(url, request);
  }
  return request;
}

/**
 * NextAuth's `/api/auth/session` answer (`{}` without a session) where UTS browser sessions are
 * on, for a page still running NextAuth's client. It never re-signs the NextAuth cookie (no legacy
 * renewal), and it reports the server-decided session, so a browser held by a UTS session never
 * sees a NextAuth session of another account here. An update (POST) changes nothing.
 */
async function nonRenewingSession(): Promise<Response> {
  const state = await getBrowserSessionState();
  const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
  if (state.status === 'unavailable') {
    if (state.retryAfterSeconds !== null) headers['Retry-After'] = String(state.retryAfterSeconds);
    return NextResponse.json({}, { status: 503, headers });
  }
  return NextResponse.json(
    state.status === 'signed_in'
      ? { status: 'signed_in', family: state.family, expires: state.expires }
      : {},
    { headers }
  );
}

/** The browser-session setup, or null when this deployment has none or it cannot be built. */
function browserSessionSetupOrNull(): BrowserSessionSetup | null {
  try {
    return browserSessionSetup();
  } catch {
    return null;
  }
}

/**
 * Where UTS browser sessions are on, a NextAuth sign-in replaces a UTS session cookie that no
 * longer admits the browser (ended, unbound or refused), as a UTS sign-in retires NextAuth's
 * cookies. Left in place, that cookie keeps outranking the new session: every page answers as
 * signed out, and the next session check expires the new cookie too. Only a response that issues
 * a NextAuth session does this, so a failed or forged callback ends nothing; a UTS session that
 * still admits the browser keeps answering for it and stays. A cookie with no well-formed handle
 * names nothing UTS could end and is cleared without a call; any other is ended at UTS first, even
 * one UTS already reads as invalid, since only another end asks UTS to publish an end it committed
 * without publishing. Until UTS confirms that end, or while the UTS session cannot be checked,
 * no cookies are written and the sign-in answers 503 with `Retry-After` when known.
 */
async function replacingStaleUtsSession(
  request: NextRequest,
  response: Response
): Promise<Response> {
  const setCookies = response.headers.getSetCookie();
  if (!setCookies.some(value => nextAuthSessionCookieWrite(value) === 'issue')) {
    return response;
  }
  const setup = browserSessionSetupOrNull();
  if (setup === null) {
    return signInNotConfirmedResponse();
  }
  const { state, authorityRead } = await getBrowserSessionStateWithAuthority();
  if (
    state.status === 'signed_in' ||
    (state.status === 'signed_out' && state.retirement === undefined)
  ) {
    return response;
  }

  const audit = authAuditRequestFromHeaders(request.headers, request.nextUrl.pathname);
  // Attribute the sign-out to the account the scoped authority names, when
  // the read selected one: a subject-less row is dropped by the audit sink.
  const subject =
    authorityRead !== undefined && 'authority' in authorityRead
      ? authorityRead.authority.user_id
      : null;
  let failureReason = 'session_check_unavailable';
  let retryAfterSeconds = state.status === 'unavailable' ? state.retryAfterSeconds : null;
  if (state.status !== 'unavailable') {
    const nothingToEnd = state.status === 'signed_out' && state.retirement === 'none';
    const ended = nothingToEnd
      ? null
      : await endBrowserSession(setup, request.headers.get('cookie'));
    if (ended === null || ended.kind === 'ended') {
      if (ended !== null) {
        await recordAuthEvent(audit, {
          action: 'auth.sign_out',
          outcome: 'success',
          method: 'uts',
          userId: subject,
        });
      }
      const headers = new Headers(response.headers);
      headers.append('set-cookie', clearedCookie(setup, setup.cookies.session));
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    failureReason = ended.reason;
    retryAfterSeconds = ended.retryAfterSeconds;
  }
  await recordAuthEvent(audit, {
    action: 'auth.sign_out',
    outcome: 'failure',
    method: 'uts',
    userId: subject,
    failureReason,
  });
  if (response.headers.has('location')) {
    return signInNotConfirmedResponse({
      appOrigin: setup.appOrigin,
      retryAfterSeconds,
    });
  }
  // NextAuth's client reads `url` from a JSON sign-in answer and takes its `error` as the outcome.
  return browserSessionResponse({
    status: 503,
    json: { url: `${setup.appOrigin}/users/sign_in?error=SIGN-IN-UNFINISHED` },
    retryAfterSeconds,
  });
}

/**
 * The NextAuth sign-in, entry and session exactly as before, on any deployment without a
 * registered UTS callback. A browser held
 * by a scoped (app-bound) authority keeps its scoped answers and reauthentication.
 */
async function nextAuthHandler(
  request: NextRequest,
  context: { params: Promise<{ nextauth: string[] }> },
  scoped: boolean,
  resumeApple = false
) {
  const cookie = request.headers.get('cookie');
  const { nextauth } = await context.params;
  const [action, provider] = nextauth;
  if (nextauth.length === 1 && action === 'session' && scoped) {
    return NextResponse.json(
      { browserAuthority: 'scoped' },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const scopedReauth =
    provider !== 'openai' &&
    ((scoped && (action === 'signin' || action === 'callback')) ||
      (action === 'callback' && hasScopedOAuthAttempt(cookie)));
  // A sign-in completed by this request sets the browser device cookie on
  // the response NextAuth builds.
  const authRequest = stripGitHubIssParam(request);
  return withWebSignInDevice(
    request,
    async () => {
      if (!scopedReauth) return nextAuthHttpHandler(authRequest, context);
      return withLegacyBrowserAttempt(
        request,
        nextauth,
        async (attempt, secure = false) =>
          attempt === undefined
            ? nextAuthHttpHandler(authRequest, context)
            : nextAuthHttpHandler(authRequest, context, options =>
                legacyOAuthAttemptOptions(options, attempt, secure)
              ),
        resumeApple ? 'link' : 'reauth'
      );
    },
    issuesNextAuthSession
  );
}

/**
 * The entry an outstanding legacy sign-up magic link must restart at, or null. A pre-deploy
 * sign-up link carries a token and a `signup=true` after-sign-in callback; the retired signup
 * bridge no longer completes it, and a plain-text refusal leaves NextAuth's client spinning.
 */
async function retiredSignupEmailLink(request: NextRequest): Promise<string | null> {
  let token = request.nextUrl.searchParams.get('token');
  let callbackUrl = request.nextUrl.searchParams.get('callbackUrl');
  if (request.method === 'POST') {
    const form = await request
      .clone()
      .formData()
      .catch(() => null);
    if (form !== null) {
      const [value, duplicate] = form.getAll('callbackUrl');
      if (callbackUrl === null && typeof value === 'string' && duplicate === undefined)
        callbackUrl = value;
      if (token === null) {
        const bodyToken = form.get('token');
        token = typeof bodyToken === 'string' ? bodyToken : null;
      }
    }
  }
  if (token === null || token === '' || callbackUrl === null) return null;
  try {
    const target = new URL(callbackUrl, request.nextUrl.origin);
    return target.pathname === '/users/after-sign-in' &&
      target.searchParams.get('signup') === 'true'
      ? '/users/sign_up'
      : null;
  } catch {
    return null;
  }
}

/** Authority reads that hold no session: the browser is signed out. */
const SIGNED_OUT_AUTHORITY_KINDS: ReadonlySet<BrowserAuthorityRead['kind']> = new Set([
  'ended',
  'stale',
  'unbound',
  'recoverable',
  'missing_credential',
]);

async function handlerInner(
  request: NextRequest,
  context: { params: Promise<{ nextauth: string[] }> },
  isScoped: () => Promise<boolean>,
  browserAuthority: () => Promise<BrowserAuthorityRead>
) {
  const cookie = request.headers.get('cookie');
  const { nextauth } = await context.params;
  const [action, provider] = nextauth;
  // NextAuth's client logger accepts caller-controlled codes and metadata without CSRF (regardless
  // of extra path segments) and forwards errors into server logs and sign-in audit; acknowledge
  // POSTs directly and never forward `_log` to NextAuth.
  if (action === '_log') {
    return browserSessionResponse({ status: request.method === 'POST' ? 204 : 405 });
  }
  if (
    nextauth.length === 2 &&
    action === 'callback' &&
    provider === 'apple' &&
    request.method === 'POST' &&
    hasScopedOAuthAttempt(cookie)
  ) {
    return nextAuthHandler(request, context, await isScoped(), true);
  }
  if (!servesUtsBrowserSignIn()) return nextAuthHandler(request, context, await isScoped());
  const scopedOpenAi = provider === 'openai';
  // The provider only registers /auth/openai/callback. There is no raw NextAuth
  // completion path when the ChatGPT browser handoff is enabled.
  if (scopedOpenAi && action !== 'signin')
    return request.method === 'GET' && action === 'callback'
      ? signInNotConfirmedResponse()
      : browserSessionResponse({ status: 503 });
  if (nextauth.length === 1 && action === 'session') return nonRenewingSession();
  // NextAuth's error page touches no session, so any browser reaches it.
  if (nextauth.length === 1 && action === 'error' && request.method === 'GET') {
    return nextAuthHttpHandler(request, context);
  }
  // The provider-link client needs metadata and CSRF even when an app session already exists.
  if (
    request.method === 'GET' &&
    nextauth.length === 1 &&
    (action === 'providers' || action === 'csrf')
  ) {
    if (action === 'providers') return nextAuthHttpHandler(request, context);
    return withLegacyBrowserAttempt(request, nextauth, () => nextAuthHttpHandler(request, context));
  }
  // A provider sign-in POST is a legacy link only while a valid account-linking session for this
  // provider is pending; otherwise it is a plain sign-in, which starts at UTS like a navigation.
  // A linking session that cannot be read counts as pending, so the link check decides. A browser
  // without a session (unbound, or one whose binding ended or went stale) signs in afresh; a
  // browser that still holds a session keeps the link check.
  const plainSignInPost =
    action === 'signin' &&
    request.method === 'POST' &&
    provider !== undefined &&
    provider !== 'email' &&
    provider !== 'passkey' &&
    !scopedOpenAi &&
    !(
      cookieValues(cookie, LINKING_COOKIE_NAME).length !== 0 &&
      (await peekAccountLinkingSession().then(
        pending => pending !== null && pending.session.targetProvider === provider,
        () => true
      ))
    ) &&
    (!(await isScoped()) || SIGNED_OUT_AUTHORITY_KINDS.has((await browserAuthority()).kind));
  // Browser sign-in starts at UTS, independent of any older session still on the request.
  if (
    action === 'signin' &&
    (request.method === 'GET' || provider === undefined || plainSignInPost)
  ) {
    const form =
      request.method === 'POST'
        ? await request
            .clone()
            .formData()
            .catch(() => null)
        : null;
    const [formCallback, duplicate] = form?.getAll('callbackUrl') ?? [];
    const callbackUrl =
      request.nextUrl.searchParams.get('callbackUrl') ??
      (typeof formCallback === 'string' && duplicate === undefined ? formCallback : null);
    // The entry lives on the app's registered origin. The request-derived origin follows the
    // caller's Host header, so it must decide neither the redirect nor which callback is ours.
    const appOrigin = browserSessionSetupOrNull()?.appOrigin ?? new URL(NEXTAUTH_URL).origin;
    let callbackPath: string | null = null;
    if (callbackUrl !== null) {
      try {
        const callback = new URL(callbackUrl, appOrigin);
        if (callback.origin === appOrigin) {
          const path = callback.pathname + callback.search;
          // An allowed API destination (a pending link, an integration connect) returns through
          // the after-sign-in page, since a return path never names an API route itself.
          callbackPath =
            safeReturnPath(path) ??
            (isValidCallbackPath(path) ? getSignInCallbackUrl({ callbackPath: path }) : null);
        }
      } catch {
        // A malformed callback must not stop sign-in.
      }
    }
    const location = `${appOrigin}${utsStartHref({ callbackPath })}`;
    // NextAuth's client `signIn` posts `json=true` and follows the `url` it answers.
    return request.method === 'POST' &&
      (form?.get('json') === 'true' || request.headers.has('x-auth-return-redirect'))
      ? browserSessionResponse({ status: 200, json: { url: location } })
      : browserSessionResponse({ status: 303, location });
  }
  const scoped = await isScoped();
  const link =
    provider !== undefined &&
    (action === 'signin' || (action === 'callback' && hasScopedOAuthAttempt(cookie)));
  // A magic link (or support recovery link) finishes on NextAuth's email credentials callback,
  // inside an `issue` attempt on the browser's own authority, as the credentials provider requires.
  // A browser whose binding ended (signed out) signs in afresh like an unbound one; a browser still
  // holding a session keeps its reauthentication, so a link never switches its account.
  const magicLink =
    action === 'callback' &&
    provider === 'email' &&
    request.method === 'POST' &&
    (!scoped || (await browserAuthority()).kind === 'ended');
  if (!scoped && !link && !magicLink && action === 'callback') {
    return browserProblemResponse({
      status: 400,
      title: 'The sign-in moved',
      message: 'The sign-in moved. Start the sign-in again.',
      tone: 'error',
      primaryAction: { kind: 'link', label: 'Start sign-in again', href: '/users/sign_in' },
      secondaryAction: { label: 'Return to Kilo', href: '/' },
    });
  }

  // A sign-in completed by this request sets the browser device cookie on
  // the response NextAuth builds.
  const openAiStart = scopedOpenAi ? request.nextUrl.clone() : null;
  if (openAiStart !== null) openAiStart.search = '';
  const authRequest =
    openAiStart === null
      ? stripGitHubIssParam(request)
      : new NextRequest(openAiStart, request.clone());
  return withWebSignInDevice(
    request,
    async () => {
      if (!scoped && !link && !magicLink) return nextAuthHttpHandler(authRequest, context);
      const response = await withLegacyBrowserAttempt(
        request,
        nextauth,
        async (attempt, secure = false) => {
          if (attempt === undefined) {
            return scopedOpenAi
              ? request.method === 'GET'
                ? signInNotConfirmedResponse()
                : browserSessionResponse({ status: 503 })
              : nextAuthHttpHandler(authRequest, context);
          }
          return nextAuthHttpHandler(authRequest, context, options =>
            legacyOAuthAttemptOptions(options, attempt, secure)
          );
        },
        magicLink ? 'issue' : link ? 'link' : 'reauth'
      );
      const environment = utsBrowserSessionEnvironment();
      return environment === null ||
        cookieValues(cookie, browserSessionCookieNames(environment).session).length === 0
        ? response
        : replacingStaleUtsSession(request, response);
    },
    issuesNextAuthSession
  );
}

function hasUnsafeHeaderCharacters(value: string): boolean {
  return /[^\x20-\x7e]/.test(value);
}

function expiredNextAuthSessionCookieBaseNames(response: Response): Set<string> {
  const baseNames = new Set<string>();
  for (const setCookie of response.headers.getSetCookie()) {
    if (nextAuthSessionCookieWrite(setCookie) !== 'expire') continue;
    const name = setCookie.slice(0, setCookie.indexOf('=')).trim();
    baseNames.add(name.replace(/\.\d+$/, ''));
  }
  return baseNames;
}

function decodeCookieValue(raw: string): string {
  const unquoted =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (!unquoted.includes('%')) return unquoted;
  try {
    return decodeURIComponent(unquoted);
  } catch {
    return unquoted;
  }
}

function nextAuthSessionCookieTokens(cookieHeader: string | null, baseName: string): string[] {
  if (cookieHeader === null) return [];
  const tokens: string[] = [];
  const firstChunks = new Map<number, string>();
  const lastChunks = new Map<number, string>();
  const chunkPrefix = `${baseName}.`;
  for (const pair of cookieHeader.split(';')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    const name = pair.slice(0, separator).trim();
    if (name !== baseName && !name.startsWith(chunkPrefix)) continue;
    const value = decodeCookieValue(pair.slice(separator + 1).trim());
    if (name === baseName) {
      if (value !== '') tokens.push(value);
      continue;
    }
    const indexText = name.slice(chunkPrefix.length);
    if (/^\d+$/.test(indexText)) {
      const index = Number(indexText);
      if (!firstChunks.has(index)) firstChunks.set(index, value);
      lastChunks.set(index, value);
    }
  }
  for (const chunks of [firstChunks, lastChunks]) {
    if (chunks.size === 0) continue;
    const joined = [...chunks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value)
      .join('');
    if (joined !== '') tokens.push(joined);
  }
  return tokens;
}

/**
 * When NextAuth's `POST /api/auth/signout` has verified CSRF and is expiring a legacy session
 * cookie, revoke any named `webSessionId` carried by that cookie before returning the
 * cookie-clearing response. A failed signer read or revocation answers 503 without clearing the
 * cookie so the caller can retry rather than leaving a copied JWT live behind an expired cookie.
 * Pre-claim ID-less legacy JWTs carry no `webSessionId` and keep clearing cookies without rotating
 * the account pepper.
 */
async function revokingNamedLegacySignOut(
  request: NextRequest,
  response: Response
): Promise<Response> {
  const baseNames = expiredNextAuthSessionCookieBaseNames(response);
  if (baseNames.size === 0) return response;

  const cookieHeader = request.headers.get('cookie');
  const candidates: string[] = [];
  for (const baseName of baseNames) {
    candidates.push(...nextAuthSessionCookieTokens(cookieHeader, baseName));
  }
  if (candidates.length === 0) return response;

  const sessionOptions = await readSessionAuthOptions().then(
    options => ({ ok: true as const, options }),
    (error: unknown) => ({ ok: false as const, error })
  );
  if (!sessionOptions.ok) {
    void response.body?.cancel().catch(() => undefined);
    return browserSessionResponse({
      status: 503,
      json: { error: 'revocation_unavailable', retryable: true },
      retryAfterSeconds:
        sessionOptions.error instanceof SessionCheckUnavailableError
          ? sessionOptions.error.retryAfterSeconds
          : null,
    });
  }
  const { options } = sessionOptions;

  const revokedIds = new Set<string>();
  for (const token of new Set(candidates)) {
    const decoded = await options.jwt.decode({ token, secret: options.secret }).catch(() => null);
    const parsed = NamedLegacySignOutTokenSchema.safeParse(decoded);
    if (!parsed.success) continue;
    const key = `${parsed.data.kiloUserId}\0${parsed.data.webSessionId}`;
    if (revokedIds.has(key)) continue;
    if (!(await revokeLocalWebSession(parsed.data.kiloUserId, parsed.data.webSessionId))) {
      void response.body?.cancel().catch(() => undefined);
      return browserSessionResponse({
        status: 503,
        json: { error: 'revocation_unavailable', retryable: true },
      });
    }
    revokedIds.add(key);
  }
  return response;
}

/**
 * Every `/api/auth/callback/*` answer — the styled HTML errors, a NextAuth redirect, or the
 * JSON `{ url }` a POST callback returns — refuses framing and leaks no referrer. The generic
 * header rules exclude callback paths (their HTML pages own strict values), so the route sets
 * these itself whenever the response did not already; body and status never change.
 */
async function handleRequest(
  request: NextRequest,
  context: { params: Promise<{ nextauth: string[] }> }
) {
  const { nextauth } = await context.params;
  const [action, provider] = nextauth;
  if (action === 'factory' || (action === 'session' && nextauth.length !== 1)) {
    return new Response(null, { status: 404 });
  }
  // NextAuth v4 puts the decoded error query value or second path segment directly in Location.
  if (
    action === 'error' &&
    request.method === 'GET' &&
    ((provider !== undefined && hasUnsafeHeaderCharacters(provider)) ||
      request.nextUrl.searchParams.getAll('error').some(hasUnsafeHeaderCharacters))
  ) {
    return new Response('Bad Request', { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  let response: Response | undefined;
  let boundedPostBytes: Uint8Array | null = null;
  if (request.method === 'POST') {
    const contentLength = request.headers.get('content-length');
    if (
      contentLength !== null &&
      /^\d+$/.test(contentLength) &&
      Number(contentLength) > MAX_POST_BODY_BYTES
    ) {
      void request.body?.cancel().catch(() => undefined);
      response = browserSessionResponse({ status: 413, json: { error: 'PAYLOAD_TOO_LARGE' } });
    } else if (request.body !== null) {
      const clonedBody = request.clone().body;
      const read =
        clonedBody === null
          ? { ok: true as const, bytes: new Uint8Array(0) }
          : await readBoundedBody(clonedBody, MAX_POST_BODY_BYTES, {
              signal: request.signal,
              deadlineMs: DEFAULT_BOUNDED_BODY_DEADLINE_MS,
            });
      if (!read.ok) {
        void request.body.cancel().catch(() => undefined);
        response =
          read.reason === 'too_large'
            ? browserSessionResponse({ status: 413, json: { error: 'PAYLOAD_TOO_LARGE' } })
            : browserSessionResponse({ status: 400, json: { error: 'Invalid request body' } });
      } else {
        boundedPostBytes = read.bytes;
      }
    }
  }

  const cookie = request.headers.get('cookie');
  let authorityRead: Promise<BrowserAuthorityRead> | undefined;
  const browserAuthority = () =>
    (authorityRead ??= readBrowserAuthority(
      cookie,
      isSecureBrowserAuthority(browserSessionSetupOrNull())
    ));
  let scopedRead: Promise<boolean> | undefined;
  const isScoped = () =>
    (scopedRead ??= hasScopedBrowserAuthority(cookie)
      ? Promise.resolve(true)
      : hasBrowserBinding(cookie)
        ? browserAuthority().then(selected => selected.kind !== 'initial')
        : Promise.resolve(false));
  // A sign-up magic link sent before this deployment cannot finish on the retired bridge: restart
  // at the create entry without settling anything, ahead of the credentials-callback refusal it
  // would otherwise meet. The client that exchanges it expects JSON `url`. The old signup bridge
  // admitted an `ended` authority, and an orphan authority cookie reads as `unbound`; both are
  // signed out, like no authority at all.
  if (
    response === undefined &&
    provider === 'email' &&
    (action === 'signin' || action === 'callback') &&
    servesUtsBrowserSignIn()
  ) {
    const retired = await retiredSignupEmailLink(request);
    if (retired !== null) {
      const held = hasScopedBrowserAuthority(cookie) || hasBrowserBinding(cookie);
      const selected = held ? await browserAuthority() : null;
      if (
        selected === null ||
        selected.kind === 'initial' ||
        selected.kind === 'ended' ||
        selected.kind === 'unbound' ||
        selected.kind === 'stale'
      ) {
        response =
          request.method === 'GET'
            ? browserSessionResponse({ status: 303, location: retired })
            : browserSessionResponse({ status: 200, json: { url: retired } });
      }
    }
  }
  if (response === undefined && action === 'signout' && (await isScoped())) {
    response = NextResponse.json({ error: 'browser_action_unavailable' }, { status: 409 });
  }
  if (
    response === undefined &&
    request.method === 'GET' &&
    action === 'callback' &&
    (provider === 'email' || provider === 'passkey')
  ) {
    // NextAuth v4 returns 500 for unsupported GET callbacks to credentials providers.
    response = new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  }
  if (!response && (await isMalformedJsonPost(request, boundedPostBytes))) {
    response = NextResponse.json(
      { error: 'Invalid JSON' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const rawAnswer = response ?? (await handlerInner(request, context, isScoped, browserAuthority));
  const answer =
    response === undefined && request.method === 'POST' && action === 'signout'
      ? await revokingNamedLegacySignOut(request, rawAnswer)
      : rawAnswer;
  if (nextauth[0] === 'callback') {
    const needsXfo = !answer.headers.has('x-frame-options');
    const needsRp = !answer.headers.has('referrer-policy');
    if (needsXfo || needsRp) {
      const headers = new Headers(answer.headers);
      if (needsXfo) headers.set('X-Frame-Options', 'DENY');
      if (needsRp) headers.set('Referrer-Policy', 'no-referrer');
      return new Response(answer.body, {
        status: answer.status,
        statusText: answer.statusText,
        headers,
      });
    }
  }
  return answer;
}

/**
 * NextAuth v4 parses a POST body it labels `application/json` with an unguarded `req.json()`,
 * so a malformed or empty body would surface as a 500. A body that is not valid JSON is the
 * client's error.
 */
async function isMalformedJsonPost(
  request: NextRequest,
  boundedBytes: Uint8Array | null = null
): Promise<boolean> {
  if (request.method !== 'POST') return false;
  if (!request.headers.get('content-type')?.includes('application/json')) return false;
  try {
    const text =
      boundedBytes !== null ? new TextDecoder().decode(boundedBytes) : await request.clone().text();
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

async function handler(request: NextRequest, context: { params: Promise<{ nextauth: string[] }> }) {
  return withAfterSignInAttributionProof(request, () => handleRequest(request, context));
}

export { handler as GET, handler as POST };
