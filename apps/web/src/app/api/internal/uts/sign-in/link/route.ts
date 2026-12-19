import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { linkAccountToExistingUser } from '@/lib/user';
import { authorizeSignInMethodChange } from '@/lib/auth/sign-in-method-change';
import { webAuthProviderId } from '@/lib/auth/uts-signin-identity';
import { settleMirror } from '@/lib/auth/uts-signin-settle';
import { buildUtsOAuthMethodProof } from '@/lib/auth/uts-signup-import';
import {
  providerSubjectKeys,
  UTS_SIGN_IN_LINK_PATH,
  UTS_SIGN_IN_LINK_SCOPE,
  UtsSignInLinkRequestSchema,
  type UtsSignInLinkResponse,
} from '@kilocode/uts-contracts';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { WebAuthorityHoldUnavailable } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SIGN_IN_LINK_SCOPE, workload: 'uts', caller: 'uts' }];

function json(body: UtsSignInLinkResponse, status = 200): Response {
  return Response.json(body, { status, headers });
}

/**
 * Attaches an OAuth sign-in method UTS authenticated (after Tier A `method_add` gate verification)
 * to an existing Web-managed account, then triggers immediate mirror settlement so UTS holds the
 * updated `sign_in_methods` copy before redirecting the user back to `/connected-accounts`.
 */
export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, { outcome: 'retry' });
  if (!admission.ok) return admission.response;

  const parsed = UtsSignInLinkRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  }
  if (!webAccountCopyEnabled()) {
    return new Response(null, { status: 404, headers });
  }
  const input = parsed.data;
  const webProvider = webAuthProviderId(input.provider);

  const user = await findUserById(input.accountId);
  if (!user) return json({ outcome: 'refused', reason: 'account_not_found' });
  if (isBlockedAccount(user)) return json({ outcome: 'refused', reason: 'account_blocked' });

  const policyRefusal = await authorizeSignInMethodChange({
    user,
    change: 'link',
    provider: webProvider,
  });
  if (policyRefusal !== null) return json({ outcome: 'sso_required' });

  const effectiveEmail = input.email ?? user.google_user_email;
  if (await isEmailBlacklisted(effectiveEmail)) {
    return json({ outcome: 'refused', reason: 'email_blacklisted' });
  }

  const mapped = buildUtsOAuthMethodProof({
    provider: input.provider,
    subject: input.subject,
    email: input.email,
    emailVerified: input.emailVerified,
    clientId: input.clientId,
    hostedDomain: input.hostedDomain,
    observedAt: input.observedAt,
    environment: admission.deployment.environment,
  });

  const fallbackName = effectiveEmail.split('@')[0] ?? '';
  let result;
  try {
    result = await linkAccountToExistingUser(
      user.id,
      {
        google_user_email: effectiveEmail,
        google_user_name: input.name?.trim() || fallbackName,
        google_user_image_url: input.imageUrl ?? '',
        hosted_domain: mapped.hostedDomain,
        provider: webProvider,
        provider_account_id: mapped.providerAccountId,
        display_name: null,
      },
      undefined,
      {
        utsImportProof: mapped.proof,
        auditRequest: { route: UTS_SIGN_IN_LINK_PATH, ip: input.clientIp ?? null },
      }
    );
  } catch (error) {
    if (error instanceof WebAuthorityHoldUnavailable) return json({ outcome: 'retry' });
    throw error;
  }

  if (!result.success) {
    switch (result.error) {
      case 'ACCOUNT-ALREADY-LINKED':
        return json({ outcome: 'method_in_use' });
      case 'PROVIDER-ALREADY-LINKED':
        return json({ outcome: 'provider_already_linked' });
      case 'SIGNUP-UNAVAILABLE':
        return json({ outcome: 'retry' });
      default:
        return json({ outcome: 'refused', reason: result.error });
    }
  }

  const [bareSubject] = providerSubjectKeys(input.provider, input.subject, CLAUDE_OIDC_ISSUER);
  // Best-effort immediate mirror settlement: Web already committed the authoritative row and the
  // outbox drain remains the backstop if UTS delivery returns retry or is temporarily unreachable.
  await settleMirror({
    subject: user.id,
    sso: false,
    expected: { provider: input.provider, subject: bareSubject },
  }).catch(() => undefined);

  return json({ outcome: 'linked' });
}
