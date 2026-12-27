import 'server-only';

import { and, eq, isNull, lt, lte, notExists, sql } from 'drizzle-orm';
import {
  user_github_app_tokens as authorizations,
  user_github_forge_grants as grants,
} from '@kilocode/db/schema';
import {
  GITHUB_USER_TOKEN_SCOPE,
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { createGitForgeGrant, gitForgeUtsConnection } from '../git-forge-grants';

type Consent = { grantId: string; environment: UtsEnvironment };
export type GitHubForgeGrantConsent = () => Promise<Consent | null>;

export function githubForgeGrantConsent(
  headers: Headers | undefined,
  userId: string
): GitHubForgeGrantConsent {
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
    throw new Error('GitHub forge consent unavailable');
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
    next_retire_attempt_at: sql`'infinity'::timestamptz`,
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

/**
 * The partial retirement index only contains queued rows (`< 'infinity'`); the explicit upper
 * bound alongside the due check lets PostgreSQL prove the partial index predicate.
 */
export const githubForgeGrantRetirementDue = () =>
  and(
    lt(grants.next_retire_attempt_at, sql`'infinity'::timestamptz`),
    lte(grants.next_retire_attempt_at, sql`now()`)
  );

export type GitHubForgeGrantResolution =
  | { kind: 'bound'; grantId: string }
  | { kind: 'unenrolled'; authorizationId: string }
  | { kind: 'refused' }
  | { kind: 'not_connected' };

/**
 * The grant state of the caller's live `standard` GitHub user authorization. A grant row for the
 * connection generation is the binding, whatever its environment: one minted in the other
 * environment is a refusal, never an unenrolled connection, because the binding exists. Only a
 * generation with no grant row at all never enrolled. Rows for retired generations are ignored,
 * so a finished retirement never turns a bound connection into an unenrolled one.
 */
export async function resolveGitHubForgeGrant(
  kiloUserId: string
): Promise<GitHubForgeGrantResolution> {
  const environment = utsBrowserSessionServingEnvironment();
  if (environment === null) throw new Error('GitHub forge issuer is not configured');
  const [row] = await db
    .select({
      authorizationId: authorizations.id,
      grantId: grants.grant_id,
      grantEnvironment: grants.environment,
    })
    .from(authorizations)
    .leftJoin(
      grants,
      and(
        eq(grants.authorization_id, authorizations.id),
        eq(grants.connection_generation, authorizations.connection_generation)
      )
    )
    .where(
      and(
        eq(authorizations.kilo_user_id, kiloUserId),
        eq(authorizations.github_app_type, 'standard'),
        isNull(authorizations.revoked_at)
      )
    )
    .limit(1);
  if (!row) return { kind: 'not_connected' };
  if (row.grantId === null) return { kind: 'unenrolled', authorizationId: row.authorizationId };
  return row.grantEnvironment === environment
    ? { kind: 'bound', grantId: row.grantId }
    : { kind: 'refused' };
}

export async function githubForgeGrantRetirementPending(input: {
  grantId: string;
  generation: string;
  environment: UtsEnvironment;
}): Promise<boolean> {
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

/**
 * Queue a minted grant whose identity commit did not bind it. The random authorization and
 * generation never match a live connection, so retirement treats the row as retired. The grant
 * primary key conflict is ignored so a lost commit acknowledgement cannot retire a live binding.
 */
export async function retireAbandonedGitHubForgeGrant(consent: Consent): Promise<void> {
  const abandonedAuthorizationId = crypto.randomUUID();
  try {
    await db
      .insert(grants)
      .values({
        grant_id: consent.grantId,
        authorization_id: abandonedAuthorizationId,
        connection_generation: crypto.randomUUID(),
        environment: consent.environment,
      })
      .onConflictDoNothing({ target: grants.grant_id });
  } catch {
    console.warn('github_forge_grant.abandoned_queue_unavailable');
    return;
  }
  await retireGitHubForgeGrants(abandonedAuthorizationId);
}

/** Retire exact grants after a connection changes; the cron retries rows left by outages. */
export async function retireGitHubForgeGrants(authorizationId?: string): Promise<void> {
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
          githubForgeGrantRetirementDue(),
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
