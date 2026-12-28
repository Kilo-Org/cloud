import {
  STS_WEB_UTS_SIGN_IN_CREATE,
  STS_WEB_UTS_SIGN_IN_LINK,
  STS_WEB_UTS_SIGN_IN_RESOLVE,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { UTS_ENDPOINTS, type UtsEnvironment } from './environment';
import { isGmailEmailDomain } from './email-address';

/**
 * Sign-in through OAuth and OpenID Connect providers, WorkOS SSO, and the email link and code, on
 * the issuer origin (design 5.1). Each provider registration lists the callback URL of its
 * environment's issuer (`UTS_ENDPOINTS`), so these paths are part of every registration.
 */

/** The providers a user signs in with through an OAuth or OpenID Connect redirect. */
export const UTS_OAUTH_PROVIDERS = [
  'google',
  'openai',
  'anthropic',
  'anaconda',
  'apple',
  'github',
  'gitlab',
  'discord',
  'linkedin',
] as const;
/** Every provider an identity can sign in or be imported with: OAuth providers, WorkOS SSO, and email. */
export const UTS_SIGN_IN_PROVIDERS = [...UTS_OAUTH_PROVIDERS, 'workos', 'email'] as const;
export const UtsOAuthProviderSchema = z.enum(UTS_OAUTH_PROVIDERS);
export type UtsOAuthProvider = z.infer<typeof UtsOAuthProviderSchema>;

/** The provider display names the issuer sign-in tiles show, keyed by UTS provider name. */
export const UTS_OAUTH_PROVIDER_DISPLAY_NAMES: Readonly<Record<UtsOAuthProvider, string>> = {
  google: 'Google',
  openai: 'ChatGPT',
  anthropic: 'Claude',
  anaconda: 'Anaconda',
  apple: 'Apple',
  github: 'GitHub',
  gitlab: 'GitLab',
  discord: 'Discord',
  linkedin: 'LinkedIn',
};

/**
 * The issuer identifiers the OAuth/OpenID Connect providers carry; Web and UTS pin the same
 * strings.
 */
export const UTS_GOOGLE_ISSUER = 'https://accounts.google.com';
export const UTS_OPENAI_ISSUER = 'https://auth.openai.com';
export const UTS_ANTHROPIC_ISSUER = 'https://identity.anthropic.com/users';
export const UTS_ANACONDA_ISSUER = 'https://auth.anaconda.com/api/auth';
export const UTS_APPLE_ISSUER = 'https://appleid.apple.com';
export const UTS_GITHUB_ISSUER = 'https://github.com/login/oauth';
export const UTS_GITLAB_ISSUER = 'https://gitlab.com';
export const UTS_DISCORD_ISSUER = 'https://discord.com';
export const UTS_LINKEDIN_ISSUER = 'https://www.linkedin.com/oauth';

/** The WorkOS proof issuer label; WorkOS issues no OIDC token, so it labels the proof's origin. */
export const UTS_WORKOS_ISSUER = 'https://api.workos.com';

/** The issuer identifier of each UTS OAuth provider. */
export const UTS_OAUTH_PROVIDER_ISSUERS: Readonly<Record<UtsOAuthProvider, string>> = {
  google: UTS_GOOGLE_ISSUER,
  openai: UTS_OPENAI_ISSUER,
  anthropic: UTS_ANTHROPIC_ISSUER,
  anaconda: UTS_ANACONDA_ISSUER,
  apple: UTS_APPLE_ISSUER,
  github: UTS_GITHUB_ISSUER,
  gitlab: UTS_GITLAB_ISSUER,
  discord: UTS_DISCORD_ISSUER,
  linkedin: UTS_LINKEDIN_ISSUER,
};

/** The default token endpoint OpenAI's discovery document names, pinned on both sides. */
export const UTS_OPENAI_TOKEN_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/token';
/** The default authorization and token endpoints Anthropic names, pinned on both sides. */
export const UTS_ANTHROPIC_AUTHORIZATION_ENDPOINT = 'https://auth.claude.com/oauth/authorize';
export const UTS_ANTHROPIC_TOKEN_ENDPOINT = 'https://auth.claude.com/v1/oauth/token';

/** The only providers a sign-up step-up may ask for, in offer order. */
export const UTS_SIGNUP_STEP_UP_PROVIDERS = ['google', 'apple'] as const;
export type UtsSignupStepUpProvider = (typeof UTS_SIGNUP_STEP_UP_PROVIDERS)[number];

export function providerSubjectKeys(
  provider: UtsOAuthProvider | 'workos' | 'email',
  subject: string,
  anthropicIssuer: string = UTS_ANTHROPIC_ISSUER
): readonly [bare: string] | readonly [bare: string, qualified: string] {
  const issuer =
    provider === 'anthropic' ? anthropicIssuer : provider === 'openai' ? UTS_OPENAI_ISSUER : null;
  if (!issuer) return [subject];
  const prefix = `${issuer}#`;
  if (subject.startsWith(prefix) && subject.length > prefix.length)
    return [subject.slice(prefix.length), subject];
  return [subject, `${prefix}${subject}`];
}

/** Whether Google is authoritative for a normalized address with `email_verified` already checked. */
export function googleEmailIsAuthoritative(email: string, hasHostedDomain: boolean): boolean {
  const at = email.lastIndexOf('@');
  return (at !== -1 && isGmailEmailDomain(email.slice(at + 1))) || hasHostedDomain;
}

/** Starts a provider sign-in: a redirect to the provider. */
export function utsProviderStartPath(provider: UtsOAuthProvider): string {
  return `/signin/oauth/${provider}/start`;
}

/** The provider's redirect URI on the issuer origin. Apple posts to it (`form_post`). */
export function utsProviderCallbackPath(provider: UtsOAuthProvider): string {
  return `/signin/oauth/${provider}/callback`;
}

/**
 * Prefix tagging an OpenAI OAuth `state` minted by Web's standalone ChatGPT BYOK connect flow when
 * it routes through UTS's registered OpenAI callback (`utsProviderCallbackPath('openai')`).
 * A 32-byte base64url suffix produces 49 characters, strictly longer than UTS's 43-character sign-in
 * states (zero collision) and valid under Web's `[A-Za-z0-9_-]{32,128}` binder cookie syntax.
 */
export const UTS_OPENAI_WEB_CONNECT_STATE_PREFIX = 'wconn_';

/** Web's standalone OpenAI BYOK connect callback path on the Web app origin. */
export const UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH = '/auth/openai/callback';

/**
 * The OpenAI web-connect callback query parameters UTS relays to Web's callback path and Web
 * forwards to NextAuth. Both sides share this allowlist so a change cannot drop a parameter on
 * one hop and leak or lose it on the other.
 */
export const UTS_OPENAI_WEB_CONNECT_CALLBACK_PARAMS = [
  'code',
  'state',
  'iss',
  'error',
  'error_description',
] as const;

const UTS_OPENAI_WEB_CONNECT_STATE_PATTERN = /^wconn_[A-Za-z0-9_-]{43,122}$/;

/** True when `state` is a valid Web standalone OpenAI connect state tagged for UTS callback relay. */
export function isUtsOpenAiWebConnectState(state: string | null): state is string {
  return state !== null && UTS_OPENAI_WEB_CONNECT_STATE_PATTERN.test(state);
}

/** The UTS issuer callback URI OpenAI accepts for `environment`. */
export function utsOpenAiWebConnectRedirectUri(environment: UtsEnvironment): string {
  return `${UTS_ENDPOINTS[environment].issuer}${utsProviderCallbackPath('openai')}`;
}

/** WorkOS SSO: the start takes the user's email address, whose domain picks the connection. */
export const UTS_SSO_START_PATH = '/signin/sso/start';
export const UTS_SSO_CALLBACK_PATH = '/signin/sso/callback';

/** Email sign-in: the request, the code entry, and the link's confirmation page and its post. */
export const UTS_EMAIL_START_PATH = '/signin/email/start';
export const UTS_EMAIL_CODE_PATH = '/signin/email/code';
export const UTS_EMAIL_LINK_PATH = '/signin/email/link';

/** Where a sign-in that names no other destination lands. */
export const UTS_SIGNED_IN_PATH = '/signin/done';

/** The one-click confirmation of a new account's creation; its page and its same-origin post. */
export const UTS_SIGNUP_PATH = '/signin/create';

/**
 * The sign-in page's display mode: `signup` asks for the create copy ("Create your Kilo
 * account"). It is display context only, never authority; UTS validates it and ignores others.
 */
export const UTS_SIGNIN_MODE_PARAM = 'mode';
export const UTS_SIGNIN_MODE_SIGNUP = 'signup';

export const UTS_SIGN_IN_RESOLVE_SCOPE = STS_WEB_UTS_SIGN_IN_RESOLVE.scope;
export const UTS_SIGN_IN_RESOLVE_PATH = '/api/internal/uts/sign-in/resolve';

/**
 * The headers a sign-in resolve request may carry beside its body. Web answers
 * `mailbox_unverified` only to a caller that names that capability, records the OAuth client
 * UTS authenticated with for the proof it may keep, and records the instant UTS's provider
 * exchange completed rather than its own lock time.
 *
 * Capability tokens are a comma-separated list in `x-uts-resolve-capabilities`. Each token gates
 * an answer that a caller deployed before it existed would not understand, so an older caller
 * keeps the refusal it already knows:
 * - `mailbox_unverified` lets Web answer `mailbox_unverified` for a proven provider method whose
 *   primary mailbox the method does not prove; without it that condition settles as a refusal.
 * - `bound_mailbox_recovery_v1` adds `accountId` to a `mailbox_unverified` answer, naming the
 *   bound account whose mailbox recovery UTS may request. Without it the answer carries no
 *   account id.
 * - `oauth_step_up_v1` lets Web answer `mailbox_step_up` (email enrollment step-up) and disclose
 *   the colliding account's sign-in `providers` on `email_in_use` (OAuth collision step-up).
 *   Without it an email step-up degrades to a plain refusal (`primary_unverified`) and an OAuth
 *   collision answers `email_in_use` without `providers`.
 *
 * `x-uts-mailbox-recovery` requests recovery of a bound account's primary mailbox, and Web
 * enforces fail-closed preconditions before honoring it. Any violation answers HTTP 400
 * `invalid_request`:
 * - The request must be an OAuth provider resolve (not email, WorkOS, or passkey) and must not
 *   carry `emailHint`.
 * - Both the `mailbox_unverified` and `bound_mailbox_recovery_v1` capabilities must be named.
 * - `x-uts-provider-observed-at` must be present, parse to an instant that equals its raw value,
 *   not be in the future, and fall within Web's freshness window (it accepts 10 minutes in the
 *   past through 1 minute ahead, then the route rejects future instants); an unparsed, stale, or
 *   future value rejects the request.
 * - The header value must be a valid base64url string of 1 to 4096 characters encoding UTF-8 JSON
 *   that strictly matches `UtsMailboxRecoveryClaimsSchema` ({ accountId, email }).
 *
 * A valid recovery request rewrites the resolve to email sign-in for `claims.email` and marks a
 * `ready` answer with `mailboxRecovery: true`.
 */
export const UTS_SIGN_IN_RESOLVE_CAPABILITIES_HEADER = 'x-uts-resolve-capabilities';
export const UTS_SIGN_IN_RESOLVE_CAPABILITY_MAILBOX_UNVERIFIED = 'mailbox_unverified';
export const UTS_SIGN_IN_RESOLVE_CAPABILITY_BOUND_MAILBOX_RECOVERY = 'bound_mailbox_recovery_v1';
export const UTS_SIGN_IN_RESOLVE_CAPABILITY_OAUTH_STEP_UP = 'oauth_step_up_v1';
export const UTS_MAILBOX_RECOVERY_HEADER = 'x-uts-mailbox-recovery';
export const UTS_PROVIDER_CLIENT_HEADER = 'x-uts-provider-client';
export const UTS_PROVIDER_OBSERVED_AT_HEADER = 'x-uts-provider-observed-at';

/** The furthest ahead of Web's clock a provider observation may be. */
export const UTS_PROVIDER_OBSERVED_AT_MAX_FUTURE_SKEW_MS = 60_000;
/** The oldest provider observation Web accepts, to order it against receipt windows. */
export const UTS_PROVIDER_OBSERVED_AT_MAX_PAST_SKEW_MS = 600_000;

/**
 * Parses a provider observation instant and returns its canonical ISO-8601 form when it lies in
 * `[nowMs - 10m, nowMs + 60s]`, otherwise `null`.
 */
export function parseUtsProviderObservedAt(
  value: string | null | undefined,
  nowMs: number = Date.now()
): string | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Date.parse(value);
  if (
    !Number.isFinite(parsed) ||
    parsed > nowMs + UTS_PROVIDER_OBSERVED_AT_MAX_FUTURE_SKEW_MS ||
    parsed < nowMs - UTS_PROVIDER_OBSERVED_AT_MAX_PAST_SKEW_MS
  ) {
    return null;
  }
  return new Date(parsed).toISOString();
}

/** The first-time Web account creation a sign-up asks UTS to run before it signs the user in. */
export const UTS_SIGN_IN_CREATE_SCOPE = STS_WEB_UTS_SIGN_IN_CREATE.scope;
export const UTS_SIGN_IN_CREATE_PATH = '/api/internal/uts/sign-in/create';

/** Attaches an authenticated OAuth sign-in method to an existing Web-managed account. */
export const UTS_SIGN_IN_LINK_SCOPE = STS_WEB_UTS_SIGN_IN_LINK.scope;
export const UTS_SIGN_IN_LINK_PATH = '/api/internal/uts/sign-in/link';

export const UTS_WEB_EMAIL_MAX_LENGTH = 254;
const WebEmail = z.email().max(UTS_WEB_EMAIL_MAX_LENGTH);
const ExactSubject = z.string().min(1).max(1024);
const AccountId = z.string().min(1).max(256);
const StepUpProviders = z.array(z.string().min(1).max(64)).min(1).max(16);
/**
 * The `x-uts-mailbox-recovery` header value: base64url of UTF-8 JSON holding the strict
 * `UtsMailboxRecoveryClaimsSchema`. Web rejects a value that is not valid base64url, does not
 * decode to strict `{ accountId, email }` claims, or fails its fail-closed recovery preconditions
 * with HTTP 400 `invalid_request`.
 */
export const UtsMailboxRecoveryHeaderSchema = z.base64url().min(1).max(4096);
/** The claims a mailbox-recovery request proves: the bound account id and its primary mailbox. */
export const UtsMailboxRecoveryClaimsSchema = z.strictObject({
  accountId: AccountId,
  email: WebEmail,
});
export const UtsSignInResolveRequestSchema = z.union([
  z.strictObject({
    provider: UtsOAuthProviderSchema,
    subject: ExactSubject,
    /** Only a provider-verified address (UTS emailProven); Web may disclose the colliding account's sign-in providers to it. */
    emailHint: z.email().max(320).optional(),
  }),
  z.strictObject({ provider: z.literal('email'), subject: WebEmail }),
  z.strictObject({
    provider: z.literal('workos'),
    subject: ExactSubject,
    connection: ExactSubject,
    organization: ExactSubject,
    domain: z.string().min(1).max(253),
    email: WebEmail,
    appOrganizationId: z.uuid(),
    clientId: ExactSubject,
    clientIp: z.union([z.ipv4(), z.ipv6()]).optional(),
    name: z.string().trim().min(1).max(256).optional(),
    imageUrl: z.string().trim().min(1).max(2048).optional(),
  }),
  z.strictObject({
    provider: z.literal('passkey'),
    subject: z.base64url().max(2048),
    rpId: z.string().min(1).max(253),
    phase: z.enum(['verify', 'settle']),
  }),
]);
export type UtsSignInResolveRequest = z.output<typeof UtsSignInResolveRequestSchema>;

export const UtsSignInResolveResponseSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('missing') }),
  z.object({ outcome: z.literal('email_in_use'), providers: StepUpProviders.optional() }),
  /**
   * `reason` names only a refusal the user can act on: a blocked account, or one whose sign-in
   * methods only support can restore. It stays optional on a non-strict object so a Worker or Web
   * deployed before it parses the other side's answer as the plain refusal it already knows. A
   * reason this side does not know reads as none, so a newer Web never turns a refusal into a retry.
   */
  z.object({
    outcome: z.literal('refused'),
    reason: z.enum(['account_blocked', 'recovery_required']).optional().catch(undefined),
  }),
  z.object({
    outcome: z.literal('mailbox_step_up'),
    accountId: AccountId,
    providers: StepUpProviders,
  }),
  /**
   * The proven method belongs to an account whose primary mailbox that method does not prove (a
   * private or different provider address). Confirming the address once through the email sign-in
   * finishes the move, so this is a step and not a refusal.
   */
  z.object({ outcome: z.literal('mailbox_unverified'), accountId: AccountId.optional() }),
  /** The proven method belongs to an account whose organization requires SSO sign-in. */
  z.object({ outcome: z.literal('sso_required') }),
  z.object({ outcome: z.literal('retry') }),
  z.object({
    outcome: z.literal('ready'),
    accountId: z.string().min(1),
    mailboxRecovery: z.literal(true).optional(),
  }),
  z.object({
    outcome: z.literal('credential'),
    accountId: z.string().min(1),
    publicKey: z.base64url(),
    userHandle: z.base64url(),
    signCount: z.number().int().nonnegative(),
  }),
]);
export type UtsSignInResolveResponse = z.output<typeof UtsSignInResolveResponseSchema>;
export type UtsSignInRefusalReason = NonNullable<
  Extract<UtsSignInResolveResponse, { outcome: 'refused' }>['reason']
>;

const ClientIp = z.union([z.ipv4(), z.ipv6()]);
const Ja4 = z.string().min(1).max(128);

/**
 * A sign-up's request to create the Web account its proven identity signs in to. The OAuth branch
 * carries the provider's profile facts; the email branch carries the mailbox the code or link
 * proved and no profile, because no provider answered.
 */
export const UtsSignInCreateRequestSchema = z.union([
  z.strictObject({
    provider: UtsOAuthProviderSchema,
    subject: ExactSubject,
    email: z.email().max(320),
    emailVerified: z.boolean(),
    admissionId: z.uuid(),
    /** The OAuth client the provider authenticated this signup under, as UTS observed it. */
    clientId: z.string().min(1).max(512),
    name: z.string().max(256).optional(),
    imageUrl: z.string().max(2048).optional(),
    hostedDomain: z.string().min(1).max(253).optional(),
    clientIp: ClientIp,
    ja4: Ja4.optional(),
  }),
  z.strictObject({
    provider: z.literal('email'),
    email: WebEmail,
    admissionId: z.uuid(),
    clientIp: ClientIp,
    ja4: Ja4.optional(),
  }),
]);
export type UtsSignInCreateRequest = z.output<typeof UtsSignInCreateRequestSchema>;

/**
 * The answer to a sign-up: `ready` names the account the mirror now carries, and every other
 * outcome names the one gate that stopped the create, so UTS can show the matching step and
 * choose whether to retry.
 */
export const UtsSignInCreateResponseSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('ready'), accountId: z.string().min(1) }),
  z.object({ outcome: z.literal('email_in_use') }),
  z.object({ outcome: z.literal('method_in_use') }),
  z.object({ outcome: z.literal('sso_required') }),
  z.object({ outcome: z.literal('email_signup_disabled') }),
  z.object({ outcome: z.literal('rate_limited') }),
  z.object({ outcome: z.literal('step_up'), methods: z.array(z.string().min(1)).max(16) }),
  z.object({ outcome: z.literal('invalid_email') }),
  z.object({ outcome: z.literal('refused') }),
  z.object({ outcome: z.literal('retry') }),
]);
export type UtsSignInCreateResponse = z.output<typeof UtsSignInCreateResponseSchema>;

/**
 * Request from UTS to attach a newly authenticated OAuth identity to an existing Web-managed
 * account after Tier A `method_add` gate verification.
 */
export const UtsSignInLinkRequestSchema = z.strictObject({
  accountId: AccountId,
  provider: UtsOAuthProviderSchema,
  subject: z.string().min(1).max(512),
  email: z.email().max(320).nullable(),
  emailVerified: z.boolean(),
  clientId: z.string().min(1).max(256),
  name: z.string().max(256).optional(),
  imageUrl: z.string().max(2048).optional(),
  hostedDomain: z.string().min(1).max(253).optional(),
  observedAt: z.iso.datetime({ precision: 3 }),
  clientIp: ClientIp.optional(),
});
export type UtsSignInLinkRequest = z.output<typeof UtsSignInLinkRequestSchema>;

export const UtsSignInLinkResponseSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('linked') }),
  z.object({ outcome: z.literal('method_in_use') }),
  z.object({ outcome: z.literal('provider_already_linked') }),
  z.object({ outcome: z.literal('sso_required') }),
  z.object({ outcome: z.literal('refused'), reason: z.string().min(1).max(64).optional() }),
  z.object({ outcome: z.literal('retry') }),
]);
export type UtsSignInLinkResponse = z.output<typeof UtsSignInLinkResponseSchema>;
