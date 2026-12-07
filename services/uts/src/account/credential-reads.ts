import { and, eq, gt, inArray, isNotNull, notExists, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { AUTH_METHODS } from '../db/enums';
import {
  accounts,
  browserSessions,
  deviceSessions,
  orgBotKeys,
  orgMemberships,
  personalAccessTokens,
  refreshGrants,
  revocations,
} from '../db/schema';
import {
  browserSessionSatisfiesOrgSso,
  selectedOrgAuthorityIsCurrent,
} from '../subjects/selected-sso';
import type { AccountSession } from './store';

const AuthMethods = z.array(z.enum(AUTH_METHODS)).nullable();
const now = sql`now()`;
type AuthMethod = (typeof deviceSessions.$inferSelect)['amr'][number];
export type CredentialHolder = {
  amr: AuthMethod[] | null;
  clientId: string;
  deviceSessionId: string | null;
  browserSessionId: string | null;
  selectedSsoConnection: string | null;
  selectedSsoOrganization: string | null;
  selectedSsoActivation: string | null;
};

/**
 * Locks the row the caller's session names, so a concurrent revocation either commits before the
 * lock or waits for the statement that holds it. A keep that waits on a bot key then re-reads the
 * session through `accountSession` and refuses when the revocation got there first.
 */
export async function lockAccountSession(db: UtsDb, { accountId, grantId }: AccountSession) {
  await db
    .select({ id: refreshGrants.id })
    .from(refreshGrants)
    .where(and(eq(refreshGrants.id, grantId), eq(refreshGrants.accountId, accountId)))
    .for('share');
  await db
    .select({ id: browserSessions.id })
    .from(browserSessions)
    .where(and(eq(browserSessions.id, grantId), eq(browserSessions.accountId, accountId)))
    .for('share');
}

export function accountSession(db: UtsDb, { accountId, grantId }: AccountSession) {
  return db
    .select({
      amr: sql`${deviceSessions.amr}`
        .mapWith(value => AuthMethods.parse(deviceSessions.amr.mapFromDriverValue(value)))
        .as('amr'),
      clientId: refreshGrants.clientId,
      deviceSessionId: sql<string | null>`${deviceSessions.id}`.as('device_session_id'),
      browserSessionId: sql<string | null>`NULL::uuid`.as('browser_session_id'),
      selectedSsoConnection: refreshGrants.selectedSsoConnection,
      selectedSsoOrganization: refreshGrants.selectedSsoOrganization,
      selectedSsoActivation: refreshGrants.selectedSsoActivation,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .where(
      and(
        eq(refreshGrants.id, grantId),
        eq(refreshGrants.accountId, accountId),
        eq(refreshGrants.status, 'active'),
        gt(refreshGrants.expiresAt, now),
        gt(refreshGrants.idleExpiresAt, now),
        eq(deviceSessions.status, 'active'),
        eq(accounts.status, 'active')
      )
    )
    .unionAll(
      db
        .select({
          amr: browserSessions.handleAmr,
          clientId: sql<string>`'kilo-web'`.as('client_id'),
          deviceSessionId: sql<string | null>`NULL::uuid`.as('device_session_id'),
          browserSessionId: sql<string | null>`${browserSessions.id}`.as('browser_session_id'),
          selectedSsoConnection: sql<string | null>`NULL`.as('selected_sso_connection'),
          selectedSsoOrganization: sql<string | null>`NULL`.as('selected_sso_organization'),
          selectedSsoActivation: sql<string | null>`NULL`.as('selected_sso_activation'),
        })
        .from(browserSessions)
        .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
        .where(
          and(
            eq(browserSessions.id, grantId),
            eq(browserSessions.accountId, accountId),
            isNotNull(browserSessions.handleHash),
            eq(browserSessions.status, 'active'),
            gt(browserSessions.idleExpiresAt, now),
            gt(browserSessions.expiresAt, now),
            eq(accounts.status, 'active'),
            sql`(${accounts.revokedBefore} >= ${browserSessions.handleIssuedAt}) IS NOT TRUE`,
            notExists(
              db
                .select({ one: sql`1` })
                .from(revocations)
                .where(
                  and(
                    eq(revocations.kind, 'subject'),
                    eq(revocations.subjectId, accountId),
                    sql`${revocations.revokedBefore} >= ${browserSessions.handleIssuedAt}`
                  )
                )
            )
          )
        )
    );
}

export async function readPats(db: UtsDb, input: AccountSession & { orgId: string | null }) {
  const session = db.$with('holder').as(accountSession(db, input));
  const pats = personalAccessTokens;
  const scope = input.orgId === null ? sql`` : sql`and ${pats.orgId} = ${input.orgId}::uuid`;
  const [row] = await db
    .with(session)
    .select({
      pats: sql<unknown>`coalesce((select jsonb_agg(jsonb_build_object(
      'id', ${pats.id}, 'name', ${pats.name}, 'audience', ${pats.audience},
      'scope', ${pats.scope}, 'org', ${pats.orgId}, 'last_four', ${pats.lastFour},
      'created_at', ${pats.createdAt}, 'expires_at', ${pats.expiresAt}, 'last_used_at', ${pats.lastUsedAt}
    ) order by ${pats.createdAt} desc) from ${pats}
    where ${pats.accountId} = ${input.accountId} and ${pats.status} = 'active'
      and ${pats.expiresAt} > now() ${scope}), '[]'::jsonb)`,
    })
    .from(session)
    .limit(1);
  return row;
}

export async function readBotKeys(db: UtsDb, input: AccountSession & { orgId: string }) {
  const [holder] = await accountSession(db, input).limit(1);
  if (holder === undefined) return undefined;
  const member = orgMemberships;
  const keys = orgBotKeys;
  let admitted: boolean;
  if (holder.browserSessionId !== null) {
    admitted = await browserSessionSatisfiesOrgSso(
      db,
      holder.browserSessionId,
      input.accountId,
      input.orgId
    );
  } else {
    admitted = await selectedOrgAuthorityIsCurrent(db, input.accountId, input.orgId, {
      connection: holder.selectedSsoConnection,
      organization: holder.selectedSsoOrganization,
      activation: holder.selectedSsoActivation,
    });
  }
  const admin = db
    .select({ one: sql`1` })
    .from(member)
    .where(
      and(
        eq(member.orgId, input.orgId),
        eq(member.accountId, input.accountId),
        eq(member.status, 'active'),
        inArray(member.role, ['owner', 'admin'])
      )
    );
  const live = and(
    eq(keys.orgId, input.orgId),
    gt(keys.expiresAt, now),
    or(
      inArray(keys.status, ['active', 'kept']),
      and(eq(keys.status, 'flagged'), gt(keys.flaggedAt, sql`now() - interval '168 hours'`))
    )
  );
  const { rows } = await db.execute<{
    keys: unknown;
  }>(sql`select case when ${admitted} and exists (${admin}) then coalesce((select jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id', ${keys.id}, 'org', ${keys.orgId}, 'name', ${keys.name}, 'audience', ${keys.audience},
        'scope', ${keys.scope}, 'last_four', ${keys.lastFour}, 'created_by', ${keys.createdBy},
        'created_at', ${keys.createdAt}, 'expires_at', ${keys.expiresAt}, 'status', ${keys.status},
        'flagged_at', ${keys.flaggedAt}, 'stops_at', case when ${keys.status} = 'flagged'
          then ${keys.flaggedAt} + interval '168 hours' end, 'kept_by', ${keys.keptBy}, 'kept_at', ${keys.keptAt}
      )) || jsonb_build_object('last_used_at', ${keys.lastUsedAt}) order by ${keys.createdAt} desc)
      from ${keys} where ${live}), '[]'::jsonb) end as keys`);
  return rows[0];
}
