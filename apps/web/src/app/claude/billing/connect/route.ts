import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  getUserFromSessionForCredentialIssuance,
  type GetAuthResponse,
} from '@kilocode/web-shared/lib/user/server';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import type { ClaudeBillingOwner } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { ensureClaudeBillingProfile } from '@/lib/claude-billing/profile';
import { saveClaudeBillingPending } from '@/lib/claude-billing/pending';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import { pushClaudeAuthorizationRequest } from '@/lib/claude-billing/protocol';
import {
  CLAUDE_BILLING_CALLBACK_PATH,
  claudeBillingOutcomeParam,
} from '@/lib/claude-billing/constants';
import { canManageClaudeBillingOrganization } from '@/lib/claude-billing/access';
import { claudeBillingSsoContext } from '@/lib/claude-billing/sso';
import { cleanupRemovedClaudeProfilesForUser } from '@/lib/claude-billing/delete';
import { runAfterResponse } from '@/lib/after-response';

function outcomeRedirect(
  returnPath: string,
  owner: Pick<ClaudeBillingOwner, 'kind'>,
  outcome: string
) {
  const url = new URL(returnPath, APP_URL);
  url.searchParams.set(claudeBillingOutcomeParam(owner), outcome);
  return NextResponse.redirect(url);
}

/**
 * The scope the person asked for, used only to report a refusal: any `owner`
 * besides `personal` names an organization, whether or not the person may link
 * it.
 */
function requestedOwner(request: NextRequest): Pick<ClaudeBillingOwner, 'kind'> {
  const ownerParam = request.nextUrl.searchParams.get('owner');
  return ownerParam === null || ownerParam === 'personal'
    ? { kind: 'personal' }
    : { kind: 'organization' };
}

/**
 * Resolves the connection the link will serve: `owner=personal` for the
 * person's account, and `owner=<organizationId>` for the organization, which
 * only an organization owner or admin may link.
 */
async function resolveOwner(
  request: NextRequest,
  userId: string,
  auth: Extract<GetAuthResponse, { authFailedResponse: null }>
): Promise<ClaudeBillingOwner | null> {
  const ownerParam = request.nextUrl.searchParams.get('owner') ?? 'personal';
  if (ownerParam === 'personal') {
    try {
      assertSignedOrganizationScope(auth, undefined);
    } catch (error) {
      if (error instanceof TRPCError && error.code === 'FORBIDDEN') return null;
      throw error;
    }
    return { kind: 'personal', kiloUserId: userId };
  }
  const organizationId = z.uuid().safeParse(ownerParam);
  if (!organizationId.success) return null;
  const canonicalOrganizationId = organizationId.data.toLowerCase();
  try {
    assertSignedOrganizationScope(auth, canonicalOrganizationId);
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') return null;
    throw error;
  }
  if (!(await canManageClaudeBillingOrganization(userId, canonicalOrganizationId))) return null;
  return { kind: 'organization', organizationId: canonicalOrganizationId };
}

export async function GET(request: NextRequest) {
  if (request.headers.has('authorization')) {
    return NextResponse.json(
      { error: 'Authorization header is not allowed' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const returnPath =
    validateReturnPath(request.nextUrl.searchParams.get('return') ?? '/byok') ?? '/byok';
  // The standard authorized session: an existing account whose recorded session
  // pepper still matches, that a block and the domain blacklist admit. A refused
  // person is reported before any billing write or upstream authorization push.
  const auth = await getUserFromSessionForCredentialIssuance({
    requestHeaders: request.headers,
  });
  if (auth.sessionCheckUnavailable) return auth.authFailedResponse;
  if (auth.authFailedResponse || !auth.user) {
    if (auth.authorizationRefused) {
      return outcomeRedirect(returnPath, requestedOwner(request), 'forbidden');
    }
    return NextResponse.redirect(
      new URL(`/users/sign_in?callbackPath=${encodeURIComponent(returnPath)}`, APP_URL)
    );
  }
  const { user } = auth;
  const owner = await resolveOwner(request, user.id, auth);
  if (!owner) {
    return outcomeRedirect(returnPath, requestedOwner(request), 'forbidden');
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

  try {
    const { userProfileId, connectionVersion } = await ensureClaudeBillingProfile(owner, user.id);
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(64).toString('base64url');
    const authorizeUrl = await pushClaudeAuthorizationRequest({
      userProfileId,
      redirectUri: `${APP_URL}${CLAUDE_BILLING_CALLBACK_PATH}`,
      state,
      codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    });
    await saveClaudeBillingPending({
      kiloUserId: user.id,
      owner,
      returnPath,
      state,
      codeVerifier,
      userProfileId,
      connectionVersion,
    });
    await runAfterResponse(async () => {
      await cleanupRemovedClaudeProfilesForUser(user.id, { limit: 3, timeoutMs: 3_000 }).catch(
        () => undefined
      );
    });
    return NextResponse.redirect(authorizeUrl);
  } catch (error) {
    // Only the name and HTTP status: provider errors can carry request metadata.
    console.error('[claude-billing] connect failed', {
      error: error instanceof Error ? error.name : 'unknown',
      status:
        typeof error === 'object' && error !== null && 'status' in error
          ? String(error.status)
          : 'none',
    });
    return outcomeRedirect(returnPath, owner, 'failed');
  }
}
