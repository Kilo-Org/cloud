import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  notices,
  refreshGrants,
  revocations,
  runtimeDelegations,
  sandboxGrants,
  subjectOperations,
  thirdPartyGrantFamilies,
  workflowGrants,
} from '../db/schema';
import { endGrant } from '../grants/end';
import type { FeedEntry } from '../revocation/entries';
import { feedEntriesOfTransaction } from '../revocation/store';
import { revokeWorkflowGrant } from '../workflow-grants/store';
import { lockAccount, lockSubject } from './authority-locks';
import {
  beginAuthorityEffect,
  rejectAuthorityEffect,
  restoreHeldAccount,
  settleAuthorityEffect,
} from './held-effects';
import { recordOperation, repeatedOperation } from './operation-receipts';
import { botKeyStopsAt, flagBotKeys, revokePats } from './revoke-store';
import type { MembershipRemovalInput, SyncRow } from './store';

const operation = 'membership_sync';
const effectKind = 'membership-removed';
const reason = 'member_removed';

/**
 * Applies Web's membership change for one organization (`/internal/authority/membership-removed`).
 * A removal revokes or ends every credential of the subject bound to that organization: PATs,
 * first-party and third-party grants, workflow grants, sandbox grants and runtime delegations.
 * A removal and a demotion both flag the bot keys the subject created in it, and the owners and
 * admins Web named in `notify` get one notice. Credentials of other organizations and personal
 * ones stay. UTS keeps no membership state, so nothing is version-compared: a late removal can
 * end a credential created after a re-add, and the member consents again.
 */
export async function syncMembershipRemoval(
  tx: UtsDb,
  { request, workload, environment }: MembershipRemovalInput
): Promise<SyncRow> {
  const { subject, actor, change, notify, source_version: version } = request;
  if (workload !== 'web') rejectAuthorityEffect('22023');
  const operationId = request.operation_id.toLowerCase();
  const orgId = request.org_id.toLowerCase();
  // The receipt keeps a digest of what the removal asked, so a reused operation id that names
  // another organization, change or recipient list is refused rather than answered as done.
  const ref = createHash('sha256')
    .update(JSON.stringify([orgId, change, actor, notify]))
    .digest();
  await lockSubject(tx, subject);
  const effect = await beginAuthorityEffect(tx, {
    subject,
    operationId,
    workload,
    kind: effectKind,
    body: {
      operation_id: operationId,
      subject,
      actor,
      source_version: version,
      org_id: request.org_id,
      change,
      notify,
    },
  });
  if (effect.kind === 'replay')
    return effect.outcome === 'refused'
      ? rejectAuthorityEffect('22023')
      : { outcome: effect.outcome, feedEntries: effect.feedEntries };
  const settle = async (result: {
    outcome: 'applied' | 'already_applied' | 'no_subject';
    feedEntries: FeedEntry[];
  }) => {
    if (effect.kind === 'held')
      await settleAuthorityEffect(tx, { subject, operationId, effectKind, hold: effect, result });
    return result;
  };
  const repeated = await repeatedOperation(tx, operationId, operation, subject, version);
  if (repeated !== null) {
    const ops = subjectOperations;
    const [receipt] = await tx
      .select({ ref: ops.credentialTargetRef })
      .from(ops)
      .where(eq(ops.operationId, operationId));
    if (!receipt?.ref?.equals(ref)) rejectAuthorityEffect('22023');
    return settle({ outcome: 'already_applied', feedEntries: repeated });
  }
  const [account] = await lockAccount(tx, subject, 'update');
  if (!account) {
    await recordOperation(tx, operationId, operation, subject, version, [], {
      ref,
      recoveryRequired: false,
    });
    return settle({ outcome: 'no_subject', feedEntries: [] });
  }
  if (effect.kind === 'held') await restoreHeldAccount(tx, subject, effect.intentId);

  const counts = {
    revokedPats: 0,
    revokedGrants: 0,
    revokedWorkflowGrants: 0,
    endedSandboxGrants: 0,
    endedRuntimeDelegations: 0,
    flaggedKeys: 0,
  };
  const systemAudit = (type: string, attributes: Record<string, unknown>) =>
    writeAuditEvent(tx, {
      environment,
      accountId: subject,
      type,
      classUid: 3002,
      activityId: 2,
      outcome: 'success',
      actor: { kind: 'system', id: 'uts' },
      attributes: { ...attributes, reason, org: orgId },
    });
  if (change === 'removed') {
    counts.revokedPats = await revokePats(tx, subject, reason, environment, { orgId });

    const g = refreshGrants;
    const f = thirdPartyGrantFamilies;
    const grants = [
      ...(
        await tx
          .select({ id: g.id, clientId: g.clientId })
          .from(g)
          .where(and(eq(g.accountId, subject), eq(g.orgId, orgId), eq(g.status, 'active')))
      ).map(row => ({ ...row, kind: 'first_party' as const })),
      ...(
        await tx
          .select({ id: f.id, clientId: f.clientId })
          .from(f)
          .where(and(eq(f.accountId, subject), eq(f.orgId, orgId), eq(f.status, 'active')))
      ).map(row => ({ ...row, kind: 'third_party' as const })),
    ];
    for (const { id, clientId, kind } of grants) {
      // A widget grant ends with its parent, which already audited it.
      if ((await endGrant(tx, kind, id, reason)) === null) continue;
      await systemAudit('ai.kilo.uts.grant.revoked', {
        grantId: id,
        clientId: await auditClientId(clientId),
        clientKind: kind,
      });
      counts.revokedGrants++;
    }

    const w = workflowGrants;
    const workflows = await tx
      .select({ id: w.id })
      .from(w)
      .where(and(eq(w.accountId, subject), eq(w.orgId, orgId), eq(w.status, 'active')));
    const workflowIds: string[] = [];
    for (const { id } of workflows)
      if (await revokeWorkflowGrant(tx, id, subject)) workflowIds.push(id);
    if (workflowIds.length !== 0)
      await systemAudit('ai.kilo.uts.workflow_grant.revoked', { grantIds: workflowIds });
    counts.revokedWorkflowGrants = workflowIds.length;

    // The `sandbox_grants_feed_end` trigger publishes each ended grant.
    const s = sandboxGrants;
    const sandboxes = await tx
      .update(s)
      .set({ status: 'ended', endedAt: sql`now()` })
      .where(and(eq(s.accountId, subject), eq(s.orgId, orgId), eq(s.status, 'active')))
      .returning({ id: s.id });
    for (const { id } of sandboxes) await systemAudit('ai.kilo.uts.grant.revoked', { grantId: id });
    counts.endedSandboxGrants = sandboxes.length;

    const d = runtimeDelegations;
    const leases = await tx
      .delete(d)
      .where(and(eq(d.accountId, subject), eq(d.orgId, orgId)))
      .returning({ id: d.id });
    if (leases.length !== 0)
      await tx.execute(sql`
        INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
        SELECT 'runtime_lease', id, now() + interval '20 minutes'
        FROM unnest(${sql.param(leases.map(row => row.id))}::text[]) AS ids(id)
        ON CONFLICT (kind, subject_id) DO NOTHING
      `);
    counts.endedRuntimeDelegations = leases.length;
  }

  counts.flaggedKeys = await flagBotKeys(
    tx,
    subject,
    environment,
    change === 'removed' ? reason : 'member_demoted',
    { orgId }
  );
  let notified = 0;
  if (counts.flaggedKeys !== 0) {
    const details = sql`jsonb_build_object('org', ${orgId}::text,
      'flaggedKeys', ${counts.flaggedKeys}::integer, 'stopsAt', ${botKeyStopsAt})`;
    const { rowCount } = await tx.execute(sql`
      INSERT INTO ${notices} (account_id, kind, details)
      SELECT recipient.id, 'bot_key_flagged', ${details}
      FROM ${accounts} AS recipient
      WHERE recipient.id = ANY(${sql.param(notify)}::text[]) AND recipient.id <> ${subject}
    `);
    notified = rowCount ?? 0;
  }

  await writeAuditEvent(tx, {
    environment,
    accountId: subject,
    type: `ai.kilo.uts.org_member.${change}`,
    classUid: 3001,
    activityId: 99,
    outcome: 'success',
    actor: { kind: 'workload', id: workload },
    attributes: {
      operationId,
      requestedBy: actor,
      sourceVersion: version,
      org: orgId,
      ...counts,
      notified,
    },
  });
  const feedEntries = await feedEntriesOfTransaction(tx);
  await recordOperation(tx, operationId, operation, subject, version, feedEntries, {
    ref,
    recoveryRequired: false,
  });
  const changed = Object.values(counts).some(count => count !== 0);
  return settle({ outcome: changed ? 'applied' : 'already_applied', feedEntries });
}
