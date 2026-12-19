import {
  RuntimeHandleBindingSchema,
  RuntimeHandleClaimsSchema,
  UTS_RUNTIME_HANDLE_AUDIENCE,
  type RuntimeHandleBinding,
} from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { writeSessionAudit } from '../bff/session-audit';
import type { UtsDb } from '../db/client';
import {
  accounts,
  revocations,
  runtimeHandles,
  sandboxGrants,
  subjectOperations,
} from '../db/schema';
import {
  resolveOrgAuthorityOrNull,
  type AuthorityPorts,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import {
  assertAuthorityFence,
  authorityForBoundRow,
  orgAuthorityIsMember,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';

/** The account and its revocation cut-off still admit the handle's grant. */
function liveSubject() {
  return and(
    eq(accounts.status, 'active'),
    or(isNull(accounts.revokedBefore), lt(accounts.revokedBefore, sandboxGrants.createdAt)),
    sql`NOT EXISTS (
      SELECT 1 FROM ${revocations}
      WHERE ${revocations.kind} = 'subject'
        AND ${revocations.subjectId} = ${accounts.id}
        AND ${revocations.revokedBefore} >= ${sandboxGrants.createdAt}
    )`
  );
}

function claims(binding: unknown, accountId: string, orgId: string | null) {
  return RuntimeHandleClaimsSchema.parse({
    ...RuntimeHandleBindingSchema.parse(binding),
    aud: UTS_RUNTIME_HANDLE_AUDIENCE,
    userId: accountId,
    ...(orgId === null ? {} : { orgId }),
  });
}

export async function issueRuntimeHandle(
  tx: UtsDb,
  environment: string,
  hash: Buffer,
  previousHash: Buffer | null,
  binding: RuntimeHandleBinding,
  authority: OrgAuthorityAnswer | null
) {
  if (
    !binding.sandboxSessionKey ||
    binding.sandboxSessionKey.replace(/:(0|[1-9][0-9]*)$/, '') !== binding.sessionId
  )
    return null;

  const deadline = sql`least(to_timestamp(${binding.exp}::double precision), date_trunc('second', ${sandboxGrants.expiresAt}), to_timestamp(${binding.iat}::double precision) + interval '24 hours')`;
  const [grant] = await tx
    .select({
      id: sandboxGrants.id,
      accountId: sandboxGrants.accountId,
      orgId: sandboxGrants.orgId,
      status: sandboxGrants.status,
      requestTime: sql<string>`statement_timestamp()::text`,
      expiry: sql<string>`${deadline}::text`,
      expiryEpoch: sql<number>`extract(epoch FROM ${deadline})::bigint::double precision`,
      validTime: sql<boolean>`(${sandboxGrants.expiresAt} > statement_timestamp() AND ${deadline} > greatest(statement_timestamp(), to_timestamp(${binding.iat}::double precision)) AND to_timestamp(${binding.iat}::double precision) <= statement_timestamp() + interval '1 minute')`,
    })
    .from(sandboxGrants)
    .where(
      and(
        eq(sandboxGrants.sandboxSessionId, binding.sandboxSessionKey),
        eq(sandboxGrants.authorizationId, binding.authorizationId),
        eq(sandboxGrants.allocationId, binding.allocationId)
      )
    )
    .for('update');
  if (!grant || grant.status !== 'active' || !grant.validTime) return null;

  const [live] = await tx
    .select({ id: accounts.id })
    .from(sandboxGrants)
    .innerJoin(accounts, eq(accounts.id, sandboxGrants.accountId))
    .where(and(eq(sandboxGrants.id, grant.id), liveSubject()));
  if (!live) return null;
  authorityForBoundRow(grant.orgId, authority);
  if (grant.orgId !== null) await assertAuthorityFence(tx, grant.accountId, authority);
  if (!orgAuthorityIsMember(authority)) return null;
  if (selectedOrgSsoRequirement(authority) === 'required') return null;

  const json = sql`${JSON.stringify(binding)}::jsonb`;
  const newExpiry = sql`least(${runtimeHandles.expiresAt}, ${grant.expiry}::timestamptz)`;
  const [held] = await tx
    .select({
      deadline: sql<string>`${newExpiry}::text`,
      expiry: sql<number>`extract(epoch FROM ${newExpiry})::bigint::double precision`,
      acceptable: sql<boolean>`(${runtimeHandles.expiresAt} > ${grant.requestTime}::timestamptz
      AND (${runtimeHandles.binding} - 'exp') #- '{fence,connectionId}' #- '{fence,connectionOrdinal}'
        = (${json} - 'exp') #- '{fence,connectionId}' #- '{fence,connectionOrdinal}'
      AND ((${runtimeHandles.binding} -> 'fence') IS NOT DISTINCT FROM (${json} -> 'fence') OR (
        (${runtimeHandles.binding} #>> '{fence,connectionId}' = ${json} #>> '{fence,connectionId}') IS NOT TRUE
        AND coalesce((${json} #>> '{fence,connectionOrdinal}')::bigint, -1) >
            coalesce((${runtimeHandles.binding} #>> '{fence,connectionOrdinal}')::bigint, -1)
      )))`,
      reused: sql<boolean>`coalesce(${runtimeHandles.credentialHash} = ${previousHash} AND ${runtimeHandles.binding} = jsonb_set(${json}, '{exp}', to_jsonb(extract(epoch FROM ${newExpiry})::bigint)), false)`,
    })
    .from(runtimeHandles)
    .where(eq(runtimeHandles.sandboxGrantId, grant.id));
  if (held && !held.acceptable) return null;
  const checked = { ...binding, exp: held?.expiry ?? grant.expiryEpoch };
  if (!held?.reused) {
    const values = {
      credentialHash: hash,
      binding: checked,
      expiresAt: held?.deadline ?? grant.expiry,
    };
    await tx
      .insert(runtimeHandles)
      .values({ sandboxGrantId: grant.id, ...values })
      .onConflictDoUpdate({ target: runtimeHandles.sandboxGrantId, set: values });
  }
  await writeSessionAudit(tx, {
    environment,
    type: 'ai.kilo.uts.runtime_handle.issued',
    activity: held ? 2 : 1,
    accountId: grant.accountId,
    system: true,
    attributes: {
      grantId: grant.id,
      runtimeGrantId: checked.grantId,
      workload: 'cloud-agent-next',
      org: grant.orgId,
    },
  });
  return {
    claims: claims(checked, grant.accountId, grant.orgId),
    reused: held?.reused ?? false,
  };
}

export async function verifyRuntimeHandle(
  db: UtsDb,
  ports: AuthorityPorts,
  hash: Buffer,
  expiryOnly: boolean
) {
  // The handle names its organization; that is all the pre-read may depend on, so the authority
  // is resolved before the liveness recheck. A personal handle needs no Web answer, so its
  // liveness predicates ride the pre-read and it returns directly. An organization handle
  // rechecks liveness after the Web answer, so a handle, grant or account revoked while the
  // read was in flight is observed, never cached.
  const livePredicates = and(
    gt(runtimeHandles.expiresAt, sql`statement_timestamp()`),
    gt(sandboxGrants.expiresAt, sql`statement_timestamp()`),
    eq(sandboxGrants.status, 'active'),
    liveSubject()
  );
  const [row] = await db
    .select({ binding: runtimeHandles.binding, accountId: accounts.id, orgId: sandboxGrants.orgId })
    .from(runtimeHandles)
    .innerJoin(sandboxGrants, eq(sandboxGrants.id, runtimeHandles.sandboxGrantId))
    .innerJoin(accounts, eq(accounts.id, sandboxGrants.accountId))
    .where(
      expiryOnly
        ? eq(runtimeHandles.credentialHash, hash)
        : and(eq(runtimeHandles.credentialHash, hash), livePredicates)
    );
  if (row === undefined) return null;
  if (expiryOnly) return claims(row.binding, row.accountId, row.orgId);
  if (row.orgId === null) return claims(row.binding, row.accountId, row.orgId);
  const authority = await resolveOrgAuthorityOrNull(ports, row.accountId, row.orgId);
  // A definitive refusal needs no liveness recheck: nothing it could read would admit the handle.
  if (selectedOrgSsoRequirement(authority) !== 'open') return null;
  const authorityVersion =
    authority === null || authority.kind === 'unavailable' ? undefined : authority.authorityVersion;
  const [live] = await db
    .select({ binding: runtimeHandles.binding })
    .from(runtimeHandles)
    .innerJoin(sandboxGrants, eq(sandboxGrants.id, runtimeHandles.sandboxGrantId))
    .innerJoin(accounts, eq(accounts.id, sandboxGrants.accountId))
    .where(
      and(
        eq(runtimeHandles.credentialHash, hash),
        livePredicates,
        authorityVersion === undefined
          ? undefined
          : sql`NOT EXISTS (
              SELECT 1 FROM ${subjectOperations}
              WHERE ${subjectOperations.target} = ${row.accountId}
                AND ${subjectOperations.sourceVersion} > ${String(authorityVersion)}::bigint
            )`
      )
    );
  if (live === undefined) return null;
  return orgAuthorityIsMember(authority) ? claims(live.binding, row.accountId, row.orgId) : null;
}
