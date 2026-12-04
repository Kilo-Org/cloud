import {
  OrganizationAuthorityEffectSchema,
  OrganizationAuthorityHoldAnswerSchema,
  type OrganizationAuthorityHoldAnswer,
  type OrganizationAuthorityHoldRequest,
} from '@kilocode/uts-contracts';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../db/client';
import {
  orgSsoPolicies,
  ssoConnections,
  ssoDomains,
  webAuthorityReadiness,
  webOrganizationAuthorityDomains as reservations,
  webOrganizationAuthorityHolds as holds,
} from '../db/schema';
import { lockOrganizationAuthority } from './authority-locks';
import {
  AuthorityConflict,
  invalidAuthorityInput,
  lockOrganizationDomains,
  ssoReceiptExists,
  syncSsoRows,
  writeSsoReceipt,
} from './sso-sync';

type Refusal = Extract<OrganizationAuthorityHoldAnswer, { outcome: 'refused' }>['error'];
class HoldRefusal extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal);
  }
}

async function ready(tx: UtsDb, environment: string) {
  const [fresh] = await tx
    .select({ environment: webAuthorityReadiness.environment })
    .from(webAuthorityReadiness)
    .where(
      and(
        eq(webAuthorityReadiness.environment, environment),
        sql`${webAuthorityReadiness.freshUntil} > clock_timestamp()`
      )
    );
  return fresh !== undefined;
}

async function hasPolicyAuthority(tx: UtsDb, orgId: string) {
  const [domain] = await tx
    .select({ id: ssoDomains.id })
    .from(ssoDomains)
    .where(eq(ssoDomains.orgId, orgId))
    .limit(1);
  if (domain) return true;
  const [connection] = await tx
    .select({ id: ssoConnections.id })
    .from(ssoConnections)
    .where(and(eq(ssoConnections.orgId, orgId), eq(ssoConnections.status, 'active')))
    .limit(1);
  return connection !== undefined;
}

export async function applyOrganizationAuthorityHold(
  store: IdentityStore,
  environment: string,
  workload: string,
  request: OrganizationAuthorityHoldRequest
): Promise<OrganizationAuthorityHoldAnswer> {
  const { action, intent_id: intentId, app_organization_id: orgId } = request;
  if (workload !== 'web') invalidAuthorityInput();
  const answer = (outcome: string, digest: string) =>
    OrganizationAuthorityHoldAnswerSchema.parse({
      outcome,
      intent_id: intentId,
      app_organization_id: orgId,
      batch_digest: digest,
    });
  try {
    return await store.transaction(async tx => {
      await lockOrganizationAuthority(tx, orgId);
      const [saved] = await tx
        .select({
          orgId: holds.orgId,
          version: holds.predecessorVersion,
          operationId: holds.operationId,
          effect: holds.effect,
          digest: sql<string>`encode(${holds.batchDigest}, 'hex')`,
          state: holds.state,
        })
        .from(holds)
        .where(eq(holds.intentId, intentId));
      if (action === 'prepare') {
        const { effect, predecessor_version: version } = request;
        if (
          effect.kind === 'sync' &&
          !effect.verified_domains.every(domain => request.domains.includes(domain))
        ) {
          throw new HoldRefusal('effect_mismatch');
        }
        const json = JSON.stringify(request);
        const {
          rows: [digestRow],
        } = await tx.execute<{ digest: string }>(sql`
          select encode(sha256(convert_to(${json}::jsonb::text, 'UTF8')), 'hex') as digest
        `);
        if (!digestRow) throw new Error('Missing organization authority digest');
        const { digest } = digestRow;
        if (saved) {
          if (saved.orgId !== orgId.toLowerCase() || saved.digest !== digest)
            throw new HoldRefusal('intent_conflict');
          return answer(saved.state, digest);
        }
        const domains = await lockOrganizationDomains(tx, orgId, request.domains);
        if (!(await ready(tx, environment))) throw new HoldRefusal('heartbeat_stale');
        const [prepared] = await tx
          .select({ id: holds.intentId })
          .from(holds)
          .where(and(eq(holds.orgId, orgId), eq(holds.state, 'prepared')))
          .limit(1);
        if (prepared) throw new HoldRefusal('intent_conflict');
        const [policy] = await tx
          .select({ version: orgSsoPolicies.eventVersion })
          .from(orgSsoPolicies)
          .where(eq(orgSsoPolicies.orgId, orgId));
        if (policy && BigInt(policy.version) > BigInt(version))
          throw new HoldRefusal('version_conflict');
        const [reservation] = await tx
          .select({ domain: reservations.domain })
          .from(reservations)
          .where(inArray(reservations.domain, domains))
          .limit(1);
        if (reservation) throw new HoldRefusal('scope_conflict');
        const [live] = await tx
          .select({ id: ssoDomains.id })
          .from(ssoDomains)
          .where(
            and(
              inArray(ssoDomains.domain, domains),
              ne(ssoDomains.orgId, orgId),
              eq(ssoDomains.status, 'verified')
            )
          )
          .limit(1);
        if (live) throw new HoldRefusal('domain_conflict');
        if (effect.kind === 'bootstrap' && (await hasPolicyAuthority(tx, orgId)))
          throw new HoldRefusal('policy_conflict');
        const operationId = crypto.randomUUID();
        if (await ssoReceiptExists(tx, operationId, null)) throw new HoldRefusal('intent_conflict');
        await tx
          .insert(holds)
          .values({
            intentId,
            orgId,
            predecessorVersion: String(version),
            operationId,
            effect,
            batchDigest: Buffer.from(digest, 'hex'),
            state: 'prepared',
          });
        if (domains.length !== 0)
          await tx.insert(reservations).values(domains.map(domain => ({ domain, intentId })));
        if (!(await ready(tx, environment))) throw new HoldRefusal('heartbeat_stale');
        return answer('prepared', digest);
      }
      if (
        !saved ||
        saved.orgId !== orgId.toLowerCase() ||
        (action !== 'status' && saved.digest !== request.batch_digest)
      ) {
        throw new HoldRefusal('intent_unknown');
      }
      if (action === 'status') return answer(saved.state, saved.digest);
      const outcome = action === 'commit' ? 'committed' : 'aborted';
      if (saved.state !== 'prepared') {
        if (saved.state !== outcome) throw new HoldRefusal('already_resolved');
        return answer(outcome, saved.digest);
      }
      const reserved = await tx
        .select({ domain: reservations.domain })
        .from(reservations)
        .where(eq(reservations.intentId, intentId));
      await lockOrganizationDomains(
        tx,
        orgId,
        reserved.map(row => row.domain)
      );
      if (action === 'commit') {
        if (await ssoReceiptExists(tx, saved.operationId, null))
          throw new HoldRefusal('intent_conflict');
        const effect = OrganizationAuthorityEffectSchema.parse(saved.effect);
        const version = Number(saved.version) + 1;
        const enforcement = effect.kind === 'bootstrap' ? 'optional' : effect.enforcement;
        const domains = effect.kind === 'bootstrap' ? [] : effect.verified_domains;
        const connections = effect.kind === 'bootstrap' ? [] : effect.workos_connection_ids;
        const workosOrg = effect.kind === 'bootstrap' ? null : effect.workos_organization_id;
        if (effect.kind === 'bootstrap') {
          if (await hasPolicyAuthority(tx, orgId)) throw new HoldRefusal('policy_conflict');
          await tx.execute(sql`
            INSERT INTO ${orgSsoPolicies} (org_id, enforcement, event_version)
            VALUES (${orgId}, ${enforcement}, ${String(version)})
            ON CONFLICT (org_id) DO UPDATE SET enforcement = excluded.enforcement,
              event_version = excluded.event_version, updated_at = now()
            WHERE ${orgSsoPolicies.eventVersion} <= ${saved.version}
          `);
          await writeSsoReceipt(tx, saved.operationId, orgId, String(version));
        } else {
          const result = await syncSsoRows(tx, {
            environment,
            workload,
            orgId,
            sourceVersion: version,
            operationId: saved.operationId,
            workosOrganizationId: effect.workos_organization_id,
            workosConnectionIds: connections,
            verifiedDomains: domains,
            enforcement,
            actor: effect.actor,
          });
          if (result !== 'applied') {
            // Legacy commits the operation receipt even when no sync row changed.
            return { outcome: 'refused', error: 'policy_conflict' };
          }
        }
        const {
          rows: [match],
        } = await tx.execute<{ valid: boolean }>(sql`
          select exists (select 1 from ${orgSsoPolicies} where ${orgSsoPolicies.orgId} = ${orgId}
            and ${orgSsoPolicies.eventVersion} = ${version} and ${orgSsoPolicies.enforcement} = ${enforcement})
            and array(select ${ssoDomains.domain} from ${ssoDomains} where ${ssoDomains.orgId} = ${orgId}
              and ${ssoDomains.status} = 'verified' order by 1) = array(select unnest(${sql.param(domains)}::text[]) order by 1)
            and array(select ${ssoConnections.workosConnectionId} from ${ssoConnections}
              where ${ssoConnections.orgId} = ${orgId} and ${ssoConnections.status} = 'active'
              and ${ssoConnections.workosOrganizationId} = ${workosOrg} order by 1)
              = array(select unnest(${sql.param(connections)}::text[]) order by 1)
            and not exists (select 1 from ${ssoConnections} where ${ssoConnections.orgId} = ${orgId}
              and ${ssoConnections.status} = 'active' and ${ssoConnections.workosOrganizationId} is distinct from ${workosOrg}) as valid
        `);
        if (!match?.valid)
          throw new IdentityStoreError('retryable', {
            sqlState: '40001',
            table: undefined,
            constraint: undefined,
            systemCode: undefined,
          });
      }
      await tx
        .update(holds)
        .set({ state: outcome, effect: null })
        .where(eq(holds.intentId, intentId));
      await tx.delete(reservations).where(eq(reservations.intentId, intentId));
      return answer(outcome, saved.digest);
    });
  } catch (error) {
    if (error instanceof HoldRefusal) return { outcome: 'refused', error: error.refusal };
    if (error instanceof AuthorityConflict) return { outcome: 'refused', error: 'policy_conflict' };
    throw error;
  }
}
