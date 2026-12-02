import type { NextRequest } from 'next/server';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  browserSessionResponse,
  browserSessionSetup,
  isAppOriginSubmission,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  consumeBrowserContinuation,
  readBrowserAuthority,
  readBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  GUIDED_ENROLLMENT_RESUME_PATH,
  guidedLegacyIntent,
  guidedMigrationEnvironment,
  guidedPagePath,
  guidedRefusalPath,
  MOVE_ACCOUNT_PATH,
} from '@/lib/auth/guided-migration-config';
import { completeGuidedEnrollment } from '@/lib/auth/guided-enrollment';
import { guidedPreviousProofCookie } from '@/lib/auth/guided-previous-proof';
import { verifyGuidedWorkosAccount } from '@/lib/auth/guided-migration-workos';
import {
  legacyBrowserFactsSchema,
  pendingLegacyBrowserProof,
} from '@/lib/auth/legacy-browser-attempt';
import { findUserIdByAuthProvider } from '@/lib/user';

const unavailable = () => browserSessionResponse({ status: 503, json: { status: 'unavailable' } });
const refused = (location?: string) =>
  browserSessionResponse({
    status: 409,
    json: { status: 'refused', error: 'fresh_sign_in_required', location },
  });

export async function POST(request: NextRequest): Promise<Response> {
  const setup = guidedMigrationEnvironment() === null ? null : browserSessionSetup();
  if (!setup) return browserSessionResponse({ status: 404 });
  if (!isAppOriginSubmission(setup, request) || request.headers.has('authorization')) {
    return browserSessionResponse({ status: 403 });
  }
  const secure = setup.appOrigin.startsWith('https:');
  const cookieHeader = request.headers.get('cookie');
  try {
    const selected = await readBrowserAuthority(cookieHeader, secure);
    if (selected.kind === 'unavailable') return unavailable();
    if (selected.kind !== 'initial' && selected.kind !== 'current' && selected.kind !== 'ended') {
      return refused();
    }
    const { authority } = selected;
    const [attempt, duplicate] = request.nextUrl.searchParams.getAll('attempt');
    if (!attempt || duplicate !== undefined) return refused();
    const receipt = pendingLegacyBrowserProof(cookieHeader, secure, authority.generation, attempt);
    if (receipt === null) return refused();
    const proof = await readBrowserContinuation(receipt, 'legacy_sign_in');
    if (
      proof?.binding_hash !== authority.binding_hash ||
      proof.generation !== authority.generation
    ) {
      return refused();
    }
    const facts = legacyBrowserFactsSchema.safeParse(proof.facts).data;
    if (facts?.guidedProof !== true) return refused();
    const intent = guidedLegacyIntent(facts.returnPath);
    if (!intent) return refused();
    const { account } = facts;
    const provider = account.provider;
    if (provider === 'fake-login' || (await isEmailBlacklisted(account.google_user_email))) {
      return refused(guidedRefusalPath('another-method', intent.flow));
    }

    if (intent.kind === 'previous') {
      const location = guidedPagePath(MOVE_ACCOUNT_PATH, intent.flow ?? undefined);
      const existingId = await findUserIdByAuthProvider(provider, account.provider_account_id);
      const user =
        existingId && proof.user_id === existingId ? await findUserById(existingId) : null;
      if (
        !user ||
        isBlockedAccount(user) ||
        (authority.user_id !== null && authority.user_id !== user.id)
      ) {
        return refused(guidedRefusalPath('another-method', intent.flow));
      }
      const workos =
        provider === 'workos'
          ? await verifyGuidedWorkosAccount(user, facts.guidedWorkosProfile)
          : undefined;
      if (provider === 'workos' && !workos)
        return refused(guidedRefusalPath('company-help', intent.flow));
      if (!(await consumeBrowserContinuation(receipt, authority, 'legacy_sign_in', null)))
        return refused();
      const cookie = await guidedPreviousProofCookie(
        authority,
        user,
        { provider, subject: account.provider_account_id, workos },
        intent.flow,
        secure
      );
      return browserSessionResponse({
        status: 200,
        json: { outcome: 'guided_proof_verified', location },
        setCookies: [cookie],
      });
    }

    const moveAccount = guidedPagePath(MOVE_ACCOUNT_PATH, intent.flow ?? undefined);
    if (provider !== 'email' || !facts.verifiedEmail || selected.kind !== 'initial') {
      return refused(moveAccount);
    }
    const domain = getLowerDomainFromEmail(account.google_user_email);
    if (!domain || (await isBlockedTLD(account.google_user_email))) return refused(moveAccount);
    const sso = await resolveSsoAuthorityForDomain(domain);
    if (sso.status === 'misconfigured') return unavailable();
    if (sso.status === 'required') return refused(moveAccount);
    const result = await completeGuidedEnrollment({
      receipt,
      proof,
      facts,
      headers: request.headers,
      attempt,
      flow: intent.flow,
    });
    if (result === 'unavailable') return unavailable();
    if (result === 'refused') return refused(moveAccount);
    const location = intent.flow
      ? `${GUIDED_ENROLLMENT_RESUME_PATH}?${new URLSearchParams({ attempt, flow: intent.flow })}`
      : '/users/sign_in';
    return browserSessionResponse({
      status: 200,
      json: { outcome: 'guided_enrollment_completed', location },
    });
  } catch {
    return unavailable();
  }
}
