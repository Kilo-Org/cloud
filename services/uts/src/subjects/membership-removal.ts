import { createHash } from 'node:crypto';
import { utsScopeEntry } from '@kilocode/uts-contracts';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent, writeAuditEvents } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  botRuntimeDelegations,
  ciTrustPolicies,
  notices,
  refreshGrants,
  revocations,
  runtimeDelegations,
  sandboxGrants,
  sessionIngestRuntimeParents,
  subjectOperations,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  workflowGrants,
  workSources,
  worktreeRuntimeGrants,
  worktreeRuntimeGrantRevocations,
  workspaceSidebarGrants,
} from '../db/schema';
import { revokeFirstPartyGrants, revokeThirdPartyFamilies } from '../grants/end';
import { grantFeedExpiry, type FeedEntry } from '../revocation/entries';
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
    endedSessionIngestRuntimeParents: 0,
    flaggedKeys: 0,
    revokedConsents: 0,
    revokedCiTrustPolicies: 0,
    retiredWorktreeGrants: 0,
    endedSidebarGrants: 0,
    revokedBotRuntimeDelegations: 0,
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
    const firstParty = await revokeFirstPartyGrants(
      tx,
      and(eq(g.accountId, subject), eq(g.orgId, orgId)),
      reason
    );
    const familyRows = await tx
      .select({ id: f.id, clientId: f.clientId })
      .from(f)
      .where(and(eq(f.accountId, subject), eq(f.orgId, orgId), eq(f.status, 'active')));
    const endedFamilies =
      familyRows.length === 0
        ? []
        : await revokeThirdPartyFamilies(
            tx,
            and(
              eq(f.accountId, subject),
              eq(f.orgId, orgId),
              inArray(
                f.id,
                familyRows.map(row => row.id)
              )
            ),
            reason
          );
    const familyClientIds = new Map(familyRows.map(row => [row.id, row.clientId]));
    const grantAudits = await Promise.all([
      ...firstParty.direct.map(async row => ({
        environment,
        accountId: subject,
        type: 'ai.kilo.uts.grant.revoked',
        classUid: 3002,
        activityId: 2,
        outcome: 'success',
        actor: { kind: 'system' as const, id: 'uts' },
        attributes: {
          grantId: row.id,
          clientId: await auditClientId(row.clientId),
          clientKind: 'first_party',
          reason,
          org: orgId,
        },
      })),
      ...endedFamilies.map(async row => ({
        environment,
        accountId: subject,
        type: 'ai.kilo.uts.grant.revoked',
        classUid: 3002,
        activityId: 2,
        outcome: 'success',
        actor: { kind: 'system' as const, id: 'uts' },
        attributes: {
          grantId: row.id,
          clientId: await auditClientId(familyClientIds.get(row.id) ?? ''),
          clientKind: 'third_party',
          reason,
          org: orgId,
        },
      })),
    ]);
    if (grantAudits.length > 0) await writeAuditEvents(tx, grantAudits);
    counts.revokedGrants = firstParty.direct.length + endedFamilies.length;

    // Org-bound consents end with the membership: a later re-add must consent again
    // instead of silently reusing the pre-removal consent. Their grant families end
    // first, or the deferred consent trigger aborts the whole removal at commit.
    const consents = thirdPartyConsents;
    const doomedConsents = await tx
      .select({ id: consents.id })
      .from(consents)
      .where(
        and(
          eq(consents.accountId, subject),
          eq(consents.orgId, orgId),
          eq(consents.status, 'active')
        )
      );
    if (doomedConsents.length !== 0) {
      await revokeThirdPartyFamilies(
        tx,
        inArray(
          thirdPartyGrantFamilies.consentId,
          doomedConsents.map(row => row.id)
        ),
        'member_removed'
      );
    }
    const revokedConsents = await tx
      .update(consents)
      .set({ status: 'revoked', revokedAt: sql`now()` })
      .where(
        and(
          eq(consents.accountId, subject),
          eq(consents.orgId, orgId),
          eq(consents.status, 'active')
        )
      )
      .returning({ id: consents.id });
    counts.revokedConsents = revokedConsents.length;

    const policies = ciTrustPolicies;
    const revokedPolicies = await tx
      .update(policies)
      .set({ status: 'revoked', revokedAt: sql`now()` })
      .where(
        and(
          eq(policies.accountId, subject),
          eq(policies.orgId, orgId),
          eq(policies.status, 'active')
        )
      )
      .returning({ id: policies.id });
    counts.revokedCiTrustPolicies = revokedPolicies.length;

    const w = workflowGrants;
    const workflows = await tx
      .select({ id: w.id })
      .from(w)
      .where(and(eq(w.accountId, subject), eq(w.orgId, orgId), eq(w.status, 'active')));
    const workflowIds: string[] = [];
    for (const { id } of workflows)
      if (await revokeWorkflowGrant(tx, id, subject)) workflowIds.push(id);
    // The webhook bot's own grants name the human authorizer as account, so a removal of
    // the bot subject itself revokes its grants by principal + organization instead.
    if (subject === `bot-webhook-${orgId}`) {
      const botWorkflows = await tx
        .select({ id: w.id })
        .from(w)
        .innerJoin(workSources, eq(workSources.grantId, w.id))
        .where(
          and(eq(workSources.principal, 'webhook_bot'), eq(w.orgId, orgId), eq(w.status, 'active'))
        );
      for (const { id } of botWorkflows)
        if (!workflowIds.includes(id) && (await revokeWorkflowGrant(tx, id))) workflowIds.push(id);
    }
    // Chunk the audit event: one event over ~200 grants would breach the 8192-byte
    // envelope check and roll back the whole removal.
    for (let start = 0; start < workflowIds.length; start += 100) {
      await systemAudit('ai.kilo.uts.workflow_grant.revoked', {
        grantIds: workflowIds.slice(start, start + 100),
      });
    }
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
        SELECT 'runtime_lease', id, ${grantFeedExpiry}
        FROM unnest(${sql.param(leases.map(row => row.id))}::text[]) AS ids(id)
        ON CONFLICT (kind, subject_id) DO NOTHING
      `);
    counts.endedRuntimeDelegations = leases.length;

    // Session-ingest runtime parents bound to this organization end with the membership,
    // under this exclusive subject lock: a mint that prefetched live membership and queued
    // on the shared subject lock re-reads `ended_at` under the lock after the removal
    // commits and must be refused, never issued a token for the removed member. Ending a
    // parent stops future mints only: already-issued runtime tokens are verified against
    // `uts.revocations`, so each ended parent also publishes a `runtime_lease` entry.
    const runtimeParents = sessionIngestRuntimeParents;
    const endedParents = await tx
      .update(runtimeParents)
      .set({ endedAt: sql`now()` })
      .where(
        and(
          eq(runtimeParents.accountId, subject),
          eq(runtimeParents.orgId, orgId),
          isNull(runtimeParents.endedAt)
        )
      )
      .returning({ id: runtimeParents.id });
    if (endedParents.length !== 0)
      await tx.execute(sql`
        INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
        SELECT 'runtime_lease', id, ${grantFeedExpiry}
        FROM unnest(${sql.param(endedParents.map(row => row.id))}::text[]) AS ids(id)
        ON CONFLICT (kind, subject_id) DO NOTHING
      `);
    counts.endedSessionIngestRuntimeParents = endedParents.length;

    // Worktree runtime grants retire through their tombstone table (its trigger publishes
    // the feed entry), and sidebar grants end in place; both die with the membership.
    const worktrees = worktreeRuntimeGrants;
    const retiringWorktrees = await tx
      .select({ id: worktrees.id, binding: worktrees.binding })
      .from(worktrees)
      .where(and(eq(worktrees.accountId, subject), eq(worktrees.orgId, orgId)));
    if (retiringWorktrees.length !== 0) {
      const retiredWorktrees = await tx
        .insert(worktreeRuntimeGrantRevocations)
        .values(retiringWorktrees)
        .onConflictDoNothing()
        .returning({ id: worktreeRuntimeGrantRevocations.id });
      counts.retiredWorktreeGrants = retiredWorktrees.length;
    }

    const sidebars = workspaceSidebarGrants;
    const endedSidebars = await tx
      .update(sidebars)
      .set({ endedAt: sql`now()` })
      .where(
        and(eq(sidebars.accountId, subject), eq(sidebars.orgId, orgId), isNull(sidebars.endedAt))
      )
      .returning({ id: sidebars.id });
    counts.endedSidebarGrants = endedSidebars.length;
    for (const { id } of endedSidebars)
      await systemAudit('ai.kilo.uts.grant.revoked', { grantId: id });

    // Security-auto-analysis delegations name the removed user as the automation
    // source subject while their parent grant belongs to the authorizer: revoke by
    // source subject + organization (the retirement trigger publishes the feed entry).
    const bots = botRuntimeDelegations;
    const revokedBots = await tx
      .update(bots)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          isNull(bots.revokedAt),
          sql`${bots.automationSource} ->> 'subject' = ${subject}`,
          sql`${bots.automationSource} ->> 'organizationId' = ${orgId}`
        )
      )
      .returning({ id: bots.id });
    counts.revokedBotRuntimeDelegations = revokedBots.length;
  }

  if (change === 'demoted') {
    // Role-gated durable grants do not survive a demotion: workflow grants holding a
    // scope only elevated roles may use, and every sandbox grant in the organization.
    const w = workflowGrants;
    const demotedWorkflows = await tx
      .select({ id: w.id, scopes: w.allowedScopes })
      .from(w)
      .where(and(eq(w.accountId, subject), eq(w.orgId, orgId), eq(w.status, 'active')));
    const demotedIds: string[] = [];
    for (const { id, scopes } of demotedWorkflows) {
      const elevated = scopes.some(scope => {
        const subjects = utsScopeEntry(scope)?.subjects;
        return (
          subjects?.kind === 'org_member' &&
          subjects.roles !== 'any' &&
          !subjects.roles.includes('member')
        );
      });
      if (elevated && (await revokeWorkflowGrant(tx, id, subject))) demotedIds.push(id);
    }
    for (let start = 0; start < demotedIds.length; start += 100) {
      await systemAudit('ai.kilo.uts.workflow_grant.revoked', {
        grantIds: demotedIds.slice(start, start + 100),
      });
    }
    counts.revokedWorkflowGrants = demotedIds.length;

    const s = sandboxGrants;
    const demotedSandboxes = await tx
      .update(s)
      .set({ status: 'ended', endedAt: sql`now()` })
      .where(and(eq(s.accountId, subject), eq(s.orgId, orgId), eq(s.status, 'active')))
      .returning({ id: s.id });
    for (const { id } of demotedSandboxes)
      await systemAudit('ai.kilo.uts.grant.revoked', { grantId: id });
    counts.endedSandboxGrants = demotedSandboxes.length;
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
