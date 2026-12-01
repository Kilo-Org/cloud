import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { NextAuthOptions } from 'next-auth';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { guidedWorkosProfile } from '@/lib/auth/guided-migration-workos';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginRequest,
  isAppOriginSubmission,
  nextAuthSessionCookieWrite,
  safeReturnPath,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  browserReservationIsLive,
  consumeBrowserContinuation,
  consumeOpenAiConnectIntent,
  createBrowserBinding,
  createLegacyBrowserBinding,
  readBrowserAuthority,
  readBrowserContinuation,
  readOpenAiConnectIntent,
  replaceOAuthStartWithVerification,
  recoverBrowserAuthority,
  releaseBrowserAuthority,
  reserveBrowserAuthority,
  storeBrowserContinuation,
  staleBrowserAuthorityCookies,
  type BrowserAuthority,
  type OpenAiConnectSessionProof,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import {
  OPENAI_IDENTITY_SCOPE,
  OPENAI_ISSUER,
  OPENAI_RESOURCE,
  OPENAI_TOKEN_SHARING_SCOPE,
} from '@kilocode/web-shared/lib/auth/openai/config';
import { isLinkingWebSession, peekAccountLinkingSession } from '@/lib/account-linking-session';
import {
  guardNextAuthLogger,
  withScopedOpenAiNextAuthLogging,
} from '@kilocode/web-shared/lib/auth/next-auth-logger';
import { authAuditRequestFromCurrentRequest, recordAuthEvent } from '@/lib/auth/auth-audit';
import { runAfterResponse } from '@/lib/after-response';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  assignBrowserSessionCohort,
  browserSessionCohortStage,
  mintBrowserCohortLaunch,
} from '@/lib/auth/browser-session-cohort';
import { isGuidedLegacyReturn } from '@/lib/auth/guided-migration-config';
import { PENDING_LINK_COOKIE } from '@/lib/auth/pending-link';

export const LEGACY_BROWSER_CONFIRM_PATH = '/users/sign_in/finish';
export const LEGACY_OAUTH_PKCE_COOKIE = `${NEXTAUTH_URL?.startsWith('https://') ? '__Secure-' : ''}next-auth.pkce.code_verifier`;

const OAUTH_LIFETIME_SECONDS = 600;
const oauthProviders = z.enum([
  'apple',
  'google',
  'anaconda',
  'github',
  'gitlab',
  'linkedin',
  'discord',
  'claude',
  'openai',
  'workos',
]);
const credentialProviders = z.enum(['email', 'fake-login']);
const pendingCookie = 'kilo-web-sign-in-proof';
const receiptPattern = /^[A-Za-z0-9_-]{43}$/;
const attemptIdSchema = z.uuid();
const openAiLinkKind = z.enum(['link', 'connect']);
const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);
const openAiLinkSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('link'), fingerprint: fingerprintSchema }),
  z.strictObject({
    kind: z.literal('connect'),
    fingerprint: fingerprintSchema,
    intentId: z.uuid(),
  }),
]);
const oauthStartSchema = z.strictObject({
  provider: oauthProviders,
  id: attemptIdSchema,
  returnPath: z.string().refine(value => safeReturnPath(value) !== null),
  mode: z.enum(['issue', 'reauth']),
  openAiLink: openAiLinkSchema.optional(),
  /**
   * The D136 route chosen before this attempt started. Absent when no cohort stage is on, so a
   * deployment with the switch off stores exactly the facts it stored before.
   */
  cohort: z.enum(['uts', 'legacy']).optional(),
});
/**
 * Providers whose fresh sign-in a cohort stage may start through UTS: only the hosted flows UTS
 * serves today. SSO, BYOK/linking and every other provider stay legacy.
 */
const cohortProviders: Readonly<Record<string, true>> = {
  google: true,
  github: true,
  gitlab: true,
  linkedin: true,
  discord: true,
};
type OAuthStart = z.infer<typeof oauthStartSchema>;
type OAuthAttempt = Pick<OAuthStart, 'id' | 'provider' | 'openAiLink' | 'returnPath'>;

const providerSchema = z.union([oauthProviders, credentialProviders]);
export const legacyBrowserFactsSchema = z.strictObject({
  account: z.strictObject({
    google_user_email: z.string(),
    google_user_name: z.string(),
    google_user_image_url: z.string(),
    hosted_domain: z.string().nullable(),
    provider: providerSchema,
    provider_account_id: z.string(),
    display_name: z.string().nullable().optional(),
  }),
  verifiedEmail: z.boolean(),
  githubMailboxProof: z.boolean().nullable(),
  utsImportObservation: z.unknown().optional(),
  returnPath: z.string(),
  scopedReauth: z.literal(true).optional(),
  guidedWorkosProfile: guidedWorkosProfile.optional(),
});
export type LegacyBrowserFacts = z.infer<typeof legacyBrowserFactsSchema>;

type AttemptContext = {
  request: NextRequest;
  original: BrowserAuthority | null;
  savedStart: { binding_hash: string; generation: string; correlation: string } | null;
  returnPath?: string;
  provider: string;
  secure: boolean;
  mode: OAuthStart['mode'];
  openAiLink?: OAuthStart['openAiLink'];
  setProofCookie?: string;
};
const attempts = new AsyncLocalStorage<AttemptContext>();

export function legacyBrowserAttempt(): AttemptContext | undefined {
  return attempts.getStore();
}

export async function claimOpenAiLink(
  attempt: AttemptContext,
  userId: string,
  connectSession?: OpenAiConnectSessionProof
): Promise<boolean> {
  if (!attempt.openAiLink || !attempt.original || !attempt.savedStart) return false;
  if (attempt.openAiLink.kind === 'connect') {
    if (connectSession === undefined) return false;
    return consumeOpenAiConnectIntent(
      attempt.savedStart.correlation,
      attempt.original,
      attempt.openAiLink.intentId,
      userId,
      connectSession
    );
  }
  return Boolean(
    await consumeBrowserContinuation(
      attempt.savedStart.correlation,
      attempt.original,
      'oauth_start',
      null
    )
  );
}

export function pendingLegacyBrowserProof(
  cookieHeader: string | null,
  secure: boolean,
  generation: string,
  attemptId: string | null
): string | null {
  if (!attemptIdSchema.safeParse(attemptId).success) return null;
  const name = `${secure ? '__Host-' : ''}${pendingCookie}-${generation}-${attemptId}`;
  const [receipt, duplicate] = cookieValues(cookieHeader, name);
  return duplicate === undefined && receipt !== undefined && receiptPattern.test(receipt)
    ? receipt
    : null;
}

export async function parkLegacyBrowserVerification(
  facts: LegacyBrowserFacts,
  captchaGuid: string | null,
  userId: string | null
): Promise<string | null> {
  const attempt = legacyBrowserAttempt();
  if (!attempt || attempt.openAiLink || facts.account.provider !== attempt.provider) return null;
  const original = attempt.original ?? attempt.savedStart;
  if (original === null) return null;
  const proof = randomBytes(32).toString('base64url');
  const attemptId = crypto.randomUUID();
  const verifiedFacts = {
    ...facts,
    returnPath: attempt.returnPath ?? facts.returnPath,
    ...(attempt.mode === 'reauth' ? { scopedReauth: true as const } : {}),
  } satisfies LegacyBrowserFacts;
  if (attempt.savedStart !== null) {
    if (
      !(await replaceOAuthStartWithVerification(
        attempt.savedStart.correlation,
        proof,
        original,
        verifiedFacts,
        captchaGuid,
        userId
      ))
    ) {
      return null;
    }
  } else {
    await storeBrowserContinuation(proof, original, {
      kind: 'legacy_sign_in',
      facts: verifiedFacts,
      captcha_guid: captchaGuid,
      user_id: userId,
    });
  }
  const name = `${attempt.secure ? '__Host-' : ''}${pendingCookie}-${original.generation}-${attemptId}`;
  attempt.setProofCookie = `${name}=${proof}; Path=/; Max-Age=120; HttpOnly; SameSite=Lax${attempt.secure ? '; Secure' : ''}`;
  return `${LEGACY_BROWSER_CONFIRM_PATH}?attempt=${attemptId}`;
}

function withCookies(
  response: Response,
  values: readonly string[],
  stripExisting = false
): Response {
  if (values.length === 0 && !stripExisting) return response;
  const headers = new Headers(response.headers);
  if (stripExisting) headers.delete('set-cookie');
  for (const value of values) headers.append('set-cookie', value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type OAuthProvider = z.infer<typeof oauthProviders>;
function correlationKey(provider: OAuthProvider, state: string | undefined): string | null {
  if (state === undefined || !/^[a-zA-Z0-9_-]{16,128}$/.test(state)) return null;
  return createHash('sha256')
    .update(`kilo-web:legacy-oauth-start:v2:${provider}\0`)
    .update(state)
    .digest('hex');
}

function onlyString(values: unknown[]): string | undefined {
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : undefined;
}

function oauthCookieName(attempt: OAuthAttempt, secure: boolean, kind: string): string {
  const host = secure || (attempt.provider === 'apple' && (kind === 'state' || kind === 'pkce'));
  return `${host ? '__Host-' : ''}kilo-web-oauth-${attempt.id}-${kind}`;
}

export function hasScopedOAuthAttempt(cookieHeader: string | null): boolean {
  return (
    cookieHeader !== null &&
    /(?:^|;)\s*(?:__Host-)?kilo-web-oauth-[0-9a-f-]+-(?:state|pkce|nonce|return)=/i.test(
      cookieHeader
    )
  );
}

export function legacyOAuthAttemptOptions(
  base: NextAuthOptions,
  attempt: OAuthAttempt,
  secure: boolean
): NextAuthOptions {
  const apple = attempt.provider === 'apple';
  const option = (kind: string, sameSite: 'lax' | 'none', cookieSecure = secure) => ({
    name: oauthCookieName(attempt, secure, kind),
    options: {
      httpOnly: true,
      sameSite,
      path: '/',
      secure: cookieSecure,
      maxAge: OAUTH_LIFETIME_SECONDS,
    },
  });
  return {
    ...base,
    ...(attempt.provider === 'openai'
      ? { debug: false, logger: guardNextAuthLogger(base.logger ?? {}) }
      : {}),
    providers:
      apple || attempt.provider === 'openai'
        ? base.providers.map<NextAuthOptions['providers'][number]>(provider => {
            if (provider.type !== 'oauth' || provider.id !== attempt.provider) return provider;
            if (apple) return { ...provider, checks: ['pkce', 'state'] };
            const connect = attempt.openAiLink?.kind === 'connect';
            return {
              ...provider,
              authorization: {
                params: {
                  scope: connect ? OPENAI_TOKEN_SHARING_SCOPE : OPENAI_IDENTITY_SCOPE,
                  resource: OPENAI_RESOURCE,
                  ...(connect ? { force_reconsent: 'true' } : {}),
                },
              },
            };
          })
        : base.providers,
    cookies: {
      ...base.cookies,
      state: option('state', apple ? 'none' : 'lax', apple || secure),
      pkceCodeVerifier: option('pkce', apple ? 'none' : 'lax', apple || secure),
      nonce: option('nonce', 'lax'),
      callbackUrl: option('return', 'lax'),
    },
  };
}

async function callbackOAuthKey(
  provider: OAuthProvider,
  request: NextRequest
): Promise<string | null> {
  const params =
    request.method === 'POST' ? await request.clone().formData() : request.nextUrl.searchParams;
  return correlationKey(provider, onlyString(params.getAll('state')));
}

/**
 * The subject of a verified staff browser, or null. The id comes from the server-bound browser
 * authority and the staff policy, so a typed email or a query value can never grant the cohort.
 */
async function staffBrowserSubject(userId: string | null): Promise<string | null> {
  if (userId === null) return null;
  try {
    const user = await findUserById(userId);
    return user?.is_admin === true ? user.id : null;
  } catch {
    return null;
  }
}

type LegacyBrowserHandler = (oauth?: OAuthAttempt, secure?: boolean) => Promise<Response>;
type RecoverySettlement = {
  readCookies?: readonly string[];
  recovered?: {
    setCookies: readonly string[];
    handoff?: { response: Response; proofCookie?: string };
  };
};

export async function withLegacyBrowserAttempt(
  request: NextRequest,
  path: string[],
  handle: LegacyBrowserHandler,
  mode: OAuthStart['mode'] = 'issue'
): Promise<Response> {
  const settlement: RecoverySettlement = {};
  const run = () => runLegacyBrowserAttempt(request, path, handle, mode, settlement);
  let recordedCallbackFailure = false;
  const response = await (path[1] === 'openai'
    ? withScopedOpenAiNextAuthLogging(run, code => {
        if (path[0] !== 'callback' || recordedCallbackFailure) return;
        const failureReason =
          code === 'OAUTH_CALLBACK_HANDLER_ERROR'
            ? 'provider_error'
            : code === 'OAUTH_CALLBACK_ERROR' || code === 'OAUTH_PARSE_PROFILE_ERROR'
              ? 'oauth_callback_error'
              : null;
        if (failureReason === null) return;
        recordedCallbackFailure = true;
        const attribution = authAuditRequestFromCurrentRequest();
        void runAfterResponse(async () => {
          await recordAuthEvent(await attribution, {
            action: 'auth.sign_in',
            outcome: 'failure',
            method: 'openai',
            failureReason,
          });
        });
      })
    : run());
  const { recovered } = settlement;
  if (recovered === undefined) return withCookies(response, settlement.readCookies ?? []);
  const { handoff, setCookies } = recovered;
  if (handoff?.response !== response) return withCookies(response, setCookies, true);
  return withCookies(
    response,
    handoff.proofCookie === undefined ? setCookies : [handoff.proofCookie, ...setCookies]
  );
}

async function runLegacyBrowserAttempt(
  request: NextRequest,
  path: string[],
  handle: LegacyBrowserHandler,
  mode: OAuthStart['mode'],
  settlement: RecoverySettlement
): Promise<Response> {
  const [action, provider = ''] = path;
  const oauth = oauthProviders.safeParse(provider);
  const credentials = credentialProviders.safeParse(provider).success;
  const openai = provider === 'openai';
  const setup = browserSessionSetup(undefined, undefined, mode === 'reauth' ? 'existing' : 'issue');
  if (setup === null) return browserSessionResponse({ status: 503 });
  const secure = setup.appOrigin.startsWith('https://');
  const cookieHeader = request.headers.get('cookie');
  const isOrigin = isAppOriginSubmission(setup, request);
  const unavailable = () =>
    browserSessionResponse({
      status: 503,
      json: { url: `${setup.appOrigin}/users/sign_in?error=SIGN-IN-UNFINISHED` },
    });
  try {
    if ((mode === 'reauth' || openai) && request.headers.has('authorization')) return unavailable();
    if (openai && (mode !== 'issue' || path.length !== 2)) return unavailable();
    if (mode === 'issue' && action === 'csrf' && isOrigin) {
      const selected = await readBrowserAuthority(cookieHeader, secure);
      settlement.readCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
      if (selected.kind === 'unavailable') return unavailable();
      const response = await handle();
      if (!response.ok || selected.kind !== 'unbound') return response;
      if (
        !request.headers.has('authorization') &&
        cookieValues(cookieHeader, setup.cookies.session).length === 0 &&
        cookieHeader?.split(';').some(pair => nextAuthSessionCookieWrite(pair) === 'issue')
      ) {
        const session = await getUserFromSessionForCredentialIssuance();
        if (session.user && session.webSessionId && session.browserSessionFamily !== 'uts') {
          const binding = await createLegacyBrowserBinding(secure, {
            userId: session.user.id,
            webSessionId: session.webSessionId,
            webSessionPepper: session.webSessionPepper ?? null,
          });
          return withCookies(response, [binding]);
        }
      }
      return withCookies(response, [await createBrowserBinding(secure)]);
    }
    if (action === 'signin' && oauth.success) {
      if (!isOrigin || (openai && request.method !== 'POST')) return unavailable();
      const selected = await readBrowserAuthority(cookieHeader, secure);
      settlement.readCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
      if (mode === 'reauth' && selected.kind !== 'ended') return unavailable();
      if (
        selected.kind === 'unbound' ||
        selected.kind === 'unavailable' ||
        selected.kind === 'missing_credential'
      )
        return unavailable();
      const recovered =
        selected.kind === 'recoverable'
          ? await recoverBrowserAuthority(selected, cookieHeader, secure)
          : undefined;
      if (recovered !== undefined) settlement.recovered = { setCookies: recovered.setCookies };
      const authority = selected.kind === 'recoverable' ? recovered?.authority : selected.authority;
      if (authority === undefined || browserReservationIsLive(authority)) return unavailable();
      const body =
        request.method === 'POST'
          ? await request
              .clone()
              .formData()
              .catch(() => null)
          : null;
      let returnPath = legacyBrowserReturnPath(
        body === null ? undefined : onlyString(body.getAll('callbackUrl')),
        setup.appOrigin
      );
      let openAiLink: OAuthStart['openAiLink'];
      let connectUserId: string | undefined;
      if (openai) {
        if (body === null || request.nextUrl.pathname !== '/api/auth/signin/openai')
          return unavailable();
        // The NextAuth authorization query is never a trusted statement of intent.
        const requested = body.getAll('openAiIntent');
        if (requested.length !== 0) {
          const kind = openAiLinkKind.safeParse(onlyString(requested));
          if (!kind.success) return unavailable();
          const pending = await peekAccountLinkingSession();
          if (
            pending?.session.targetProvider !== 'openai' ||
            pending.session.openAiIntent !== kind.data
          )
            return unavailable();
          const { session, fingerprint } = pending;
          if (kind.data === 'link' && session.organizationId !== undefined) return unavailable();
          const principal = await getUserFromSessionForCredentialIssuance();
          if (
            principal.user?.id !== session.existingUserId ||
            !isLinkingWebSession(session, principal.webSessionId)
          )
            return unavailable();
          if (kind.data === 'link') {
            openAiLink = { kind: 'link', fingerprint };
          } else {
            if (session.openAiIntentId === undefined) return unavailable();
            const intent = await readOpenAiConnectIntent(session.openAiIntentId);
            if (
              intent?.user_id !== session.existingUserId ||
              intent.binding_hash !== authority.binding_hash ||
              intent.generation !== authority.generation
            )
              return unavailable();
            openAiLink = { kind: 'connect', fingerprint, intentId: session.openAiIntentId };
            connectUserId = session.existingUserId;
            returnPath = session.organizationId
              ? `/organizations/${session.organizationId}/byok`
              : '/byok';
          }
        }
      }
      let cohort: OAuthStart['cohort'];
      if (mode === 'issue' && !openai) {
        const stage = browserSessionCohortStage();
        const returned = URL.parse(returnPath, setup.appOrigin)?.searchParams;
        const signup = returned?.get('signup') === 'true';
        // A device request and a pending link continue work the visitor already started, and an
        // organization's SSO entry must keep its connection: all stay on the route that serves them.
        const deviceConfirmation =
          returned?.get('callbackPath')?.startsWith('/device-auth') === true;
        const pendingLink = cookieValues(cookieHeader, PENDING_LINK_COOKIE).length > 0;
        if (
          stage !== 'off' &&
          cohortProviders[oauth.data] === true &&
          !signup &&
          !deviceConfirmation &&
          !pendingLink &&
          !isGuidedLegacyReturn(returnPath)
        ) {
          // Staff is a verified identity fact from the server-bound authority, never the typed
          // email. Everything else is a stable, server-assigned browser bucket.
          const staff = await staffBrowserSubject(
            selected.kind === 'current' ? authority.user_id : null
          );
          const assignment = assignBrowserSessionCohort({
            stage,
            secure,
            cookieHeader,
            staff: staff !== null,
            holder: selected.kind === 'current' && authority.family === 'uts',
          });
          if (assignment.cohort === 'uts' && assignment.id !== null) {
            const launch = mintBrowserCohortLaunch({
              secure,
              secret: await readNextAuthSecret(),
              cohortId: assignment.id,
              subject: staff,
              returnPath,
            });
            const routed = withCookies(
              Response.json({
                url: `/api/auth/uts/start?${new URLSearchParams({ callbackPath: returnPath })}`,
              }),
              [...(assignment.setCookie === undefined ? [] : [assignment.setCookie]), launch]
            );
            // A settled recovery owns this response's cookies; keep the routing cookies with it.
            if (settlement.recovered !== undefined) {
              settlement.recovered.handoff = { response: routed };
            }
            return routed;
          }
          cohort = 'legacy';
        }
      }
      const started: OAuthStart = {
        id: crypto.randomUUID(),
        provider: oauth.data,
        returnPath,
        mode,
        ...(openAiLink ? { openAiLink } : {}),
        ...(cohort === undefined ? {} : { cohort }),
      };
      const response = await handle(started, secure);
      const openAiCookies = openai ? response.headers.getSetCookie() : undefined;
      if (openAiCookies?.some(value => nextAuthSessionCookieWrite(value) === 'issue'))
        return unavailable();
      let location = response.headers.get('location');
      if (location === null && response.ok) {
        const result = z.object({ url: z.string() }).safeParse(
          await response
            .clone()
            .json()
            .catch(() => null)
        );
        location = result.success ? result.data.url : null;
      }
      if (location !== null && response.status < 400) {
        const target = new URL(location, setup.appOrigin);
        if (target.origin !== setup.appOrigin) {
          if (openai && target.origin !== OPENAI_ISSUER) return unavailable();
          const key = correlationKey(oauth.data, onlyString(target.searchParams.getAll('state')));
          const cookies = openAiCookies ?? response.headers.getSetCookie();
          const checks = openai ? ['state', 'pkce', 'nonce'] : ['state'];
          if (
            key === null ||
            checks.some(kind => {
              const prefix = `${oauthCookieName(started, secure, kind)}=`;
              return cookies.filter(value => value.startsWith(prefix)).length !== 1;
            })
          )
            return unavailable();
          await storeBrowserContinuation(
            key,
            authority,
            {
              kind: 'oauth_start',
              facts: started,
              ...(connectUserId === undefined ? {} : { user_id: connectUserId }),
            },
            OAUTH_LIFETIME_SECONDS
          );
          if (settlement.recovered !== undefined) settlement.recovered.handoff = { response };
        }
      }
      return response;
    }
    if (action === 'callback' && provider === 'passkey') return unavailable();
    if (action !== 'callback' || (!oauth.success && !credentials)) {
      return mode === 'reauth' || openai ? unavailable() : handle();
    }
    let original: BrowserAuthority | null = null;
    let savedStart: AttemptContext['savedStart'] = null;
    let credentialReservation: string | null = null;
    let oauthAttempt: OAuthAttempt | undefined;
    let returnPath: string | undefined;
    if (oauth.success) {
      if (
        !isAppOriginRequest(setup, request, new URL(request.url)) ||
        request.nextUrl.pathname !== `/api/auth/callback/${oauth.data}` ||
        (oauth.data === 'apple' && request.method !== 'POST') ||
        (openai && request.method !== 'GET')
      )
        return unavailable();
      if (openai) {
        const query = request.nextUrl.searchParams;
        const codes = query.getAll('code');
        const errors = query.getAll('error');
        if (codes.length + errors.length !== 1 || !(codes[0] || errors[0])) return unavailable();
      }
      const correlation = await callbackOAuthKey(oauth.data, request);
      if (correlation === null) return unavailable();
      const row = await readBrowserContinuation(correlation, 'oauth_start');
      if (row === undefined) return unavailable();
      const facts = oauthStartSchema.safeParse(row.facts);
      if (!facts.success || facts.data.provider !== oauth.data || facts.data.mode !== mode)
        return unavailable();
      // An attempt the cohort started through UTS never completes on the legacy callback.
      if (facts.data.cohort === 'uts') return unavailable();
      if (facts.data.openAiLink && !openai) return unavailable();
      oauthAttempt = facts.data;
      for (const kind of ['state', 'pkce', 'nonce', 'return']) {
        const name = oauthCookieName(oauthAttempt, secure, kind);
        const values = cookieValues(cookieHeader, name);
        const required = kind === 'state' || (openai && (kind === 'pkce' || kind === 'nonce'));
        if (values.length > 1 || (required && values.length !== 1)) return unavailable();
      }
      savedStart = { binding_hash: row.binding_hash, generation: row.generation, correlation };
      returnPath = facts.data.returnPath;
      if (facts.data.openAiLink) {
        const selected = await readBrowserAuthority(cookieHeader, secure);
        if (
          (selected.kind !== 'initial' && selected.kind !== 'current') ||
          selected.authority.binding_hash !== row.binding_hash ||
          selected.authority.generation !== row.generation
        )
          return unavailable();
        original = selected.authority;
      }
    } else {
      if (!isOrigin || request.method !== 'POST') return unavailable();
      const selected = await readBrowserAuthority(cookieHeader, secure);
      settlement.readCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
      if (mode === 'reauth' && selected.kind !== 'ended') return unavailable();
      if (
        selected.kind === 'unbound' ||
        selected.kind === 'unavailable' ||
        selected.kind === 'missing_credential'
      )
        return unavailable();
      if (selected.kind === 'recoverable') {
        const recovered = await recoverBrowserAuthority(selected, cookieHeader, secure);
        if (recovered === undefined) return unavailable();
        original = recovered.authority;
        settlement.recovered = { setCookies: recovered.setCookies };
      } else {
        original = selected.authority;
      }
      if (original === null || browserReservationIsLive(original)) return unavailable();
      credentialReservation = randomBytes(32).toString('base64url');
      if (
        !(await reserveBrowserAuthority(
          original.binding_hash,
          original.generation,
          credentialReservation,
          'issue'
        ))
      ) {
        return unavailable();
      }
    }
    const attempt: AttemptContext = {
      request,
      original,
      savedStart,
      provider,
      returnPath,
      secure,
      mode,
      openAiLink: oauthAttempt?.openAiLink,
    };
    try {
      const response = await attempts.run(attempt, () => handle(oauthAttempt, secure));
      if (
        response.status >= 500 ||
        response.headers.getSetCookie().some(value => nextAuthSessionCookieWrite(value) === 'issue')
      )
        return unavailable();
      if (attempt.setProofCookie === undefined) return response;
      if (settlement.recovered === undefined)
        return withCookies(response, [attempt.setProofCookie]);
      if (response.status < 400) {
        settlement.recovered.handoff = { response, proofCookie: attempt.setProofCookie };
      }
      return response;
    } finally {
      if (original !== null && credentialReservation !== null) {
        await releaseBrowserAuthority(original, credentialReservation);
      }
    }
  } catch {
    return unavailable();
  }
}

export function legacyBrowserReturnPath(candidate: string | undefined, origin: string): string {
  if (candidate === undefined) return '/users/after-sign-in';
  const url = URL.parse(candidate, origin);
  if (url === null || url.origin !== origin) return '/users/after-sign-in';
  return safeReturnPath(`${url.pathname}${url.search}`) ?? '/users/after-sign-in';
}
