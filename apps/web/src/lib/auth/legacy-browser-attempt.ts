import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { NextAuthOptions } from 'next-auth';
import type { NextRequest } from 'next/server';
import { UTS_BROWSER_HANDOFF_PROOF_SECONDS } from '@kilocode/uts-contracts';
import { z } from 'zod';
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
  deleteBrowserContinuation,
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
  type BrowserAuthorityRead,
  type OpenAiConnectSessionProof,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  browserSessionPepperBinding,
  cookieValues,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readWebSessionPepper } from '@kilocode/web-shared/lib/web-session-revocation';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { isUtsBrowserStartRateLimited } from '@/lib/auth/uts-browser-start-rate-limit';
import {
  getBrowserSessionState,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import {
  OPENAI_IDENTITY_SCOPE,
  OPENAI_ISSUER,
  OPENAI_RESOURCE,
  OPENAI_TOKEN_SHARING_SCOPE,
  openAiConnectIntentSchema,
  openAiLinkFingerprintSchema,
} from '@kilocode/web-shared/lib/auth/openai/config';
import { isLinkingWebSession, peekAccountLinkingSession } from '@/lib/account-linking-session';
import { isOpenAiChatGptByokReturnPath, openAiChatGptByokPath } from '@/lib/auth/openai/connect';
import {
  guardNextAuthLogger,
  withScopedOpenAiNextAuthLogging,
} from '@kilocode/web-shared/lib/auth/next-auth-logger';
import { authAuditRequestFromCurrentRequest, recordAuthEvent } from '@/lib/auth/auth-audit';
import { runAfterResponse } from '@/lib/after-response';

export const LEGACY_BROWSER_CONFIRM_PATH = '/users/sign_in/finish';
export const LEGACY_OAUTH_PKCE_COOKIE = `${NEXTAUTH_URL?.startsWith('https://') ? '__Secure-' : ''}next-auth.pkce.code_verifier`;

const OAUTH_LIFETIME_SECONDS = 600;
const PROOF_LIFETIME_SECONDS = UTS_BROWSER_HANDOFF_PROOF_SECONDS;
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
const openAiLinkSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('link'), fingerprint: openAiLinkFingerprintSchema }),
  openAiConnectIntentSchema,
]);
const oauthStartSchema = z
  .strictObject({
    provider: oauthProviders,
    id: attemptIdSchema,
    returnPath: z.string().refine(value => safeReturnPath(value) !== null),
    mode: z.enum(['issue', 'reauth', 'link']),
    linkFingerprint: openAiLinkFingerprintSchema.optional(),
    openAiLink: openAiLinkSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.openAiLink?.kind === 'connect' && !isOpenAiChatGptByokReturnPath(value.returnPath)) {
      ctx.addIssue({
        code: 'custom',
        path: ['returnPath'],
        message: 'Invalid ChatGPT BYOK return path',
      });
    }
  });
type OAuthStart = z.infer<typeof oauthStartSchema>;
type OAuthAttempt = Pick<
  OAuthStart,
  'id' | 'provider' | 'openAiLink' | 'returnPath' | 'linkFingerprint' | 'mode'
>;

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
    // Tolerant reader only: parked proofs never carry these ids on the main
    // `legacy_sign_in` row (see parkLegacyBrowserVerification), so an older
    // build's strict schema still parses every parked proof during rollback.
    // A new build restores the verified ids from the sibling provenance
    // receipt before settlement instead of trusting ids on this row.
    organization_id: z.string().nullable().optional(),
    connection_id: z.string().nullable().optional(),
  }),
  verifiedEmail: z.boolean(),
  githubMailboxProof: z.boolean().nullable(),
  utsImportHandoffId: z.unknown().optional(),
  returnPath: z.string(),
  scopedReauth: z.literal(true).optional(),
});

export type LegacyBrowserFacts = z.infer<typeof legacyBrowserFactsSchema>;

/**
 * The verified WorkOS authority a parked proof restores at settlement. It
 * lives on a sibling continuation row, never on the main `legacy_sign_in`
 * row, so the main row keeps only merge-base keys and an older build can
 * still parse it during rollback.
 */
export const workosProvenanceSchema = z.strictObject({
  organizationId: z.string().min(1),
  connectionId: z.string().min(1),
});

export type WorkosProvenance = z.infer<typeof workosProvenanceSchema>;

/**
 * Domain-separates the provenance receipt's proof from the main proof: the
 * receipt is keyed by the main proof's stored hash, so only a caller holding
 * the already-read main row can name it, and it can never collide with the
 * main proof itself or with any other continuation kind.
 */
export function workosProvenanceProofHash(proofHash: string): string {
  return createHash('sha256')
    .update('kilo-web:workos-provenance:v1\0')
    .update(proofHash)
    .digest('hex');
}

/**
 * Non-destructively reads the sibling provenance receipt for a parked WorkOS
 * proof so retryable pre-claim steps (such as retiring a prior browser session)
 * do not burn the receipt on a transient 503.
 */
export async function readWorkOsProvenanceReceipt(
  proofHash: string,
  bindingHash: string,
  generation: string
): Promise<WorkosProvenance | null> {
  const row = await readBrowserContinuation(workosProvenanceProofHash(proofHash), 'legacy_sign_in');
  if (!row || row.binding_hash !== bindingHash || row.generation !== generation) return null;
  const parsed = workosProvenanceSchema.safeParse(row.facts);
  return parsed.success ? parsed.data : null;
}

/**
 * Consumes the sibling provenance receipt for a parked WorkOS proof and
 * returns the verified organization and connection ids it carried. The
 * receipt is bound to the same browser authority generation as the main
 * proof: a receipt from any other binding or generation refuses here.
 * Returns null when the receipt is absent, already spent, mismatched, or
 * carries anything other than the two verified ids.
 */
export async function consumeWorkOsProvenanceReceipt(
  proofHash: string,
  bindingHash: string,
  generation: string
): Promise<WorkosProvenance | null> {
  const row = await deleteBrowserContinuation(
    workosProvenanceProofHash(proofHash),
    bindingHash,
    generation,
    'legacy_sign_in'
  );
  if (!row || row.binding_hash !== bindingHash || row.generation !== generation) return null;
  const parsed = workosProvenanceSchema.safeParse(row.facts);
  return parsed.success ? parsed.data : null;
}

/**
 * The recovery-generation binding a parked proof carries on a sibling
 * continuation: the account pepper binding observed at park time, when the
 * park already named an existing account. At settlement the binding is
 * compared against a fresh primary read, so a pepper rotation between park
 * and complete (a sign-out everywhere, a block, account recovery) refuses
 * the parked proof instead of publishing a session under the old generation.
 */
export const recoveryBindingSchema = z.strictObject({
  pepperBinding: z.string().min(1),
});

export type RecoveryBinding = z.infer<typeof recoveryBindingSchema>;

/**
 * Domain-separates the recovery-binding receipt's proof from the main proof,
 * the same way the WorkOS provenance receipt is separated: keyed by the main
 * proof's stored hash, so only a caller holding the already-read main row
 * can name it.
 */
export function recoveryBindingProofHash(proofHash: string): string {
  return createHash('sha256')
    .update('kilo-web:recovery-binding:v1\0')
    .update(proofHash)
    .digest('hex');
}

/**
 * Non-destructively reads the sibling recovery-binding receipt for a parked
 * proof. Returns null when the receipt is absent, mismatched, or carries
 * anything other than the pepper binding.
 */
export async function readRecoveryBindingReceipt(
  proofHash: string,
  bindingHash: string,
  generation: string
): Promise<RecoveryBinding | null> {
  const row = await readBrowserContinuation(recoveryBindingProofHash(proofHash), 'legacy_sign_in');
  if (!row || row.binding_hash !== bindingHash || row.generation !== generation) return null;
  const parsed = recoveryBindingSchema.safeParse(row.facts);
  return parsed.success ? parsed.data : null;
}

/**
 * Consumes the sibling recovery-binding receipt for a parked proof and
 * returns the pepper binding captured at park time. Returns null when the
 * receipt is absent, already spent, mismatched, or malformed.
 */
export async function consumeRecoveryBindingReceipt(
  proofHash: string,
  bindingHash: string,
  generation: string
): Promise<RecoveryBinding | null> {
  const row = await deleteBrowserContinuation(
    recoveryBindingProofHash(proofHash),
    bindingHash,
    generation,
    'legacy_sign_in'
  );
  if (!row || row.binding_hash !== bindingHash || row.generation !== generation) return null;
  const parsed = recoveryBindingSchema.safeParse(row.facts);
  return parsed.success ? parsed.data : null;
}

type AttemptContext = {
  request: NextRequest;
  original: BrowserAuthority | null;
  savedStart: { binding_hash: string; generation: string; correlation: string } | null;
  returnPath?: string;
  provider: string;
  secure: boolean;
  mode: OAuthStart['mode'];
  linkFingerprint?: string;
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
  userId: string | null,
  options?: { pepperAtPark?: string | null }
): Promise<string | null> {
  const attempt = legacyBrowserAttempt();
  if (!attempt || attempt.openAiLink || facts.account.provider !== attempt.provider) return null;
  const original = attempt.original ?? attempt.savedStart;
  if (original === null) return null;
  // A WorkOS proof parks only with both verified ids: settlement rechecks
  // that exact organization and connection live, so an id-less WorkOS
  // continuation must never be parked as if it were verified.
  const workosProvenance =
    facts.account.provider === 'workos'
      ? facts.account.organization_id && facts.account.connection_id
        ? {
            organizationId: facts.account.organization_id,
            connectionId: facts.account.connection_id,
          }
        : null
      : undefined;
  if (workosProvenance === null) return null;
  const proof = randomBytes(32).toString('base64url');
  const attemptId = crypto.randomUUID();
  // The parked payload carries only the keys the merge-base strict schema
  // accepts, so rollback to an older build still parses it. The verified
  // WorkOS ids go to the sibling provenance receipt below, keyed by this
  // proof's stored hash, never onto this row.
  const {
    organization_id: _organizationId,
    connection_id: _connectionId,
    ...parkedAccount
  } = facts.account;
  const verifiedFacts = {
    ...facts,
    account: parkedAccount,
    returnPath: attempt.returnPath ?? facts.returnPath,
    ...(attempt.mode === 'reauth' ? { scopedReauth: true as const } : {}),
  } satisfies LegacyBrowserFacts;
  const lifetime = PROOF_LIFETIME_SECONDS;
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
    await storeBrowserContinuation(
      proof,
      original,
      { kind: 'legacy_sign_in', facts: verifiedFacts, captcha_guid: captchaGuid, user_id: userId },
      lifetime
    );
  }
  if (workosProvenance !== undefined) {
    // Keyed by the main proof's stored hash — the value completion reads
    // back as the main row's `proof_hash` — so the receipt names exactly
    // this parked proof and no other. A failure here parks nothing the
    // caller can reach: no cookie is set, and the main row expires unused.
    try {
      await storeBrowserContinuation(
        workosProvenanceProofHash(createHash('sha256').update(proof).digest('hex')),
        original,
        {
          kind: 'legacy_sign_in',
          facts: workosProvenance,
          ...(userId ? { user_id: userId } : {}),
        },
        PROOF_LIFETIME_SECONDS
      );
    } catch {
      return null;
    }
  }
  if (userId !== null) {
    // The park named an existing account: capture its current pepper binding
    // on a sibling receipt, keyed like the WorkOS receipt, so settlement can
    // refuse a proof whose generation was rotated while it was parked. A
    // failure here parks nothing the caller can reach, like the receipt above.
    try {
      const pepper =
        options?.pepperAtPark !== undefined
          ? options.pepperAtPark
          : await readWebSessionPepper(userId);
      if (
        !(await storeBrowserContinuation(
          recoveryBindingProofHash(createHash('sha256').update(proof).digest('hex')),
          original,
          {
            kind: 'legacy_sign_in',
            facts: { pepperBinding: browserSessionPepperBinding(pepper) },
            user_id: userId,
          },
          PROOF_LIFETIME_SECONDS
        ))
      ) {
        return null;
      }
    } catch {
      return null;
    }
  }
  const name = `${attempt.secure ? '__Host-' : ''}${pendingCookie}-${original.generation}-${attemptId}`;
  attempt.setProofCookie = `${name}=${proof}; Path=/; Max-Age=${lifetime}; HttpOnly; SameSite=Lax${attempt.secure ? '; Secure' : ''}`;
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

type LegacyBrowserHandler = (oauth?: OAuthAttempt, secure?: boolean) => Promise<Response>;
type RecoverySettlement = {
  readCookies?: readonly string[];
  recovered?: {
    setCookies: readonly string[];
    handoff?: { response: Response; proofCookie?: string };
  };
};

/**
 * A scoped reauth starts only from a generation that holds no session: an ended one, or a
 * NextAuth one the server already answers as signed out (a rotated pepper, an expired or lost
 * credential), which the caller ends before the provider start. A generation whose session still
 * answers is never replaced, so a reauth cannot switch the browser's account silently.
 */
async function reauthAdmits(selected: BrowserAuthorityRead): Promise<boolean> {
  if (selected.kind === 'ended') return true;
  return (
    (selected.kind === 'current' || selected.kind === 'recoverable') &&
    selected.authority.family === 'nextauth' &&
    (await getBrowserSessionState()).status === 'signed_out'
  );
}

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
  const setup = browserSessionSetup(undefined, undefined, mode === 'issue' ? 'issue' : 'existing');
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
    if ((mode !== 'issue' || openai) && request.headers.has('authorization')) return unavailable();
    if (openai && (mode === 'reauth' || path.length !== 2)) return unavailable();
    if (mode === 'issue' && action === 'csrf' && isOrigin) {
      const selected = await readBrowserAuthority(cookieHeader, secure);
      settlement.readCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
      if (selected.kind === 'unavailable') return unavailable();
      const response = await handle();
      if (!response.ok || (selected.kind !== 'unbound' && selected.kind !== 'stale')) {
        return response;
      }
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
      if (await isUtsBrowserStartRateLimited(request)) {
        return Response.json({ error: 'Too many requests' }, { status: 429 });
      }
      return withCookies(response, [await createBrowserBinding(secure)]);
    }
    if (action === 'signin' && oauth.success) {
      if (!isOrigin || (openai && request.method !== 'POST')) return unavailable();
      const selected = await readBrowserAuthority(cookieHeader, secure);
      settlement.readCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
      if (mode === 'reauth' && !(await reauthAdmits(selected))) return unavailable();
      if (
        selected.kind === 'unbound' ||
        selected.kind === 'unavailable' ||
        selected.kind === 'stale' ||
        selected.kind === 'missing_credential'
      )
        return unavailable();
      const recovered =
        selected.kind === 'recoverable' || (mode === 'reauth' && selected.kind === 'current')
          ? await recoverBrowserAuthority(selected, cookieHeader, secure)
          : null;
      if (recovered) settlement.recovered = { setCookies: recovered.setCookies };
      const authority = recovered === null ? selected.authority : recovered?.authority;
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
      const pendingLink = mode === 'link' ? await peekAccountLinkingSession() : undefined;
      if (mode === 'link') {
        if (pendingLink?.session.targetProvider !== provider) return unavailable();
        if (!openai) {
          const principal = await getUserFromSessionForCredentialIssuance();
          if (
            principal.user?.id !== pendingLink.session.existingUserId ||
            !isLinkingWebSession(pendingLink.session, principal.webSessionId)
          ) {
            return unavailable();
          }
        }
      }
      let openAiLink: OAuthStart['openAiLink'];
      let connectUserId: string | undefined;
      if (openai) {
        if (body === null || request.nextUrl.pathname !== '/api/auth/signin/openai')
          return unavailable();
        // The NextAuth authorization query is never a trusted statement of intent.
        const requested = body.getAll('openAiIntent');
        if (mode === 'link' && requested.length === 0) return unavailable();
        if (requested.length !== 0) {
          const kind = openAiLinkKind.safeParse(onlyString(requested));
          if (!kind.success) return unavailable();
          const pending = pendingLink ?? (await peekAccountLinkingSession());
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
            returnPath = openAiChatGptByokPath(session.organizationId);
          }
        }
      }
      const started: OAuthStart = {
        id: crypto.randomUUID(),
        provider: oauth.data,
        returnPath,
        mode,
        ...(pendingLink && !openai ? { linkFingerprint: pendingLink.fingerprint } : {}),
        ...(openAiLink ? { openAiLink } : {}),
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
      return mode !== 'issue' || openai ? unavailable() : handle();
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
      if (!facts.success) return unavailable();
      if (facts.data.provider !== oauth.data) return unavailable();
      const savedAppleReauth = oauth.data === 'apple' && facts.data.mode === 'reauth';
      if (facts.data.mode !== mode && !(mode === 'link' && savedAppleReauth)) return unavailable();
      if (facts.data.openAiLink && !openai) return unavailable();
      if (
        facts.data.mode === 'link' &&
        (openai ? !facts.data.openAiLink : !facts.data.linkFingerprint)
      ) {
        return unavailable();
      }
      oauthAttempt = facts.data;
      for (const kind of ['state', 'pkce', 'nonce', 'return']) {
        const name = oauthCookieName(oauthAttempt, secure, kind);
        const values = cookieValues(cookieHeader, name);
        const required =
          kind === 'state' ||
          ((openai || oauth.data === 'apple') && kind === 'pkce') ||
          (openai && kind === 'nonce');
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
      if (mode === 'link') return unavailable();
      if (!isOrigin || request.method !== 'POST') return unavailable();
      const form = await request
        .clone()
        .formData()
        .catch(() => null);
      const callbackUrl = form === null ? undefined : onlyString(form.getAll('callbackUrl'));
      if (callbackUrl !== undefined) {
        returnPath = legacyBrowserReturnPath(callbackUrl, setup.appOrigin);
      }
      const selected = await readBrowserAuthority(cookieHeader, secure);
      settlement.readCookies = staleBrowserAuthorityCookies(selected, cookieHeader, secure);
      if (mode === 'reauth' && !(await reauthAdmits(selected))) return unavailable();
      if (
        selected.kind === 'unbound' ||
        selected.kind === 'unavailable' ||
        selected.kind === 'stale' ||
        selected.kind === 'missing_credential'
      )
        return unavailable();
      if (selected.kind === 'recoverable' || (mode === 'reauth' && selected.kind === 'current')) {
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
      mode: oauthAttempt?.mode ?? mode,
      linkFingerprint: oauthAttempt?.linkFingerprint,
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
