import type { UUID } from 'node:crypto';
import * as z from 'zod';
import type { StsEnvironment } from '@kilocode/sts-contracts';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { SsoRequiredDomainError, createOrUpdateUser, findUserByNormalizedEmail } from '@/lib/user';
import {
  exactProviderKey,
  webAuthProviderId,
  webProviderAccountId,
} from '@/lib/auth/uts-signin-identity';
import { deliverSnapshot, ssoRequiredFor } from '@/lib/auth/uts-signin-settle';
import {
  planSignupImport,
  signupIdentity,
  type SignupIdentity,
} from '@/lib/auth/uts-signup-import';
import { isEmailSignupDisabled } from '@/lib/auth/email-signup-switch';
import { validateMagicLinkSignupEmail } from '@/lib/schemas/email';
import { kilocode_users as users, user_auth_provider as methods } from '@kilocode/db/schema';
import {
  UTS_SIGN_IN_CREATE_SCOPE,
  UtsSignInCreateRequestSchema,
  type UtsSignInCreateRequest,
  type UtsSignInCreateResponse,
} from '@kilocode/uts-contracts';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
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
import { and, eq } from 'drizzle-orm';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SIGN_IN_CREATE_SCOPE, workload: 'uts', caller: 'uts' }];

function refused(provider: UtsSignInCreateRequest['provider'], reason: string) {
  // The reason names no account, address or address fragment.
  console.warn(JSON.stringify({ event: 'uts.sign_in_create.refused', provider, reason }));
  return { outcome: 'refused' } as const;
}

/** The existing account an admission id already created, when it carries this request's identity. */
async function admittedAccount(
  admissionId: string,
  provider: UtsSignInCreateRequest['provider'],
  subject: string,
  email: string
): Promise<string | 'reused' | null> {
  const admitted = await db.query.kilocode_users.findFirst({
    where: eq(users.id, admissionId),
    columns: { id: true },
  });
  if (!admitted) return null;
  // The signup owner and its one method share the transaction's `now()`. A method linked later
  // runs in a later transaction, so its timestamp is strictly greater, and a callback proof
  // refresh never touches it.
  const [method] = await db
    .select({ userEmail: users.google_user_email, methodEmail: methods.email })
    .from(methods)
    .innerJoin(users, eq(methods.kilo_user_id, users.id))
    .where(
      and(
        eq(methods.kilo_user_id, admissionId),
        eq(methods.provider, webAuthProviderId(provider)),
        eq(
          methods.provider_account_id,
          provider === 'email' ? email : webProviderAccountId(provider, subject)
        ),
        eq(methods.created_at, users.created_at)
      )
    )
    .limit(1);
  if (!method) return 'reused';
  if (getDeliveredEmailAddress(method.userEmail) !== email) return 'reused';
  if (getDeliveredEmailAddress(method.methodEmail) !== email) return 'reused';
  return admitted.id;
}

/** Resumes the durable admission a concurrent request with this id committed, if any. */
async function resumeAdmission(
  admissionId: string,
  provider: UtsSignInCreateRequest['provider'],
  subject: string,
  email: string,
  identity: SignupIdentity
): Promise<UtsSignInCreateResponse | null> {
  const admitted = await admittedAccount(admissionId, provider, subject, email);
  if (admitted === 'reused') return refused(provider, 'admission_reused');
  return admitted === null ? null : settleExisting(provider, admitted, identity);
}

/**
 * Mirrors an account that already owns the exact provider identity, or that settled from a
 * raced create. Owner status and SSO answer before the copy, as they do on sign-in.
 */
async function settleExisting(
  provider: UtsSignInCreateRequest['provider'],
  subject: string,
  identity: SignupIdentity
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
  // An undelivered session end defers the copy; retry so a resumed signup keeps its admission.
  if (source.outcome === 'unsupported_snapshot' && source.reason === 'authority_effect_pending')
    return { outcome: 'retry' };
  if (source.outcome !== 'snapshot') return refused(provider, source.reason);
  if (source.snapshot.status !== 'active')
    return refused(provider, `account_${source.snapshot.status}`);
  // A signup may only land on an account outside an SSO-required domain.
  if (source.snapshot.sso_authority !== null) return { outcome: 'sso_required' };
  const delivered = await deliverSnapshot(subject, source.snapshot, identity);
  if (delivered.outcome === 'retry') return { outcome: 'retry' };
  if (delivered.outcome === 'refused') return refused(provider, delivered.reason);
  return { outcome: 'ready', accountId: delivered.accountId };
}

async function create(
  input: UtsSignInCreateRequest,
  environment: StsEnvironment
): Promise<UtsSignInCreateResponse> {
  const provider = input.provider;
  const email = getDeliveredEmailAddress(input.email);
  const admissionId = z
    .custom<UUID>(value => z.uuid().safeParse(value).success)
    .parse(input.admissionId);
  const identity = signupIdentity(
    provider,
    input.provider === 'email' ? email : input.subject,
    email
  );

  // A committed signup whose mirror delivery failed retries with its own admission id: settle the
  // account it already created instead of treating the address as taken.
  const resumed = await resumeAdmission(admissionId, provider, identity.subject, email, identity);
  if (resumed) return resumed;

  const exact = await db.query.user_auth_provider.findFirst({
    where: exactProviderKey(provider, identity.subject),
    columns: { kilo_user_id: true },
  });
  if (exact) {
    // A concurrent request with the same admission id can commit after the lookup above.
    const racedAdmission = await resumeAdmission(
      admissionId,
      provider,
      identity.subject,
      email,
      identity
    );
    if (racedAdmission) return racedAdmission;
    // An email that already owns an account belongs to sign-in, not sign-up.
    if (provider === 'email') return { outcome: 'email_in_use' };
    return settleExisting(provider, exact.kilo_user_id, identity);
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

  // A signup never links onto an existing account, however it was created. A concurrent request
  // with our admission id may be the account that just appeared.
  if (await findUserByNormalizedEmail(email)) {
    const racedAdmission = await resumeAdmission(
      admissionId,
      provider,
      identity.subject,
      email,
      identity
    );
    return racedAdmission ?? { outcome: 'email_in_use' };
  }

  if (provider === 'email' && isEmailSignupDisabled()) return { outcome: 'email_signup_disabled' };

  // A signup only creates an account whose sign-in email the provider proved.
  if (input.provider !== 'email' && !input.emailVerified)
    return refused(provider, 'email_unverified');

  // Decide importability from the same rules the mirror applies, before Bouncer, Stripe or a row
  // write, so a provider whose copy would reject the account never creates one.
  const plan = await planSignupImport({
    provider,
    subject: input.provider === 'email' ? email : input.subject,
    email,
    emailVerified: input.provider === 'email' ? true : input.emailVerified,
    ...(input.provider === 'email'
      ? {}
      : { clientId: input.clientId, hostedDomain: input.hostedDomain }),
    environment,
  });
  if (!plan.importable) return plan.retry ? { outcome: 'retry' } : refused(provider, plan.reason);

  const forwarded = new Headers({ 'x-forwarded-for': input.clientIp });
  if (input.ja4 !== undefined) forwarded.set('x-vercel-ja4-digest', input.ja4);
  let result;
  try {
    result = await createOrUpdateUser(
      {
        google_user_email: email,
        google_user_name:
          input.provider === 'email' ? email.slice(0, email.lastIndexOf('@')) : (input.name ?? ''),
        google_user_image_url: input.provider === 'email' ? '' : (input.imageUrl ?? ''),
        hosted_domain: plan.hostedDomain,
        provider: webAuthProviderId(provider),
        provider_account_id: plan.providerAccountId,
        display_name: null,
      },
      admissionId,
      false,
      forwarded,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        newAccountOnly: true,
        ...(plan.proof === null ? {} : { utsImportProof: plan.proof }),
        forbidSsoRequiredDomain: true,
      }
    );
  } catch (error) {
    // The domain policy became required inside the write; the transaction rolled back and its
    // Stripe customer was removed.
    if (error instanceof SsoRequiredDomainError) return { outcome: 'sso_required' };
    throw error;
  }
  if (result.success) return settleExisting(provider, result.user.id, identity);
  if (result.error === 'EMAIL-ALREADY-USED' || result.error === 'DIFFERENT-OAUTH') {
    const racedAdmission = await resumeAdmission(
      admissionId,
      provider,
      identity.subject,
      email,
      identity
    );
    if (racedAdmission) return racedAdmission;
    const raced = await db.query.user_auth_provider.findFirst({
      where: exactProviderKey(provider, identity.subject),
      columns: { kilo_user_id: true },
    });
    return raced && provider !== 'email'
      ? settleExisting(provider, raced.kilo_user_id, identity)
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
    return Response.json(await create(parsed.data, deployment.environment), { headers });
  } catch {
    return Response.json({ outcome: 'retry' }, { status: 503, headers });
  }
}
