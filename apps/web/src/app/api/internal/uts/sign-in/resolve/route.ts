import {
  verifyServiceToken,
  webStsDeployment,
  type WebStsDeployment,
} from '@/lib/internal-api-auth';
import { recordUtsSignInObservation } from '@/lib/auth/uts-account-import';
import { lookupSso } from '@/lib/organizations/workos-authority';
import { createOrUpdateUser } from '@/lib/user';
import { exactProviderKey } from '@/lib/auth/uts-signin-identity';
import { deliverSnapshot, pendingAuthority, ssoRequiredFor } from '@/lib/auth/uts-signin-settle';
import {
  kilocode_users as users,
  organization_membership_removals,
  passkey_credentials as passkeys,
  user_auth_provider as methods,
  uts_mailbox_proof_corrections,
} from '@kilocode/db/schema';
import {
  UTS_SIGN_IN_RESOLVE_SCOPE,
  UtsSignInResolveRequestSchema,
  type UtsSignInResolveRequest,
  type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
} from '@kilocode/web-shared/lib/email-address';
import { addSsoUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import {
  getWebCopyRpId,
  webAccountCopyEnabled,
} from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { webCopySubject } from '@kilocode/web-shared/lib/uts-bff/account-import-marker';
import { webMirrorAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import {
  utsAuthMethodProofSchema,
  WORKOS_PROOF_ISSUER,
  type UtsAuthMethodProof,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { loadWebAccountMirror } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import {
  advanceUserAuthorityVersion,
  readUserAuthorityVersion,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { and, eq, or, sql } from 'drizzle-orm';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SIGN_IN_RESOLVE_SCOPE, workload: 'uts', caller: 'uts' }];
const missing = { outcome: 'missing' } as const;
const refused = { outcome: 'refused' } as const;
const retry = { outcome: 'retry' } as const;
const emailInUse = { outcome: 'email_in_use' } as const;
const ssoRequired = { outcome: 'sso_required' } as const;

function primaryMailboxIndex(email: string) {
  return or(
    eq(sql`lower(${users.google_user_email})`, email),
    eq(users.normalized_email, normalizeEmail(email))
  );
}

async function collisionOutcome(email: string) {
  const existing = await db.query.kilocode_users.findFirst({
    where: primaryMailboxIndex(getDeliveredEmailAddress(email)),
    columns: { id: true },
  });
  if (!existing) return missing;
  return (await ssoRequiredFor(existing.id)) ? ssoRequired : emailInUse;
}

async function enrollMailbox(
  email: string
): Promise<{ id: string } | typeof missing | typeof refused | typeof retry> {
  const candidates = await db
    .select({ id: users.id, email: users.google_user_email })
    .from(users)
    .where(primaryMailboxIndex(email))
    .orderBy(users.id)
    .limit(2);
  if (candidates.length === 0) return missing;
  if (candidates.length !== 1 || getDeliveredEmailAddress(candidates[0].email) !== email)
    return refused;
  const reserved = await webMirrorAccountOperator()?.emailReserved(candidates[0].id, email);
  if (reserved !== false) return reserved ? refused : retry;
  return withWebAuthorityWriter(async tx => {
    const locked = await tx
      .select({ id: users.id, email: users.google_user_email })
      .from(users)
      .where(primaryMailboxIndex(email))
      .orderBy(users.id)
      .limit(2)
      .for('update');
    if (
      locked.length !== 1 ||
      locked[0].id !== candidates[0].id ||
      getDeliveredEmailAddress(locked[0].email) !== email
    )
      return retry;
    const { id } = locked[0];
    const user = await tx.query.kilocode_users.findFirst({
      where: and(eq(users.id, id), webCopySubject(users.id, users.is_bot)),
      columns: { blocked_at: true, blocked_reason: true, account_deletion_requested_at: true },
    });
    if (!user || isBlockedAccount(user) || hasPendingDeletionRequest(user)) return refused;
    const version = await readUserAuthorityVersion(tx, id);
    if (version?.deleted || version?.mailboxUnconfirmed) return refused;
    if (await pendingAuthority(tx, id)) return retry;
    const correction = await tx.query.uts_mailbox_proof_corrections.findFirst({
      where: eq(uts_mailbox_proof_corrections.user_id, id),
      columns: { id: true },
    });
    const domain = getLowerDomainFromEmail(email);
    if (
      correction ||
      !domain ||
      (await resolveSsoAuthorityForDomain(domain, tx)).status !== 'not_required'
    )
      return refused;
    const inserted = await tx
      .insert(methods)
      .values({
        provider: 'email',
        provider_account_id: email,
        kilo_user_id: id,
        email,
        avatar_url: '',
      })
      .onConflictDoNothing()
      .returning({ owner: methods.kilo_user_id });
    if (inserted.length !== 0) {
      await advanceUserAuthorityVersion(tx, id);
      return { id };
    }
    const existing = await tx.query.user_auth_provider.findFirst({
      where: and(eq(methods.provider, 'email'), eq(methods.provider_account_id, email)),
      columns: { kilo_user_id: true, email: true },
    });
    return existing?.kilo_user_id === id && getDeliveredEmailAddress(existing.email) === email
      ? { id }
      : refused;
  });
}

type WorkosSignIn = Extract<UtsSignInResolveRequest, { provider: 'workos' }>;

type ExistingAccount = {
  id: string;
  google_user_email: string;
  is_bot: boolean;
  blocked_at: string | null;
  blocked_reason: string | null;
  account_deletion_requested_at: string | null;
};

/** The proof of the WorkOS identity UTS authenticated, when WorkOS still ties it to this org. */
async function workosProof(input: WorkosSignIn, environment: WebStsDeployment['environment']) {
  if (getLowerDomainFromEmail(getDeliveredEmailAddress(input.email)) !== input.domain) return null;
  const policy = await resolveSsoAuthorityForDomain(input.domain);
  if (policy.status !== 'required' || policy.sourceOrganizationId !== input.appOrganizationId)
    return null;
  const workos = await lookupSso(input.appOrganizationId);
  if (
    !workos ||
    workos.id !== input.organization ||
    !workos.connectionIds.includes(input.connection) ||
    !workos.verifiedDomains.includes(input.domain)
  )
    return null;
  return utsAuthMethodProofSchema.parse({
    provider: 'workos',
    providerAccountId: input.subject,
    subject: input.subject,
    issuer: WORKOS_PROOF_ISSUER,
    clientId: input.clientId,
    verifiedEmail: null,
    workosConnectionId: input.connection,
    workosOrganizationId: input.organization,
    observedAt: new Date().toISOString(),
    sourceEnvironment: environment,
  });
}

async function provisionWorkos(input: WorkosSignIn, proof: UtsAuthMethodProof) {
  const email = getDeliveredEmailAddress(input.email);
  if ((await isEmailBlacklisted(email)) || (await isBlockedTLD(email)))
    return { outcome: 'refused', reason: 'email_domain_blocked' } as const;
  const result = await createOrUpdateUser(
    {
      provider: 'workos',
      provider_account_id: input.subject,
      google_user_email: email,
      google_user_name: '',
      google_user_image_url: '',
      hosted_domain: input.domain,
    },
    undefined,
    false,
    input.clientIp ? new Headers({ 'x-forwarded-for': input.clientIp }) : undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      newAccountOnly: true,
      ssoSignup: { organizationId: input.appOrganizationId, domain: input.domain, proof },
    }
  );
  if (result.success) return { outcome: 'created', id: result.user.id } as const;
  if (result.error === 'EMAIL-ALREADY-USED') {
    const raced = await db.query.user_auth_provider.findFirst({
      where: exactProviderKey(input.provider, input.subject),
      columns: { kilo_user_id: true },
    });
    return raced
      ? ({ outcome: 'linked', id: raced.kilo_user_id } as const)
      : ({ outcome: 'email_in_use' } as const);
  }
  return result.error === 'SIGNUP-UNAVAILABLE'
    ? retry
    : ({ outcome: 'refused', reason: 'signup_refused' } as const);
}

type MailboxOwner =
  | { outcome: 'none' }
  | { outcome: 'ambiguous' }
  | { outcome: 'owner'; account: ExistingAccount };

/** The account whose primary address delivers to this mailbox, when exactly one does. */
async function mailboxOwner(email: string): Promise<MailboxOwner> {
  const found = await db
    .select({
      id: users.id,
      google_user_email: users.google_user_email,
      is_bot: users.is_bot,
      blocked_at: users.blocked_at,
      blocked_reason: users.blocked_reason,
      account_deletion_requested_at: users.account_deletion_requested_at,
    })
    .from(users)
    .where(primaryMailboxIndex(email))
    .orderBy(users.id)
    .limit(2);
  if (found.length === 0) return { outcome: 'none' };
  const [account] = found;
  if (found.length !== 1 || getDeliveredEmailAddress(account.google_user_email) !== email)
    return { outcome: 'ambiguous' };
  return { outcome: 'owner', account };
}

/**
 * Why this existing account must not take the live WorkOS identity, or `null` when it may. The
 * removal tombstone is checked before any write, so a sign-in never replaces the sign-in methods
 * of an account the organization removed.
 */
async function workosIdentityRefusal(account: ExistingAccount, input: WorkosSignIn) {
  if (
    account.is_bot ||
    account.id.startsWith('uts_') ||
    account.id.startsWith('sales-demo-member-')
  )
    return 'account_ineligible';
  if (isGoneOrDeletingBlockedReason(account.blocked_reason)) return 'account_deleted';
  if (isBlockedAccount(account)) return 'account_blocked';
  if (hasPendingDeletionRequest(account)) return 'account_deletion_requested';
  if (getLowerDomainFromEmail(account.google_user_email) !== input.domain) return 'domain_mismatch';
  const removal = await db.query.organization_membership_removals.findFirst({
    where: and(
      eq(organization_membership_removals.organization_id, input.appOrganizationId),
      eq(organization_membership_removals.kilo_user_id, account.id)
    ),
    columns: { id: true },
  });
  return removal ? 'organization_removed' : null;
}

/**
 * Settles the live WorkOS identity onto the Web account that holds it: the exact WorkOS subject,
 * or else the one account whose primary address delivers to the proven mailbox. Linking replaces
 * the account's sign-in methods exactly as a Web SSO sign-in does, so a stale WorkOS profile id is
 * replaced rather than refused.
 */
async function reconcileWorkosSignIn(
  input: WorkosSignIn,
  proof: UtsAuthMethodProof,
  exactId: string | undefined
): Promise<
  | { outcome: 'account'; id: string }
  | { outcome: 'refused'; reason: string }
  | typeof retry
  | typeof emailInUse
> {
  let account: ExistingAccount | undefined;
  if (exactId !== undefined) {
    account = await db.query.kilocode_users.findFirst({
      where: eq(users.id, exactId),
      columns: {
        id: true,
        google_user_email: true,
        is_bot: true,
        blocked_at: true,
        blocked_reason: true,
        account_deletion_requested_at: true,
      },
    });
    if (!account) return { outcome: 'refused', reason: 'account_missing' };
  } else {
    const owner = await mailboxOwner(getDeliveredEmailAddress(input.email));
    if (owner.outcome === 'ambiguous') return { outcome: 'refused', reason: 'account_ambiguous' };
    account = owner.outcome === 'owner' ? owner.account : undefined;
  }
  if (!account) {
    const provisioned = await provisionWorkos(input, proof);
    if (provisioned.outcome === 'created') return { outcome: 'account', id: provisioned.id };
    if (provisioned.outcome === 'linked')
      return reconcileWorkosSignIn(input, proof, provisioned.id);
    return provisioned;
  }
  const reason = await workosIdentityRefusal(account, input);
  if (reason) return { outcome: 'refused', reason };
  let id = account.id;
  if (exactId === undefined) {
    // The stored spelling resolves the account exactly, so a case variant cannot insert another.
    const linked = await createOrUpdateUser(
      {
        provider: 'workos',
        provider_account_id: input.subject,
        google_user_email: account.google_user_email,
        google_user_name: '',
        google_user_image_url: '',
        hosted_domain: input.domain,
      },
      undefined,
      true,
      input.clientIp ? new Headers({ 'x-forwarded-for': input.clientIp }) : undefined
    );
    if (!linked.success)
      return linked.error === 'SIGNUP-UNAVAILABLE'
        ? retry
        : { outcome: 'refused', reason: 'link_refused' };
    id = linked.user.id;
  }
  await recordUtsSignInObservation(
    id,
    { provider: 'workos', provider_account_id: input.subject },
    proof
  );
  await addSsoUserToOrganization(input.appOrganizationId, id, { isNewUser: false });
  return { outcome: 'account', id };
}

async function resolve(
  input: UtsSignInResolveRequest,
  environment: WebStsDeployment['environment']
): Promise<UtsSignInResolveResponse> {
  // The reason names no account or credential, only which check refused the copy.
  const refuse = (reason: string, outcome: typeof refused | typeof ssoRequired = refused) => {
    console.warn(
      JSON.stringify({ event: 'uts.sign_in_resolve.refused', provider: input.provider, reason })
    );
    return outcome;
  };
  let id: string | undefined;
  if (input.provider === 'email') {
    const enrolled = await enrollMailbox(getDeliveredEmailAddress(input.subject));
    if ('outcome' in enrolled) return enrolled;
    id = enrolled.id;
  } else if (input.provider === 'passkey') {
    if (input.rpId !== getWebCopyRpId()) return refused;
    const key = await db.query.passkey_credentials.findFirst({
      where: eq(passkeys.credential_id, input.subject),
      columns: { kilo_user_id: true },
    });
    id = key?.kilo_user_id;
  } else {
    // Provider e-mail is only a collision hint when the exact key is absent. It never names an owner.
    const method = await db.query.user_auth_provider.findFirst({
      where: exactProviderKey(input.provider, input.subject),
      columns: { kilo_user_id: true },
    });
    if (!method && input.provider !== 'workos' && input.emailHint) {
      const collision = await collisionOutcome(input.emailHint);
      if (collision !== missing) return collision;
    }
    id = method?.kilo_user_id;
    if (input.provider === 'workos') {
      // UTS authenticated this exact subject in its own WorkOS callback: that is its proof.
      const proof = await workosProof(input, environment);
      if (!proof) return refuse('workos_identity');
      const settled = await reconcileWorkosSignIn(input, proof, id);
      if (settled.outcome === 'refused') return refuse(settled.reason);
      if (settled.outcome !== 'account') return settled;
      id = settled.id;
    }
  }
  if (id === undefined) return missing;
  const subject = id;
  // The owner's own row answers a blocked or deleted status before anything downstream: the copy
  // may refuse such an account for another reason and the SSO redirect may still be configured,
  // but neither may hide that the account is gone.
  const owner = await db.query.kilocode_users.findFirst({
    where: eq(users.id, subject),
    columns: { blocked_at: true, blocked_reason: true },
  });
  if (owner) {
    if (isGoneOrDeletingBlockedReason(owner.blocked_reason)) return refuse('account_deleted');
    if (isBlockedAccount(owner)) return refuse('account_blocked');
  }
  // A resolved SSO redirect answers before the copy: its provider-registration lookup can stall
  // for the whole outer deadline, and no copy state can change that answer.
  if (
    input.provider !== 'workos' &&
    input.provider !== 'passkey' &&
    (await ssoRequiredFor(subject))
  )
    return refuse('sso_required', ssoRequired);
  const source = await loadWebAccountMirror(subject);
  if (source.outcome === 'temporarily_unavailable') return retry;
  if (source.outcome === 'budget_exhausted') return retry;
  if (source.outcome !== 'snapshot') return refuse(source.reason);
  // The authority version can mark the account deleted before its row carries the reason.
  if (source.snapshot.status !== 'active') return refuse(`account_${source.snapshot.status}`);
  const snapshot = source.snapshot;
  if (input.provider === 'passkey') {
    const key = snapshot.passkeys.find(row => row.credential_id === input.subject);
    if (!key || input.rpId !== snapshot.rp_id || snapshot.sso_authority !== null) return refused;
    if (input.phase === 'verify')
      return {
        outcome: 'credential',
        accountId: subject,
        publicKey: key.public_key,
        userHandle: key.user_handle,
        signCount: key.sign_count,
      };
  } else {
    const exact = snapshot.verified_identities.some(
      row =>
        row.provider === input.provider &&
        row.provider_subject ===
          (input.provider === 'email' ? getDeliveredEmailAddress(input.subject) : input.subject)
    );
    if (!exact) return refuse('method_not_in_snapshot');
    const sso = snapshot.sso_authority;
    if (input.provider === 'workos') {
      if (
        sso === null ||
        sso.app_organization_id !== input.appOrganizationId ||
        sso.workos_connection_id !== input.connection ||
        sso.workos_organization_id !== input.organization ||
        getLowerDomainFromEmail(snapshot.primary_email) !== input.domain
      )
        return refuse('sso_authority_mismatch');
    } else if (sso !== null) return refuse('sso_required', ssoRequired);
  }
  const delivered = await deliverSnapshot(subject, snapshot);
  if (delivered.outcome === 'retry') return retry;
  if (delivered.outcome === 'refused') return refuse(delivered.reason);
  return { outcome: 'ready', accountId: delivered.accountId };
}

export async function POST(request: Request): Promise<Response> {
  const deployment = await webStsDeployment();
  if (!deployment) return Response.json(retry, { status: 503, headers });
  const auth = await verifyServiceToken(
    request,
    deployment,
    grants,
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
  );
  if (!auth.ok) return auth.response;
  const parsed = UtsSignInResolveRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  if (!webAccountCopyEnabled()) return new Response(null, { status: 404, headers });
  try {
    return Response.json(await resolve(parsed.data, deployment.environment), { headers });
  } catch {
    return Response.json(retry, { status: 503, headers });
  }
}
