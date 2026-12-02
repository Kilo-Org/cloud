import type { NextRequest } from 'next/server';
import { createUtsAccountOperator, UTS_EXACT_MAILBOX_REPLAY } from '@kilocode/uts-contracts';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { loadGuidedUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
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
  guidedLegacyIntent,
  guidedMigrationEnvironment,
  guidedPagePath,
  MOVE_ACCOUNT_PATH,
} from '@/lib/auth/guided-migration-config';
import { guidedUtsConnection } from '@/lib/auth/guided-migration-client';
import { guidedPreviousProofCookie } from '@/lib/auth/guided-previous-proof';
import { verifyGuidedWorkosAccount } from '@/lib/auth/guided-migration-workos';
import {
  legacyBrowserFactsSchema,
  pendingLegacyBrowserProof,
} from '@/lib/auth/legacy-browser-attempt';
import { createOrUpdateUser, findUserIdByAuthProvider } from '@/lib/user';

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
    const receipt = pendingLegacyBrowserProof(
      cookieHeader,
      secure,
      authority.generation,
      duplicate === undefined ? (attempt ?? null) : null
    );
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
      return refused();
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
        return refused(`${MOVE_ACCOUNT_PATH}?result=another-method`);
      }
      const workos =
        provider === 'workos'
          ? await verifyGuidedWorkosAccount(user, facts.guidedWorkosProfile)
          : undefined;
      if (provider === 'workos' && !workos)
        return refused(`${MOVE_ACCOUNT_PATH}?result=company-help`);
      if (!(await consumeBrowserContinuation(receipt, authority, 'legacy_sign_in', null)))
        return refused();
      const cookie = await guidedPreviousProofCookie(
        authority,
        user,
        { provider, subject: account.provider_account_id, workos },
        intent.flow,
        secure
      );
      return browserSessionResponse({ status: 200, json: { location }, setCookies: [cookie] });
    }

    if (
      provider !== 'email' ||
      !facts.verifiedEmail ||
      proof.user_id !== null ||
      selected.kind !== 'initial'
    ) {
      return refused(MOVE_ACCOUNT_PATH);
    }
    const domain = getLowerDomainFromEmail(account.google_user_email);
    if (!domain || (await isBlockedTLD(account.google_user_email)))
      return refused(MOVE_ACCOUNT_PATH);
    const sso = await resolveSsoAuthorityForDomain(domain);
    if (sso.status === 'misconfigured') return unavailable();
    if (sso.status === 'required') return refused(MOVE_ACCOUNT_PATH);
    const connection = guidedUtsConnection();
    if (!connection) return unavailable();
    if (!(await consumeBrowserContinuation(receipt, authority, 'legacy_sign_in', null)))
      return refused();
    const result = await createOrUpdateUser(
      account,
      undefined,
      false,
      request.headers,
      undefined,
      undefined,
      true,
      undefined,
      { rejectExisting: true }
    );
    if (!result.success || !result.isNew) return refused(MOVE_ACCOUNT_PATH);
    const snapshot = await loadGuidedUtsAccountSnapshot(result.user.id, {
      replacements: [],
      confirmedPrimaryEmail: getDeliveredEmailAddress(account.google_user_email),
    });
    if (snapshot.outcome !== 'snapshot') return refused(MOVE_ACCOUNT_PATH);
    const imported = await createUtsAccountOperator(connection).importAccount(snapshot.snapshot, {
      exactReplay: UTS_EXACT_MAILBOX_REPLAY,
    });
    if (
      (imported.outcome !== 'imported' && imported.outcome !== 'already_imported') ||
      imported.replay_attestation !== UTS_EXACT_MAILBOX_REPLAY
    ) {
      return refused(MOVE_ACCOUNT_PATH);
    }
    return browserSessionResponse({ status: 200, json: { location: '/users/sign_in' } });
  } catch {
    return unavailable();
  }
}
