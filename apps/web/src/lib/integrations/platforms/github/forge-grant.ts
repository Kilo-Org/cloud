import 'server-only';

import { and, eq } from 'drizzle-orm';
import { user_github_app_tokens, user_github_forge_grants } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { createGitForgeGrant, gitForgeIssuer, type GitForgeIssuer } from '../git-forge-grants';

/** The one scope a GitHub user credential release token carries (fetch, rotate, rejected). */
export const GITHUB_USER_TOKEN_SCOPE = 'git-token-service:github-user-authorizations.read';

/** This row's own issuer selector (`git-forge-grants.ts`). */
export function githubUserTokenIssuer(): GitForgeIssuer {
  return gitForgeIssuer('GITHUB_USER_TOKEN_ISSUER');
}

/**
 * The consent step of a GitHub connect while the selector enrols grants: undefined while it does
 * not, so the connect runs no grant call and no binding SQL. The step answers the new grant id, or
 * null when the request has no live UTS browser session of the user or UTS did not answer; the
 * connection is then stored without a binding and a UTS release refuses it until the user
 * reconnects.
 */
export function githubForgeGrantConsent(
  headers: Headers | undefined,
  userId: string
): (() => Promise<string | null>) | undefined {
  if (githubUserTokenIssuer() === 'legacy') return undefined;
  return async () => {
    const created =
      headers === undefined
        ? ({ kind: 'denied' } as const)
        : await createGitForgeGrant(headers, userId, { scopes: [GITHUB_USER_TOKEN_SCOPE] });
    if (created.kind === 'created') return created.grantId;
    console.warn(JSON.stringify({ event: 'github_forge_grant.not_created', reason: created.kind }));
    return null;
  };
}

/** Replaces the authorization's binding with `grantId`, or removes it when null. */
export async function replaceGitHubForgeGrant(
  tx: DrizzleTransaction,
  authorizationId: string,
  grantId: string | null
): Promise<void> {
  await tx
    .delete(user_github_forge_grants)
    .where(eq(user_github_forge_grants.authorization_id, authorizationId));
  if (grantId !== null) {
    await tx
      .insert(user_github_forge_grants)
      .values({ authorization_id: authorizationId, grant_id: grantId });
  }
}

/** The grant bound to the user's standard GitHub authorization, or null when none is bound. */
export async function boundGitHubForgeGrant(kiloUserId: string): Promise<string | null> {
  const [row] = await db
    .select({ grantId: user_github_forge_grants.grant_id })
    .from(user_github_forge_grants)
    .innerJoin(
      user_github_app_tokens,
      eq(user_github_app_tokens.id, user_github_forge_grants.authorization_id)
    )
    .where(
      and(
        eq(user_github_app_tokens.kilo_user_id, kiloUserId),
        eq(user_github_app_tokens.github_app_type, 'standard')
      )
    )
    .limit(1);
  return row?.grantId ?? null;
}
