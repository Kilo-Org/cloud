import 'server-only';

import { and, eq, isNull, lte, notExists, sql } from 'drizzle-orm';
import {
  user_github_app_tokens as authorizations,
  user_github_forge_grants as grants,
} from '@kilocode/db/schema';
import {
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  createGitForgeGrant,
  gitForgeIssuer,
  gitForgeUtsConnection,
  type GitForgeIssuer,
} from '../git-forge-grants';

export const GITHUB_USER_TOKEN_SCOPE = 'git-token-service:github-user-authorizations.read';

export function githubUserTokenIssuer(): GitForgeIssuer {
  return gitForgeIssuer('GITHUB_USER_TOKEN_ISSUER');
}

type Consent = { grantId: string; environment: UtsEnvironment };
export type GitHubForgeGrantConsent = () => Promise<Consent | null>;

export function githubForgeGrantConsent(
  headers: Headers | undefined,
  userId: string
): GitHubForgeGrantConsent | undefined {
  const issuer = githubUserTokenIssuer();
  if (issuer === 'legacy') return undefined;
  return async () => {
    const environment = utsBrowserSessionServingEnvironment();
    if (headers !== undefined && environment !== null) {
      const created = await createGitForgeGrant(headers, userId, {
        scopes: [GITHUB_USER_TOKEN_SCOPE],
      });
      if (created.kind === 'created') return { grantId: created.grantId, environment };
      console.warn(
        JSON.stringify({ event: 'github_forge_grant.not_created', reason: created.kind })
      );
    }
    if (issuer === 'uts') throw new Error('GitHub forge consent unavailable');
    return null;
  };
}

export async function bindGitHubForgeGrant(
  tx: DrizzleTransaction,
  authorizationId: string,
  generation: string,
  consent: Consent
): Promise<void> {
  await tx.insert(grants).values({
    authorization_id: authorizationId,
    connection_generation: generation,
    grant_id: consent.grantId,
    environment: consent.environment,
  });
}

const currentConnection = and(
  eq(authorizations.id, grants.authorization_id),
  eq(authorizations.connection_generation, grants.connection_generation),
  eq(authorizations.github_app_type, 'standard'),
  isNull(authorizations.revoked_at)
);

const retired = () =>
  notExists(db.select({ id: authorizations.id }).from(authorizations).where(currentConnection));

export async function boundGitHubForgeGrant(kiloUserId: string): Promise<string | null> {
  const environment = utsBrowserSessionServingEnvironment();
  if (environment === null) throw new Error('GitHub forge issuer is not configured');
  const [row] = await db
    .select({ grantId: grants.grant_id })
    .from(grants)
    .innerJoin(authorizations, currentConnection)
    .where(and(eq(authorizations.kilo_user_id, kiloUserId), eq(grants.environment, environment)))
    .limit(1);
  return row?.grantId ?? null;
}

export async function githubForgeGrantRetirementPending(input: {
  grantId: string;
  generation: string;
  environment: UtsEnvironment;
}): Promise<boolean> {
  if (process.env.GITHUB_USER_FORGE_RETIREMENTS !== 'on') return false;
  const [row] = await db
    .select({ id: grants.grant_id })
    .from(grants)
    .where(
      and(
        eq(grants.grant_id, input.grantId),
        eq(grants.connection_generation, input.generation),
        eq(grants.environment, input.environment),
        retired()
      )
    )
    .limit(1);
  return row !== undefined;
}

/** Retire exact grants after a connection changes; the cron retries rows left by outages. */
export async function retireGitHubForgeGrants(authorizationId?: string): Promise<void> {
  if (process.env.GITHUB_USER_FORGE_RETIREMENTS !== 'on') return;
  try {
    const connection = await gitForgeUtsConnection();
    if (!connection) throw new Error('GitHub forge issuer is not configured');
    const rows = await db
      .select({ grantId: grants.grant_id, generation: grants.connection_generation })
      .from(grants)
      .where(
        and(
          eq(grants.environment, connection.environment),
          authorizationId === undefined ? undefined : eq(grants.authorization_id, authorizationId),
          lte(grants.next_retire_attempt_at, sql`now()`),
          retired()
        )
      )
      .orderBy(grants.next_retire_attempt_at, grants.grant_id)
      .limit(12);
    if (rows.length === 0) return;
    const credential = await stsServiceTokenFrom(connection.sts, {
      audience: 'uts',
      scope: UTS_WORK_GRANT_REVOKE_SCOPE,
    });
    const url = new URL(UTS_WORK_GRANT_REVOKE_PATH, connection.issuer);
    const outcomes = await Promise.allSettled(
      rows.map(async ({ grantId, generation }) => {
        const response = await fetch(url, {
          method: 'POST',
          cache: 'no-store',
          redirect: 'error',
          headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_id: grantId,
            target: `github-user-authorization:${generation}`,
          }),
          signal: AbortSignal.timeout(3_000),
        }).catch(() => null);
        if (response?.status === 204) {
          await db.delete(grants).where(eq(grants.grant_id, grantId));
          return;
        }
        await response?.body?.cancel().catch(() => undefined);
        await db
          .update(grants)
          .set({ next_retire_attempt_at: sql`now() + interval '1 minute'` })
          .where(eq(grants.grant_id, grantId));
        throw new Error('GitHub forge grant retirement not acknowledged');
      })
    );
    if (outcomes.some(outcome => outcome.status === 'rejected')) {
      console.warn('github_forge_grant.retirement_unavailable');
    }
  } catch {
    console.warn('github_forge_grant.retirement_unavailable');
  }
}
