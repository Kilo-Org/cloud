import type { UUID } from 'node:crypto';
import { captureException } from '@sentry/nextjs';
import * as z from 'zod';
import type { StsEnvironment } from '@kilocode/sts-contracts';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import {
  SsoRequiredDomainError,
  createOrUpdateUser,
  findUserIdentityByNormalizedEmail,
} from '@/lib/user';
import {
  exactProviderKey,
  webAuthProviderId,
  webProviderAccountId,
} from '@/lib/auth/uts-signin-identity';
import { settleMirror } from '@/lib/auth/uts-signin-settle';
import {
  planSignupImport,
  signupIdentity,
  type SignupIdentity,
  type SignupImportPlanContinuityRegistrations,
} from '@/lib/auth/uts-signup-import';
import { isEmailSignupDisabled } from '@/lib/auth/email-signup-switch';
import { validateMagicLinkSignupEmail } from '@/lib/schemas/email';
import { kilocode_users as users, user_auth_provider as methods } from '@kilocode/db/schema';
import {
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_SIGN_IN_CREATE_SCOPE,
  UtsSignInCreateRequestSchema,
  type UtsSignInCreateRequest,
  type UtsSignInCreateResponse,
} from '@kilocode/uts-contracts';
import { primeBouncerAuth } from '@kilocode/web-shared/lib/bouncer/sts-auth';
import { webMirrorAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import {
  createUtsImportContinuityReader,
  type UtsImportContinuityReader,
} from '@kilocode/web-shared/lib/uts-bff/account-import-provider-registration';
import { and, eq } from 'drizzle-orm';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SIGN_IN_CREATE_SCOPE, workload: 'uts', caller: 'uts' }];
const MAX_SIGN_IN_CREATE_BODY_BYTES = 32 * 1024;
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function errorDetails(error: unknown): {
  name: string;
  status?: number;
  code?: string;
} {
  const record =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const rawName =
    error instanceof Error
      ? error.name
      : typeof record?.name === 'string'
        ? record.name
        : typeof error;
  const details: { name: string; status?: number; code?: string } = {
    name: SAFE_ERROR_CODE.test(rawName) ? rawName : 'Error',
  };
  if (typeof record?.status === 'number' && Number.isInteger(record.status)) {
    details.status = record.status;
  }
  const cause =
    record?.cause !== null && typeof record?.cause === 'object'
      ? (record.cause as Record<string, unknown>)
      : undefined;
  const rawCode =
    typeof record?.code === 'string'
      ? record.code
      : typeof cause?.code === 'string'
        ? cause.code
        : undefined;
  if (rawCode !== undefined && SAFE_ERROR_CODE.test(rawCode)) {
    details.code = rawCode;
  }
  return details;
}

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
  // One user-rooted read answers both the admission and the method it created. The join carries the
  // provider, subject and creation instant, so a method linked later — which runs in a later
  // transaction and so has a strictly greater timestamp — is not the method this admission created.
  const [admitted] = await db
    .select({
      id: users.id,
      userEmail: users.google_user_email,
      methodEmail: methods.email,
    })
    .from(users)
    .leftJoin(
      methods,
      and(
        eq(methods.kilo_user_id, users.id),
        eq(methods.provider, webAuthProviderId(provider)),
        eq(
          methods.provider_account_id,
          provider === 'email' ? email : webProviderAccountId(provider, subject)
        ),
        eq(methods.created_at, users.created_at)
      )
    )
    .where(eq(users.id, admissionId))
    .limit(1);
  if (!admitted) return null;
  if (admitted.methodEmail === null) return 'reused';
  if (getDeliveredEmailAddress(admitted.userEmail) !== email) return 'reused';
  if (getDeliveredEmailAddress(admitted.methodEmail) !== email) return 'reused';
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
  identity: SignupIdentity,
  readContinuity?: UtsImportContinuityReader,
  continuityRegistrations?: SignupImportPlanContinuityRegistrations
): Promise<UtsSignInCreateResponse> {
  const settled = await settleMirror({
    subject,
    sso: true,
    expected: identity,
    readContinuity,
    continuityRegistrations,
    // A signup may only land on an account outside an SSO-required domain.
    answerFor: snapshot =>
      snapshot.sso_authority !== null ? ({ outcome: 'sso_required' } as const) : null,
  });
  if (settled.outcome === 'refused') return refused(provider, settled.reason);
  if (settled.outcome === 'mailbox_unverified') return refused(provider, settled.reason);
  return settled;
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

  // Share one lazy continuity reader within this create request so continuity providers do not
  // fetch UTS registration evidence twice (once during planning, once during mirror settlement).
  const readContinuity = createUtsImportContinuityReader();

  const domain = getLowerDomainFromEmail(email);
  // Planning is read-only. Keep its failure handled until the earlier gates
  // have answered; awaiting the original promise keeps its failure precedence.
  const planPromise = planSignupImport(
    {
      provider,
      subject: input.provider === 'email' ? email : input.subject,
      email,
      emailVerified: input.provider === 'email' ? true : input.emailVerified,
      ...(input.provider === 'email'
        ? {}
        : { clientId: input.clientId, hostedDomain: input.hostedDomain }),
      environment,
    },
    { readContinuity }
  );
  void planPromise.catch(() => undefined);

  // Overlap all six independent read-only preflight checks in one window, then evaluate
  // results and errors in exact original precedence order below.
  const [
    admittedResult,
    exactResult,
    blacklistedResult,
    blockedTldResult,
    ssoResult,
    existingByEmailResult,
  ] = await Promise.allSettled([
    admittedAccount(admissionId, provider, identity.subject, email),
    db.query.user_auth_provider.findFirst({
      where: exactProviderKey(provider, identity.subject),
      columns: { kilo_user_id: true },
    }),
    isEmailBlacklisted(email),
    isBlockedTLD(email),
    domain ? resolveSsoAuthorityForDomain(domain) : Promise.resolve(null),
    findUserIdentityByNormalizedEmail(email),
  ]);
  if (admittedResult.status === 'rejected') throw admittedResult.reason;
  const admitted = admittedResult.value;
  if (admitted === 'reused') return refused(provider, 'admission_reused');
  if (admitted !== null) return settleExisting(provider, admitted, identity, readContinuity);
  if (exactResult.status === 'rejected') throw exactResult.reason;
  const exact = exactResult.value;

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
    return settleExisting(provider, exact.kilo_user_id, identity, readContinuity);
  }

  if (provider === 'email') {
    // The magic-link signup rules, so a `+` alias or uppercase address is refused as in Web.
    if (!validateMagicLinkSignupEmail(input.email).valid) return { outcome: 'invalid_email' };
  }

  if (blacklistedResult.status === 'rejected') throw blacklistedResult.reason;
  if (blacklistedResult.value) return refused(provider, 'email_domain_blocked');
  if (blockedTldResult.status === 'rejected') throw blockedTldResult.reason;
  if (blockedTldResult.value) return refused(provider, 'email_domain_blocked');
  if (!domain) return { outcome: 'invalid_email' };
  if (ssoResult.status === 'rejected') throw ssoResult.reason;
  const sso = ssoResult.value;
  if (sso === null) return { outcome: 'invalid_email' };
  if (sso.status === 'required') return { outcome: 'sso_required' };
  if (sso.status === 'misconfigured') return refused(provider, 'sso_policy_misconfigured');
  if (existingByEmailResult.status === 'rejected') throw existingByEmailResult.reason;
  const existingByEmail = existingByEmailResult.value;

  // A signup never links onto an existing account, however it was created. A concurrent request
  // with our admission id may be the account that just appeared.
  if (existingByEmail) {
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
  const plan = await planPromise;
  if (!plan.importable) return plan.retry ? { outcome: 'retry' } : refused(provider, plan.reason);

  // A provider that sends no name gets the address's local part, as Web sign-up always did.
  const name =
    (input.provider === 'email' ? '' : input.name?.trim()) ||
    email.slice(0, email.lastIndexOf('@'));
  const forwarded = new Headers({ 'x-vercel-forwarded-for': input.clientIp });
  if (input.ja4 !== undefined) forwarded.set('x-vercel-ja4-digest', input.ja4);
  let result;
  try {
    result = await createOrUpdateUser(
      {
        google_user_email: email,
        google_user_name: name,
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
  if (result.success)
    return settleExisting(
      provider,
      result.user.id,
      identity,
      readContinuity,
      plan.continuityRegistrations
    );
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
  if (result.error === 'ACCOUNT-ALREADY-LINKED') return { outcome: 'method_in_use' };
  if (result.error === 'EMAIL-SIGNUP-DISABLED') return { outcome: 'email_signup_disabled' };
  if (result.error === 'SIGNUP-RATE-LIMITED') return { outcome: 'rate_limited' };
  if (result.error === 'SIGNUP-STEP-UP') return { outcome: 'step_up', methods: result.methods };
  if (result.error === 'SIGNUP-UNAVAILABLE') return { outcome: 'retry' };
  return refused(provider, result.error);
}

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, { outcome: 'retry' });
  if (!admission.ok) return admission.response;
  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_SIGN_IN_CREATE_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return Response.json({ error: 'payload_too_large' }, { status: 413, headers });
    }
    throw error;
  }
  const parsed = UtsSignInCreateRequestSchema.safeParse(rawBody);
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  if (!webAccountCopyEnabled()) return new Response(null, { status: 404, headers });
  // The request is authenticated, valid, and enabled: warm the three cold STS mints this signup
  // may need (Bouncer signup-decide inside createOrUpdateUser, and UTS account check/import).
  primeBouncerAuth('bouncer:signup.decide');
  webMirrorAccountOperator()?.prime([UTS_ACCOUNT_CHECK_SCOPE, UTS_ACCOUNT_IMPORT_SCOPE]);
  try {
    return Response.json(await create(parsed.data, admission.deployment.environment), {
      headers,
    });
  } catch (error) {
    const details = errorDetails(error);
    console.error(
      JSON.stringify({
        event: 'uts.sign_in_create.error',
        provider: parsed.data.provider,
        error: details,
      })
    );
    captureException(new Error('UTS sign-in create failed'), {
      tags: { operation: 'uts_sign_in_create', provider: parsed.data.provider },
      extra: { error: details },
    });
    return Response.json({ outcome: 'retry' }, { status: 503, headers });
  }
}
