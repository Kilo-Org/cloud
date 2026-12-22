import 'server-only';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import {
  canCompleteClaudeBillingConnection,
  completeClaudeBillingConnection,
  type ClaudeBillingOwner,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { consumeClaudeBillingPending } from '@/lib/claude-billing/pending';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import {
  ClaudeBillingExchangeError,
  exchangeClaudeBillingCode,
} from '@/lib/claude-billing/protocol';
import {
  CLAUDE_BILLING_CALLBACK_PATH,
  claudeBillingOutcomeParam,
} from '@/lib/claude-billing/constants';
import { canManageClaudeBillingOrganization } from '@/lib/claude-billing/access';
import { claudeBillingSsoContext } from '@/lib/claude-billing/sso';

/**
 * Completes a Claude billing connection. The pending cookie must belong to the
 * signed-in person and the `state` must match, so a callback cannot be replayed
 * into another session.
 */

function outcomeRedirect(
  returnPath: string,
  owner: Pick<ClaudeBillingOwner, 'kind'>,
  outcome: string
): NextResponse {
  const url = new URL(returnPath, APP_URL);
  url.searchParams.set(claudeBillingOutcomeParam(owner), outcome);
  return NextResponse.redirect(url);
}

/** The URL `auth.claude.com` reported an error on, before any cookie is read. */
function errorOutcome(error: string): string {
  if (error === 'access_denied') return 'declined';
  if (error === 'user_profile_already_linked') return 'already_linked';
  return 'failed';
}

/** The person may still complete the connection they started. */
async function mayComplete(owner: ClaudeBillingOwner, userId: string): Promise<boolean> {
  return owner.kind === 'personal'
    ? owner.kiloUserId === userId
    : await canManageClaudeBillingOrganization(userId, owner.organizationId);
}

export async function GET(request: NextRequest) {
  if (request.headers.has('authorization')) {
    return NextResponse.json(
      { error: 'Authorization header is not allowed' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const params = request.nextUrl.searchParams;
  // The standard authorized session, so a blocked account or a revoked web
  // session cannot complete a link: the person is reported before the code is
  // exchanged and before the connection row, the grant, or the stored key change.
  const auth = await getUserFromSessionForCredentialIssuance({
    requestHeaders: request.headers,
  });
  // A session check that could not run keeps the pending cookie and changes
  // nothing, rather than treating the person as signed out.
  if (auth.sessionCheckUnavailable) return auth.authFailedResponse;
  const pending = await consumeClaudeBillingPending();
  if (auth.authorizationRefused) {
    return outcomeRedirect(
      validateReturnPath(pending?.returnPath ?? '/byok') ?? '/byok',
      pending?.owner ?? { kind: 'personal' },
      'forbidden'
    );
  }
  if (!pending || !auth.user || pending.kiloUserId !== auth.user.id) {
    return outcomeRedirect('/byok', { kind: 'personal' }, 'failed');
  }
  const { user } = auth;
  const owner: ClaudeBillingOwner =
    pending.owner.kind === 'organization'
      ? {
          kind: 'organization',
          organizationId: pending.owner.organizationId.toLowerCase(),
        }
      : pending.owner;
  const returnPath = validateReturnPath(pending.returnPath) ?? '/byok';

  // auth.claude.com returns the state with every outcome, including a refusal.
  if (params.get('state') !== pending.state) {
    return outcomeRedirect(returnPath, owner, 'failed');
  }
  try {
    assertSignedOrganizationScope(
      auth,
      owner.kind === 'organization' ? owner.organizationId : undefined
    );
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return outcomeRedirect(returnPath, owner, 'forbidden');
  }
  // Role can change while the person is on Claude's approval page.
  if (!(await mayComplete(owner, user.id))) {
    return outcomeRedirect(returnPath, owner, 'forbidden');
  }
  if (owner.kind === 'organization') {
    try {
      await assertOrganizationSso(claudeBillingSsoContext(auth), owner.organizationId);
    } catch (error) {
      if (!(error instanceof TRPCError)) throw error;
      return outcomeRedirect(
        returnPath,
        owner,
        error.code === 'SERVICE_UNAVAILABLE' ? 'failed' : 'forbidden'
      );
    }
  }
  const error = params.get('error');
  if (error) return outcomeRedirect(returnPath, owner, errorOutcome(error));

  const code = params.get('code');
  if (!code) return outcomeRedirect(returnPath, owner, 'failed');
  try {
    if (
      !(await canCompleteClaudeBillingConnection(
        owner,
        pending.userProfileId,
        pending.connectionVersion
      ))
    ) {
      return outcomeRedirect(returnPath, owner, 'failed');
    }
  } catch {
    // A failed preflight read must not redeem the code or surface a server error
    // after the single-use pending cookie has already been consumed.
    return outcomeRedirect(returnPath, owner, 'failed');
  }

  let connectionId: string;
  try {
    connectionId = await exchangeClaudeBillingCode({
      code,
      codeVerifier: pending.codeVerifier,
      redirectUri: `${APP_URL}${CLAUDE_BILLING_CALLBACK_PATH}`,
    });
  } catch (exchangeError) {
    const oauthError =
      exchangeError instanceof ClaudeBillingExchangeError ? exchangeError.oauthError : null;
    return outcomeRedirect(returnPath, owner, oauthError ? errorOutcome(oauthError) : 'failed');
  }

  try {
    await completeClaudeBillingConnection({
      owner,
      userProfileId: pending.userProfileId,
      connectionVersion: pending.connectionVersion,
      connectionId,
      createdBy: user.id,
    });
  } catch {
    return outcomeRedirect(returnPath, owner, 'failed');
  }

  return outcomeRedirect(returnPath, owner, 'connected');
}
