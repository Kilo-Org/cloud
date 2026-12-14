import {
  STS_WEB_UTS_SIGN_IN_CREATE,
  STS_WEB_UTS_SIGN_IN_RESOLVE,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';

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
export const UtsOAuthProviderSchema = z.enum(UTS_OAUTH_PROVIDERS);
export type UtsOAuthProvider = z.infer<typeof UtsOAuthProviderSchema>;

export function providerSubjectKeys(
  provider: UtsOAuthProvider | 'workos' | 'email',
  subject: string,
  anthropicIssuer = 'https://identity.anthropic.com/users'
): readonly [bare: string] | readonly [bare: string, qualified: string] {
  const issuer =
    provider === 'anthropic'
      ? anthropicIssuer
      : provider === 'openai'
        ? 'https://auth.openai.com'
        : null;
  if (!issuer) return [subject];
  const prefix = `${issuer}#`;
  if (subject.startsWith(prefix) && subject.length > prefix.length)
    return [subject.slice(prefix.length), subject];
  return [subject, `${prefix}${subject}`];
}

/** Whether Google is authoritative for a normalized address with `email_verified` already checked. */
export function googleEmailIsAuthoritative(email: string, hasHostedDomain: boolean): boolean {
  return email.endsWith('@gmail.com') || email.endsWith('@googlemail.com') || hasHostedDomain;
}

/** Starts a provider sign-in: a redirect to the provider. */
export function utsProviderStartPath(provider: UtsOAuthProvider): string {
  return `/signin/oauth/${provider}/start`;
}

/** The provider's redirect URI on the issuer origin. Apple posts to it (`form_post`). */
export function utsProviderCallbackPath(provider: UtsOAuthProvider): string {
  return `/signin/oauth/${provider}/callback`;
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

/** The first-time Web account creation a sign-up asks UTS to run before it signs the user in. */
export const UTS_SIGN_IN_CREATE_SCOPE = STS_WEB_UTS_SIGN_IN_CREATE.scope;
export const UTS_SIGN_IN_CREATE_PATH = '/api/internal/uts/sign-in/create';

const ExactSubject = z.string().min(1).max(1024);
export const UtsSignInResolveRequestSchema = z.union([
  z.strictObject({
    provider: UtsOAuthProviderSchema,
    subject: ExactSubject,
    emailHint: z.email().max(320).optional(),
  }),
  z.strictObject({ provider: z.literal('email'), subject: z.email().max(254) }),
  z.strictObject({
    provider: z.literal('workos'),
    subject: ExactSubject,
    connection: ExactSubject,
    organization: ExactSubject,
    domain: z.string().min(1).max(253),
    email: z.email().max(254),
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
  z.object({ outcome: z.literal('email_in_use') }),
  z.object({ outcome: z.literal('refused') }),
  /**
   * The proven method belongs to an account whose primary mailbox that method does not prove (a
   * private or different provider address). Confirming the address once through the email sign-in
   * finishes the move, so this is a step and not a refusal.
   */
  z.object({ outcome: z.literal('mailbox_unverified') }),
  /** The proven method belongs to an account whose organization requires SSO sign-in. */
  z.object({ outcome: z.literal('sso_required') }),
  z.object({ outcome: z.literal('retry') }),
  z.object({ outcome: z.literal('ready'), accountId: z.string().min(1) }),
  z.object({
    outcome: z.literal('credential'),
    accountId: z.string().min(1),
    publicKey: z.base64url(),
    userHandle: z.base64url(),
    signCount: z.number().int().nonnegative(),
  }),
]);
export type UtsSignInResolveResponse = z.output<typeof UtsSignInResolveResponseSchema>;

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
    email: z.email().max(254),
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
  z.object({ outcome: z.literal('sso_required') }),
  z.object({ outcome: z.literal('email_signup_disabled') }),
  z.object({ outcome: z.literal('rate_limited') }),
  z.object({ outcome: z.literal('step_up'), methods: z.array(z.string().min(1)).max(16) }),
  z.object({ outcome: z.literal('invalid_email') }),
  z.object({ outcome: z.literal('refused') }),
  z.object({ outcome: z.literal('retry') }),
]);
export type UtsSignInCreateResponse = z.output<typeof UtsSignInCreateResponseSchema>;
