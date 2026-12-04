import {
  RuntimeHandleBindingSchema,
  RuntimeHandleClaimsSchema,
  UTS_RUNTIME_HANDLE_AUDIENCE,
  type RuntimeHandleBinding,
} from '@kilocode/uts-contracts';
import { and, eq, exists, gt, isNull, or, sql } from 'drizzle-orm';
import { writeSessionAudit } from '../bff/session-audit';
import { subjectNotRevoked } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
import { accounts, orgMemberships, runtimeHandles, sandboxGrants } from '../db/schema';

function liveAuthority(db: UtsDb) {
  return and(
    eq(accounts.status, 'active'),
    subjectNotRevoked(db, accounts.id, sandboxGrants.createdAt),
    or(
      isNull(sandboxGrants.orgId),
      exists(
        db
          .select({ id: orgMemberships.orgId })
          .from(orgMemberships)
          .where(
            and(
              eq(orgMemberships.orgId, sandboxGrants.orgId),
              eq(orgMemberships.accountId, sandboxGrants.accountId),
              eq(orgMemberships.status, 'active')
            )
          )
      )
    )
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
  binding: RuntimeHandleBinding
) {
  if (
    !binding.sandboxSessionKey ||
    binding.sandboxSessionKey.replace(/:(0|[1-9][0-9]*)$/, '') !== binding.sessionId
  )
    return null;

  const deadline = sql`least(to_timestamp(${binding.exp}::double precision), date_trunc('second', ${sandboxGrants.expiresAt}), to_timestamp(${binding.iat}::double precision) + interval '24 hours')`;
  const [authority] = await tx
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
  if (!authority || authority.status !== 'active' || !authority.validTime) return null;

  const [live] = await tx
    .select({ id: accounts.id })
    .from(sandboxGrants)
    .innerJoin(accounts, eq(accounts.id, sandboxGrants.accountId))
    .where(and(eq(sandboxGrants.id, authority.id), liveAuthority(tx)));
  if (!live) return null;

  const json = sql`${JSON.stringify(binding)}::jsonb`;
  const newExpiry = sql`least(${runtimeHandles.expiresAt}, ${authority.expiry}::timestamptz)`;
  const [held] = await tx
    .select({
      deadline: sql<string>`${newExpiry}::text`,
      expiry: sql<number>`extract(epoch FROM ${newExpiry})::bigint::double precision`,
      acceptable: sql<boolean>`(${runtimeHandles.expiresAt} > ${authority.requestTime}::timestamptz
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
    .where(eq(runtimeHandles.sandboxGrantId, authority.id));
  if (held && !held.acceptable) return null;
  const checked = { ...binding, exp: held?.expiry ?? authority.expiryEpoch };
  if (!held?.reused) {
    const values = {
      credentialHash: hash,
      binding: checked,
      expiresAt: held?.deadline ?? authority.expiry,
    };
    await tx
      .insert(runtimeHandles)
      .values({ sandboxGrantId: authority.id, ...values })
      .onConflictDoUpdate({ target: runtimeHandles.sandboxGrantId, set: values });
  }
  await writeSessionAudit(tx, {
    environment,
    type: 'ai.kilo.uts.runtime_handle.issued',
    activity: held ? 2 : 1,
    accountId: authority.accountId,
    system: true,
    attributes: {
      grantId: authority.id,
      runtimeGrantId: checked.grantId,
      workload: 'cloud-agent-next',
      org: authority.orgId,
    },
  });
  return {
    claims: claims(checked, authority.accountId, authority.orgId),
    reused: held?.reused ?? false,
  };
}

export async function verifyRuntimeHandle(db: UtsDb, hash: Buffer, expiryOnly: boolean) {
  const [row] = await db
    .select({ binding: runtimeHandles.binding, accountId: accounts.id, orgId: sandboxGrants.orgId })
    .from(runtimeHandles)
    .innerJoin(sandboxGrants, eq(sandboxGrants.id, runtimeHandles.sandboxGrantId))
    .innerJoin(accounts, eq(accounts.id, sandboxGrants.accountId))
    .where(
      and(
        eq(runtimeHandles.credentialHash, hash),
        expiryOnly
          ? undefined
          : and(
              gt(runtimeHandles.expiresAt, sql`statement_timestamp()`),
              gt(sandboxGrants.expiresAt, sql`statement_timestamp()`),
              eq(sandboxGrants.status, 'active'),
              liveAuthority(db)
            )
      )
    );
  return row ? claims(row.binding, row.accountId, row.orgId) : null;
}
