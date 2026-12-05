import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { createOrUpdateUser, findUserByNormalizedEmail } from '@/lib/user';
import {
  exactProviderKey,
  webAuthProviderId,
  webProviderAccountId,
} from '@/lib/auth/uts-signin-identity';
import { deliverSnapshot, ssoRequiredFor } from '@/lib/auth/uts-signin-settle';
import { isEmailSignupDisabled } from '@/lib/auth/email-signup-switch';
import { validateMagicLinkSignupEmail } from '@/lib/schemas/email';
import { kilocode_users as users } from '@kilocode/db/schema';
import {
  UTS_SIGN_IN_CREATE_SCOPE,
  UtsSignInCreateRequestSchema,
  type UtsSignInCreateRequest,
  type UtsSignInCreateResponse,
} from '@kilocode/uts-contracts';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { loadWebAccountMirror } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { eq } from 'drizzle-orm';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SIGN_IN_CREATE_SCOPE, workload: 'uts', caller: 'uts' }];

/** The hosted domain legacy Web records for each provider's first-time signup. */
function hostedDomainFor(input: UtsSignInCreateRequest, email: string): string | null {
  if (input.provider === 'email') {
    return getLowerDomainFromEmail(email) ?? hosted_domain_specials.email;
  }
  if (input.provider === 'google') {
    return input.hostedDomain ?? hosted_domain_specials.non_workspace_google_account;
  }
  return (
    {
      anaconda: hosted_domain_specials.anaconda,
      openai: hosted_domain_specials.openai,
      anthropic: hosted_domain_specials.claude,
      apple: hosted_domain_specials.apple,
      github: hosted_domain_specials.github,
      gitlab: hosted_domain_specials.gitlab,
      discord: hosted_domain_specials.discord,
      linkedin: hosted_domain_specials.linkedin,
    } satisfies Record<Exclude<typeof input.provider, 'email' | 'google'>, string>
  )[input.provider];
}

function refused(provider: UtsSignInCreateRequest['provider'], reason: string) {
  // The reason names no account, address or address fragment.
  console.warn(JSON.stringify({ event: 'uts.sign_in_create.refused', provider, reason }));
  return { outcome: 'refused' } as const;
}

/**
 * Mirrors an account that already owns the exact provider identity, or that settled from a
 * raced create. Owner status and SSO answer before the copy, as they do on sign-in.
 */
async function settleExisting(
  provider: UtsSignInCreateRequest['provider'],
  subject: string
): Promise<UtsSignInCreateResponse> {
  const owner = await db.query.kilocode_users.findFirst({
    where: eq(users.id, subject),
    columns: { blocked_at: true, blocked_reason: true },
  });
  if (owner) {
    if (isGoneOrDeletingBlockedReason(owner.blocked_reason))
      return refused(provider, 'account_deleted');
    if (isBlockedAccount(owner)) return refused(provider, 'account_blocked');
  }
  if (await ssoRequiredFor(subject)) return { outcome: 'sso_required' };
  const source = await loadWebAccountMirror(subject);
  if (source.outcome === 'temporarily_unavailable' || source.outcome === 'budget_exhausted')
    return { outcome: 'retry' };
  if (source.outcome !== 'snapshot') return refused(provider, source.reason);
  if (source.snapshot.status !== 'active')
    return refused(provider, `account_${source.snapshot.status}`);
  // A signup may only land on an account outside an SSO-required domain.
  if (source.snapshot.sso_authority !== null) return { outcome: 'sso_required' };
  const delivered = await deliverSnapshot(subject, source.snapshot);
  if (delivered.outcome === 'retry') return { outcome: 'retry' };
  if (delivered.outcome === 'refused') return refused(provider, delivered.reason);
  return { outcome: 'ready', accountId: delivered.accountId };
}

async function create(input: UtsSignInCreateRequest): Promise<UtsSignInCreateResponse> {
  const provider = input.provider;
  const email = getDeliveredEmailAddress(input.email);
  const subject = input.provider === 'email' ? email : input.subject;

  const exact = await db.query.user_auth_provider.findFirst({
    where: exactProviderKey(provider, subject),
    columns: { kilo_user_id: true },
  });
  if (exact) {
    // An email that already owns an account belongs to sign-in, not sign-up.
    if (provider === 'email') return { outcome: 'email_in_use' };
    return settleExisting(provider, exact.kilo_user_id);
  }

  if (provider === 'email') {
    // The magic-link signup rules, so a `+` alias or uppercase address is refused as in Web.
    if (!validateMagicLinkSignupEmail(input.email).valid) return { outcome: 'invalid_email' };
  }

  if ((await isEmailBlacklisted(email)) || (await isBlockedTLD(email)))
    return refused(provider, 'email_domain_blocked');

  const domain = getLowerDomainFromEmail(email);
  if (!domain) return { outcome: 'invalid_email' };
  const sso = await resolveSsoAuthorityForDomain(domain);
  if (sso.status === 'required') return { outcome: 'sso_required' };
  if (sso.status === 'misconfigured') return refused(provider, 'sso_policy_misconfigured');

  // A signup never links onto an existing account, however it was created.
  if (await findUserByNormalizedEmail(email)) return { outcome: 'email_in_use' };

  if (provider === 'email' && isEmailSignupDisabled()) return { outcome: 'email_signup_disabled' };

  // A signup only creates an account whose sign-in email the provider proved.
  if (input.provider !== 'email' && !input.emailVerified)
    return refused(provider, 'email_unverified');

  const forwarded = new Headers({ 'x-forwarded-for': input.clientIp });
  if (input.ja4 !== undefined) forwarded.set('x-vercel-ja4-digest', input.ja4);
  const result = await createOrUpdateUser(
    {
      google_user_email: email,
      google_user_name:
        input.provider === 'email' ? email.slice(0, email.lastIndexOf('@')) : (input.name ?? ''),
      google_user_image_url: input.provider === 'email' ? '' : (input.imageUrl ?? ''),
      hosted_domain: hostedDomainFor(input, email),
      provider: webAuthProviderId(provider),
      provider_account_id:
        input.provider === 'email' ? email : webProviderAccountId(input.provider, input.subject),
      display_name: null,
    },
    undefined,
    false,
    forwarded,
    undefined,
    undefined,
    undefined,
    undefined,
    { newAccountOnly: true }
  );
  if (result.success) return settleExisting(provider, result.user.id);
  if (result.error === 'EMAIL-ALREADY-USED' || result.error === 'DIFFERENT-OAUTH') {
    const raced = await db.query.user_auth_provider.findFirst({
      where: exactProviderKey(provider, subject),
      columns: { kilo_user_id: true },
    });
    return raced && provider !== 'email'
      ? settleExisting(provider, raced.kilo_user_id)
      : { outcome: 'email_in_use' };
  }
  if (result.error === 'EMAIL-SIGNUP-DISABLED') return { outcome: 'email_signup_disabled' };
  if (result.error === 'SIGNUP-RATE-LIMITED') return { outcome: 'rate_limited' };
  if (result.error === 'SIGNUP-STEP-UP') return { outcome: 'step_up', methods: result.methods };
  if (result.error === 'SIGNUP-UNAVAILABLE') return { outcome: 'retry' };
  return refused(provider, result.error);
}

export async function POST(request: Request): Promise<Response> {
  const deployment = await webStsDeployment();
  if (!deployment) return Response.json({ outcome: 'retry' }, { status: 503, headers });
  const auth = await verifyServiceToken(
    request,
    deployment,
    grants,
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
  );
  if (!auth.ok) return auth.response;
  const parsed = UtsSignInCreateRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  if (!webAccountCopyEnabled()) return new Response(null, { status: 404, headers });
  try {
    return Response.json(await create(parsed.data), { headers });
  } catch {
    return Response.json({ outcome: 'retry' }, { status: 503, headers });
  }
}
