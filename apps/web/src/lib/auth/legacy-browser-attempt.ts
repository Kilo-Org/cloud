import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginSubmission,
  nextAuthSessionCookieWrite,
  safeReturnPath,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBinding,
  readBrowserAuthority,
  readBrowserContinuation,
  replaceOAuthStartWithVerification,
  releaseBrowserAuthority,
  reserveBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { cookieValues } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';

export const LEGACY_BROWSER_CONFIRM_PATH = '/users/sign_in/finish';
export const LEGACY_OAUTH_PKCE_COOKIE = `${NEXTAUTH_URL?.startsWith('https://') ? '__Secure-' : ''}next-auth.pkce.code_verifier`;

// Pinned NextAuth 4.24.15: Apple is PKCE-only; GitHub, Discord, LinkedIn and WorkOS inherit state.
const oauthChecks = {
  apple: 'pkce',
  google: 'state',
  anaconda: 'state',
  github: 'state',
  gitlab: 'state',
  linkedin: 'state',
  discord: 'state',
  claude: 'state',
  workos: 'state',
} as const;
const oauthProviders = z.custom<keyof typeof oauthChecks>(
  value => typeof value === 'string' && Object.hasOwn(oauthChecks, value)
);
const credentialProviders = z.enum(['email', 'fake-login']);
const pendingCookie = 'kilo-web-sign-in-proof';
const receiptPattern = /^[A-Za-z0-9_-]{43}$/;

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
  returnPath: z.string(),
});
export type LegacyBrowserFacts = z.infer<typeof legacyBrowserFactsSchema>;

type AttemptContext = {
  request: NextRequest;
  original: BrowserAuthority | null;
  savedStart: { binding_hash: string; generation: string; correlation: string } | null;
  provider: string;
  setProofCookie?: string;
};
const attempts = new AsyncLocalStorage<AttemptContext>();

export function legacyBrowserAttempt(): AttemptContext | undefined {
  return attempts.getStore();
}

export function pendingLegacyBrowserProof(
  cookieHeader: string | null,
  secure: boolean,
  generation: string
): string | null {
  const prefix = `${secure ? '__Host-' : ''}${pendingCookie}-${generation}-`;
  let receipt: string | null = null;
  for (const raw of (cookieHeader ?? '').split(';')) {
    const cookie = raw.trim();
    const separator = cookie.indexOf('=');
    if (separator < prefix.length || !cookie.startsWith(prefix)) continue;
    const value = cookie.slice(separator + 1);
    if (!receiptPattern.test(value) || receipt !== null) return null;
    receipt = value;
  }
  return receipt;
}

export async function parkLegacyBrowserVerification(
  facts: LegacyBrowserFacts,
  captchaGuid: string | null,
  userId: string | null
): Promise<string | null> {
  const attempt = legacyBrowserAttempt();
  if (!attempt || facts.account.provider !== attempt.provider) return null;
  const original = attempt.original ?? attempt.savedStart;
  if (original === null) return null;
  const setup = browserSessionSetup();
  if (setup === null) return null;
  const secure = setup.appOrigin.startsWith('https://');
  const proof = randomBytes(32).toString('base64url');
  if (attempt.savedStart !== null) {
    if (
      !(await replaceOAuthStartWithVerification(
        attempt.savedStart.correlation,
        proof,
        original,
        facts,
        captchaGuid,
        userId
      ))
    ) {
      return null;
    }
  } else {
    await storeBrowserContinuation(proof, original, {
      kind: 'legacy_sign_in',
      facts,
      captcha_guid: captchaGuid,
      user_id: userId,
    });
  }
  const name = `${secure ? '__Host-' : ''}${pendingCookie}-${original.generation}-${crypto.randomUUID()}`;
  attempt.setProofCookie = `${name}=${proof}; Path=/; Max-Age=120; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  return LEGACY_BROWSER_CONFIRM_PATH;
}

function withCookie(response: Response, value: string): Response {
  const headers = new Headers(response.headers);
  headers.append('set-cookie', value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type OAuthProvider = z.infer<typeof oauthProviders>;
type OAuthCheck = (typeof oauthChecks)[OAuthProvider];

function correlationKey(
  provider: OAuthProvider,
  check: OAuthCheck,
  value: string | undefined
): string | null {
  if (value === undefined || value.length === 0 || value.length > 4096) return null;
  return createHash('sha256')
    .update(`kilo-web:legacy-oauth-start:v1:${provider}:${check}\0`)
    .update(value)
    .digest('hex');
}

function onlyString(values: unknown[]): string | undefined {
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : undefined;
}

function startedOAuthKey(provider: OAuthProvider, target: URL, response: Response): string | null {
  if (oauthChecks[provider] === 'state') {
    return correlationKey(provider, 'state', onlyString(target.searchParams.getAll('state')));
  }
  const challenge = onlyString(target.searchParams.getAll('code_challenge'));
  if (!challenge || onlyString(target.searchParams.getAll('code_challenge_method')) !== 'S256') {
    return null;
  }
  const prefix = `${LEGACY_OAUTH_PKCE_COOKIE}=`;
  const values = response.headers.getSetCookie().flatMap(header => {
    const pair = header.split(';', 1)[0];
    return pair.startsWith(prefix) ? [pair.slice(prefix.length)] : [];
  });
  return correlationKey(provider, 'pkce', onlyString(values));
}

async function callbackOAuthKey(
  provider: OAuthProvider,
  request: NextRequest
): Promise<string | null> {
  if (oauthChecks[provider] === 'state') {
    const params =
      request.method === 'POST' ? await request.clone().formData() : request.nextUrl.searchParams;
    return correlationKey(provider, 'state', onlyString(params.getAll('state')));
  }
  // NextAuth v4 gets its cookie from next/headers before consuming it. Refuse an ambiguous
  // raw header even if the framework's cookie store resolves duplicate names to one value.
  const raw = onlyString(cookieValues(request.headers.get('cookie'), LEGACY_OAUTH_PKCE_COOKIE));
  const effective = (await cookies()).get(LEGACY_OAUTH_PKCE_COOKIE)?.value;
  return effective === raw ? correlationKey(provider, 'pkce', effective) : null;
}

export async function withLegacyBrowserAttempt(
  request: NextRequest,
  path: string[],
  handle: () => Promise<Response>
): Promise<Response> {
  const [action, provider = ''] = path;
  const oauth = oauthProviders.safeParse(provider);
  const credentials = credentialProviders.safeParse(provider).success;
  const setup = browserSessionSetup();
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
    if (action === 'csrf' && isOrigin) {
      const selected = await readBrowserAuthority(cookieHeader, secure);
      if (selected.kind === 'unavailable') return unavailable();
      const response = await handle();
      return response.ok && selected.kind === 'unbound'
        ? withCookie(response, await createBrowserBinding(secure))
        : response;
    }
    if (action === 'signin' && oauth.success) {
      if (!isOrigin) return unavailable();
      const selected = await readBrowserAuthority(cookieHeader, secure);
      if (
        selected.kind === 'unbound' ||
        selected.kind === 'unavailable' ||
        selected.authority.reservation_hash !== null
      )
        return unavailable();
      const response = await handle();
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
      if (location !== null) {
        const target = new URL(location, setup.appOrigin);
        if (target.origin !== setup.appOrigin) {
          const key = startedOAuthKey(oauth.data, target, response);
          if (key === null) return unavailable();
          await storeBrowserContinuation(
            key,
            selected.authority,
            { kind: 'oauth_start', facts: provider },
            600
          );
        }
      }
      return response;
    }
    if (action === 'callback' && provider === 'passkey') return unavailable();
    if (action !== 'callback' || (!oauth.success && !credentials)) return handle();
    let original: BrowserAuthority | null = null;
    let savedStart: AttemptContext['savedStart'] = null;
    let credentialReservation: string | null = null;
    if (oauth.success) {
      const correlation = await callbackOAuthKey(oauth.data, request);
      if (correlation !== null) {
        const row = await readBrowserContinuation(correlation, 'oauth_start');
        if (row?.facts === provider) {
          savedStart = { binding_hash: row.binding_hash, generation: row.generation, correlation };
        }
      }
    } else {
      if (!isOrigin || request.method !== 'POST') return unavailable();
      const selected = await readBrowserAuthority(cookieHeader, secure);
      if (
        selected.kind === 'unbound' ||
        selected.kind === 'unavailable' ||
        selected.authority.reservation_hash !== null
      )
        return unavailable();
      original = selected.authority;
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
    const attempt: AttemptContext = { request, original, savedStart, provider };
    const response = await attempts.run(attempt, handle);
    if (
      response.status >= 500 ||
      response.headers.getSetCookie().some(value => nextAuthSessionCookieWrite(value) === 'issue')
    )
      return unavailable();
    if (original !== null && credentialReservation !== null) {
      await releaseBrowserAuthority(original, credentialReservation);
    }
    return attempt.setProofCookie ? withCookie(response, attempt.setProofCookie) : response;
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
