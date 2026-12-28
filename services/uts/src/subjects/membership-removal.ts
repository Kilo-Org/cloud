import { createHash } from 'node:crypto';
import { TOKEN_CLOCK_SKEW_SECONDS } from '@kilocode/sts-contracts';
import {
  KILO_CLI_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  isServiceAccountUserId,
  orgMembershipRevocationKey,
  utsScopeEntry,
  webhookBotUserId,
} from '@kilocode/uts-contracts';
import { and, eq, gt, inArray, isNotNull, isNull, notExists, sql, type SQL } from 'drizzle-orm';
import { auditClientId, writeAuditEvent, writeAuditEvents } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  auditEvents,
  botRuntimeDelegations,
  browserSessions,
  ciTrustPolicies,
  deviceSessions,
  notices,
  refreshGrants,
  revocations,
  runtimeDelegations,
  sandboxGrants,
  sessionIngestRuntimeParents,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  workflowGrants,
  workSources,
  worktreeRuntimeGrants,
  worktreeRuntimeGrantRevocations,
  workspaceSidebarGrantRevocations,
  workspaceSidebarGrants,
} from '../db/schema';
import { lockWorkspaceSidebarGrants } from '../exchange/workspace-grant-locks';
import { recordThirdPartyFamilyRevocations, revokeFirstPartyGrants } from '../grants/end';
import { enqueueBackchannelLogoutsForFamilies } from '../oauth/backchannel-logout-outbox';
import { grantFeedCutoff } from '../grants/limits';
import { credentialFeedExpiry, grantFeedExpiry } from '../revocation/entries';
import { feedEntriesOfTransaction } from '../revocation/store';
import { roleAllowsScope } from '../scopes/policy';
import { lockAccount } from './authority-locks';
import { rejectAuthorityEffect, restoreHeldAccount } from './held-effects';
import { recordOperation } from './operation-receipts';
import { beginCredentialOperation, settleSyncResult } from './sync-operation';
import {
  auditCreatedOidcPolicies,
  botKeyStopsAt,
  flagBotKeys,
  pendingFlaggedBotKeys,
  revokePatsDeferred,
} from './revoke-store';
import {
  revokeServiceAccountCredentials,
  writeServiceAccountRevocations,
  type RevokedServiceAccountCredentials,
} from './service-account';
import type { MembershipRemovalInput, SyncRow } from './store';

const operation = 'membership_sync';
const effectKind = UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED;
const reason = 'member_removed';

/**
 * How long after its audit row a verifier can still accept a workflow token: its life, the skew
 * a verifier allows past `exp`, and as much again for a verifier whose clock runs behind ours.
 */
const WORKFLOW_TOKEN_ACCEPTED_SECONDS =
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS + 2 * TOKEN_CLOCK_SKEW_SECONDS;

/** Whether a plain member may hold every one of these scopes; an unregistered scope has no rule. */
function memberMayHold(scopes: readonly string[]): boolean {
  return scopes.every(scope => {
    const entry = utsScopeEntry(scope);
    return entry === null || roleAllowsScope(entry, 'member');
  });
}

/** `notices.details` holds at most 2,048 bytes; the audit rows name every policy. */
const NOTICE_POLICY_IDS_MAX = 20;

/**
 * One notice to each account of `notify` UTS holds, other than the member, for the credentials of
 * the member that need an admin's review. Writes nothing when there are none.
 */
async function notifyAdmins(
  tx: UtsDb,
  input: {
    subject: string;
    orgId: string;
    notify: readonly string[];
    flaggedKeys: number;
    /** When the first flagged key stops. */
    stopsAt: SQL | string | null;
    oidcPolicyIds: readonly string[];
  }
): Promise<number> {
  const { subject, orgId, notify, flaggedKeys, stopsAt, oidcPolicyIds } = input;
  if (flaggedKeys === 0 && oidcPolicyIds.length === 0) return 0;
  const keys =
    flaggedKeys === 0
      ? sql``
      : sql` || jsonb_build_object('flaggedKeys', ${flaggedKeys}::integer, 'stopsAt', ${stopsAt}::text)`;
  const policies =
    oidcPolicyIds.length === 0
      ? sql``
      : sql` || ${JSON.stringify({
          oidcPolicies: oidcPolicyIds.length,
          oidcPolicyIds: oidcPolicyIds.slice(0, NOTICE_POLICY_IDS_MAX),
        })}::jsonb`;
  const { rowCount } = await tx.execute(sql`
    INSERT INTO ${notices} (account_id, kind, details)
    SELECT recipient.id, 'bot_key_flagged', jsonb_build_object('org', ${orgId}::text)${keys}${policies}
    FROM ${accounts} AS recipient
    WHERE recipient.id = ANY(${sql.param(notify)}::text[]) AND recipient.id <> ${subject}
  `);
  return rowCount ?? 0;
}

/**
 * Applies Web's membership change for one organization (`/internal/authority/membership-removed`).
 * A removal revokes or ends every credential of the subject bound to that organization: PATs,
 * first-party and third-party grants, workflow grants, sandbox grants and runtime delegations,
 * and the security workflow grants a live token of the subject was minted from. A demotion ends
 * the grants of that organization a member cannot hold: those with a scope only a higher role
 * has, and the service-account delegations an owner or admin approved.
 * A removal and a demotion both flag the bot keys the subject created in it and audit the active
 * OIDC trust policies it created there, which stay active; the owners and admins Web named in
 * `notify` get one notice of both. Credentials of other organizations and personal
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
  const { effect, replay } = await beginCredentialOperation(tx, {
    subject,
    operationId,
    workload,
    kind: effectKind,
    operation,
    sourceVersion: version,
    ref,
    filterBlocked: false,
    rejectRefusedReplay: true,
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
  if (replay !== null) return replay;
  const [account] = await lockAccount(tx, subject, 'update');
  const offboardReason = change === 'removed' ? reason : 'member_demoted';
  const oidcPolicyIds = await auditCreatedOidcPolicies(
    tx,
    subject,
    environment,
    offboardReason,
    orgId
  );
  if (!account) {
    if (change === 'removed' && isServiceAccountUserId(subject)) {
      const revoked = await revokeServiceAccountCredentials(
        tx,
        subject,
        environment,
        reason,
        orgId
      );
      await writeServiceAccountRevocations(tx, revoked);
      const changed =
        revoked.revokedKeys.length > 0 ||
        revoked.revokedPolicies.length > 0 ||
        revoked.endedFamilies.length > 0 ||
        revoked.consentIds.length > 0;
      await writeAuditEvent(tx, {
        environment,
        accountId: subject,
        type: 'ai.kilo.uts.org_member.removed',
        classUid: 3001,
        activityId: 99,
        outcome: 'success',
        actor: { kind: 'workload', id: workload },
        attributes: {
          operationId,
          requestedBy: actor,
          sourceVersion: version,
          org: orgId,
          revokedBotKeys: revoked.revokedKeys.length,
          revokedOidcPolicies: revoked.revokedPolicies.length,
          revokedGrants: revoked.endedFamilies.length,
          revokedConsents: revoked.consentIds.length,
        },
      });
      const feedEntries = await feedEntriesOfTransaction(tx);
      await recordOperation(tx, operationId, operation, subject, version, feedEntries, {
        ref,
        recoveryRequired: false,
      });
      return settleSyncResult(
        tx,
        { subject, operationId, effectKind, effect },
        { outcome: changed ? 'applied' : 'already_applied', feedEntries }
      );
    }
    // The account's deletion can arrive before its removal. The deletion flagged its bot keys but
    // could name no admin to notify, and its policies outlive both.
    const pending = await pendingFlaggedBotKeys(tx, subject, orgId);
    await notifyAdmins(tx, {
      subject,
      orgId,
      notify,
      flaggedKeys: pending.count,
      stopsAt: pending.stopsAt,
      oidcPolicyIds,
    });
    await recordOperation(tx, operationId, operation, subject, version, [], {
      ref,
      recoveryRequired: false,
    });
    return settleSyncResult(
      tx,
      { subject, operationId, effectKind, effect },
      { outcome: 'no_subject', feedEntries: [] }
    );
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
    revokedBotKeys: 0,
    revokedOidcPolicies: 0,
  };
  const systemAuditInput = (type: string, attributes: Record<string, unknown>) => ({
    environment,
    accountId: subject,
    type,
    classUid: 3002,
    activityId: 2,
    outcome: 'success',
    actor: { kind: 'system' as const, id: 'uts' },
    attributes: { ...attributes, reason, org: orgId },
  });

  // Feed writes acquire the singleton `uts.revocation_feed_meta` row lock through the revocations
  // triggers. Collect the explicit revocation rows here and write them only after every other
  // mutation and audit in this transaction has run, keeping that global lock short-lived.
  const patIds: string[] = [];
  const grantFeedIds: string[] = [];
  const thirdPartyFeedIds: string[] = [];
  const workflowFeedIds: string[] = [];
  const runtimeLeaseIds: string[] = [];
  let revokedServiceAccount: RevokedServiceAccountCredentials | null = null;
  let needsOrgCutoff = false;

  /** Ends locked active third-party families, with their audits, count and deferred feed entries. */
  const endFamilies = async (ids: string[]) => {
    if (ids.length === 0) return;
    const family = thirdPartyGrantFamilies;
    const ended = await tx
      .update(family)
      .set({ status: 'revoked', revokedAt: sql`now()`, revokeReason: reason })
      .where(inArray(family.id, ids))
      .returning({ id: family.id, clientId: family.clientId });
    const audits: Parameters<typeof writeAuditEvents>[1][number][] = [];
    for (const row of ended)
      audits.push(
        systemAuditInput('ai.kilo.uts.grant.revoked', {
          grantId: row.id,
          clientId: await auditClientId(row.clientId),
          clientKind: 'third_party',
        })
      );
    if (audits.length !== 0) await writeAuditEvents(tx, audits);
    counts.revokedGrants += ended.length;
    thirdPartyFeedIds.push(...ended.map(row => row.id));
  };

  if (change === 'removed') {
    if (isServiceAccountUserId(subject)) {
      revokedServiceAccount = await revokeServiceAccountCredentials(
        tx,
        subject,
        environment,
        reason,
        orgId
      );
      counts.revokedBotKeys = revokedServiceAccount.revokedKeys.length;
      counts.revokedOidcPolicies = revokedServiceAccount.revokedPolicies.length;
      counts.revokedGrants += revokedServiceAccount.endedFamilies.length;
      counts.revokedConsents += revokedServiceAccount.consentIds.length;
    }
    patIds.push(...(await revokePatsDeferred(tx, subject, reason, environment, { orgId })));
    counts.revokedPats = patIds.length;

    // First-party grants: lock active org-bound grants in parent-before-child order so a
    // concurrent `/revoke` (which locks a widget's parent before its child) cannot deadlock
    // with the bulk update, then end them in place and cascade to any widget child ended by
    // the same statement. Roots are audited as grants; widgets carry their recorded audit
    // environment and parent grant id, and do not add to `revokedGrants`.
    const g = refreshGrants;
    const lockedGrants = await tx
      .select({ id: g.id })
      .from(g)
      .where(and(eq(g.accountId, subject), eq(g.orgId, orgId), eq(g.status, 'active')))
      .orderBy(sql`${g.parentGrantId} NULLS FIRST`, g.id)
      .for('update');
    const endedGrants =
      lockedGrants.length === 0
        ? []
        : await tx
            .update(g)
            .set({ status: 'revoked', revokedAt: sql`now()`, revokeReason: reason })
            .where(
              inArray(
                g.id,
                lockedGrants.map(row => row.id)
              )
            )
            .returning({
              id: g.id,
              accountId: g.accountId,
              clientId: g.clientId,
              deviceSessionId: g.deviceSessionId,
              parentGrantId: g.parentGrantId,
              auditEnvironment: g.auditEnvironment,
              needsFeed: sql<boolean>`${gt(g.idleExpiresAt, grantFeedCutoff)}`,
            });
    const endedGrantIds = new Set(endedGrants.map(row => row.id));
    const rootGrants = endedGrants.filter(
      row => row.parentGrantId === null || !endedGrantIds.has(row.parentGrantId)
    );
    const cascadedGrants = endedGrants.filter(
      row => row.parentGrantId !== null && endedGrantIds.has(row.parentGrantId)
    );
    const grantAudits: Parameters<typeof writeAuditEvents>[1][number][] = [];
    for (const row of rootGrants)
      grantAudits.push(
        systemAuditInput('ai.kilo.uts.grant.revoked', {
          grantId: row.id,
          clientId: await auditClientId(row.clientId),
          clientKind: 'first_party',
        })
      );
    for (const row of cascadedGrants) {
      if (!row.auditEnvironment) continue;
      grantAudits.push({
        environment: row.auditEnvironment,
        accountId: row.accountId,
        type: 'ai.kilo.uts.grant.revoked',
        classUid: 3002,
        activityId: 2,
        outcome: 'success',
        actor: { kind: 'system', id: 'uts' },
        attributes: {
          clientId: await auditClientId(row.clientId),
          clientKind: 'first_party',
          grantId: row.id,
          parentGrantId: row.parentGrantId,
          reason,
        },
      });
    }
    if (grantAudits.length !== 0) await writeAuditEvents(tx, grantAudits);
    counts.revokedGrants += rootGrants.length;
    grantFeedIds.push(...endedGrants.filter(row => row.needsFeed).map(row => row.id));

    // A device session closes only once no active refresh grant remains on it.
    const sessionIds = [...new Set(endedGrants.map(row => row.deviceSessionId))];
    if (sessionIds.length !== 0)
      await tx
        .update(deviceSessions)
        .set({ status: 'revoked', revokedAt: sql`now()`, revokeReason: reason })
        .where(
          and(
            inArray(deviceSessions.id, sessionIds),
            eq(deviceSessions.status, 'active'),
            notExists(
              tx
                .select({ id: refreshGrants.id })
                .from(refreshGrants)
                .where(
                  and(
                    eq(refreshGrants.deviceSessionId, deviceSessions.id),
                    eq(refreshGrants.status, 'active')
                  )
                )
            )
          )
        );

    // Third-party grant families bound to the organization, locked in id order before revocation.
    const f = thirdPartyGrantFamilies;
    const directFamilies = await tx
      .select({ id: f.id })
      .from(f)
      .where(and(eq(f.accountId, subject), eq(f.orgId, orgId), eq(f.status, 'active')))
      .orderBy(f.id)
      .for('update');
    await endFamilies(directFamilies.map(row => row.id));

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
      const consentFamilies = await tx
        .select({ id: f.id })
        .from(f)
        .where(
          and(
            inArray(
              f.consentId,
              doomedConsents.map(row => row.id)
            ),
            eq(f.status, 'active')
          )
        )
        .orderBy(f.id)
        .for('update');
      if (consentFamilies.length !== 0) {
        const endedConsentFamilies = await tx
          .update(f)
          .set({ status: 'revoked', revokedAt: sql`now()`, revokeReason: 'member_removed' })
          .where(
            inArray(
              f.id,
              consentFamilies.map(row => row.id)
            )
          )
          .returning({ id: f.id });
        thirdPartyFeedIds.push(...endedConsentFamilies.map(row => row.id));
      }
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
    counts.revokedConsents += revokedConsents.length;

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

    // Workflow grants: end every active org-bound grant and the webhook bot's grants in one
    // update per set, then chunk the audit events by 100 ids to stay within the envelope limit.
    const w = workflowGrants;
    const revokedWorkflows = await tx
      .update(w)
      .set({ status: 'revoked', revokedAt: sql`now()` })
      .where(and(eq(w.accountId, subject), eq(w.orgId, orgId), eq(w.status, 'active')))
      .returning({ id: w.id });
    // The `workflow_grant_revocation_audited` trigger wants each revocation audited under the
    // grant's own account, which for a bot or security grant is its authorizer, not the subject.
    const endedWorkflows = new Map([[subject, revokedWorkflows.map(row => row.id)]]);
    const recordEndedWorkflows = (rows: readonly { id: string; accountId: string }[]) => {
      for (const row of rows) {
        const ids = endedWorkflows.get(row.accountId);
        if (ids === undefined) endedWorkflows.set(row.accountId, [row.id]);
        else ids.push(row.id);
      }
    };
    // The webhook bot's own grants name the human authorizer as account, so a removal of
    // the bot subject itself revokes its grants by principal + organization instead.
    if (subject === webhookBotUserId(orgId)) {
      const botWorkflows = await tx
        .select({ id: w.id })
        .from(w)
        .innerJoin(workSources, eq(workSources.grantId, w.id))
        .where(
          and(eq(workSources.principal, 'webhook_bot'), eq(w.orgId, orgId), eq(w.status, 'active'))
        );
      if (botWorkflows.length !== 0) {
        const endedBotWorkflows = await tx
          .update(w)
          .set({ status: 'revoked', revokedAt: sql`now()` })
          .where(
            and(
              inArray(
                w.id,
                botWorkflows.map(row => row.id)
              ),
              eq(w.status, 'active')
            )
          )
          .returning({ id: w.id, accountId: w.accountId });
        recordEndedWorkflows(endedBotWorkflows);
      }
    }
    // A `security_actor` grant names its authorizer as account and mints as whichever member Web
    // resolved, whose live token names only the grant (`sid`). End the grants the audit trail
    // shows minted one for this member within a token's life; the organization's other grants
    // serve members who stay. Minting holds the subject's shared lock, so every audit row of an
    // issued token is committed and visible under this transaction's exclusive lock.
    const securityWorkflows = await tx
      .select({ id: w.id })
      .from(w)
      .innerJoin(workSources, eq(workSources.grantId, w.id))
      .where(
        and(
          eq(workSources.principal, 'security_actor'),
          eq(w.orgId, orgId),
          eq(w.status, 'active'),
          sql`exists (
            select 1 from ${auditEvents} issued
            where issued.account_id = ${subject}
              and issued.event_type = 'ai.kilo.uts.workflow_token.issued'
              and issued.created_at > now() - make_interval(secs => ${WORKFLOW_TOKEN_ACCEPTED_SECONDS})
              and lower(issued.event -> 'data' -> 'attributes' ->> 'grantId') = ${w.id}::text
          )`
        )
      );
    if (securityWorkflows.length !== 0) {
      const endedSecurityWorkflows = await tx
        .update(w)
        .set({ status: 'revoked', revokedAt: sql`now()` })
        .where(
          and(
            inArray(
              w.id,
              securityWorkflows.map(row => row.id)
            ),
            eq(w.status, 'active')
          )
        )
        .returning({ id: w.id, accountId: w.accountId });
      recordEndedWorkflows(endedSecurityWorkflows);
    }
    const workflowAudits: Parameters<typeof writeAuditEvents>[1][number][] = [];
    for (const [accountId, ids] of endedWorkflows) {
      for (let start = 0; start < ids.length; start += 100) {
        workflowAudits.push({
          ...systemAuditInput('ai.kilo.uts.workflow_grant.revoked', {
            grantIds: ids.slice(start, start + 100),
          }),
          accountId,
        });
      }
    }
    if (workflowAudits.length !== 0) await writeAuditEvents(tx, workflowAudits);
    const workflowIds = [...endedWorkflows.values()].flat();
    counts.revokedWorkflowGrants = workflowIds.length;
    workflowFeedIds.push(...workflowIds);

    const d = runtimeDelegations;
    const leases = await tx
      .delete(d)
      .where(and(eq(d.accountId, subject), eq(d.orgId, orgId)))
      .returning({ id: d.id });
    runtimeLeaseIds.push(...leases.map(row => row.id));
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
    runtimeLeaseIds.push(...endedParents.map(row => row.id));
    counts.endedSessionIngestRuntimeParents = endedParents.length;

    // Sidebar grants end in place; worktree runtime grants retire through their tombstone
    // table (whose trigger publishes the feed entry) in the deferred feed phase below. Take every
    // removed grant's advisory lock in id order before the row locks so the tombstone trigger
    // cannot invert `sidebarGrant`'s grant-lock-before-row-lock order.
    const sidebars = workspaceSidebarGrants;
    const sidebarGrants = await tx
      .select({ id: sidebars.id })
      .from(sidebars)
      .where(and(eq(sidebars.accountId, subject), eq(sidebars.orgId, orgId)))
      .orderBy(sidebars.id);
    await lockWorkspaceSidebarGrants(
      tx,
      sidebarGrants.map(row => row.id)
    );
    const endedSidebars = await tx
      .update(sidebars)
      .set({ endedAt: sql`now()` })
      .where(
        and(eq(sidebars.accountId, subject), eq(sidebars.orgId, orgId), isNull(sidebars.endedAt))
      )
      .returning({ id: sidebars.id });
    counts.endedSidebarGrants = endedSidebars.length;
    if (endedSidebars.length !== 0)
      await writeAuditEvents(
        tx,
        endedSidebars.map(row => systemAuditInput('ai.kilo.uts.grant.revoked', { grantId: row.id }))
      );
    // Sidebar retirement state lives in the durable tombstone table; write every removed
    // grant's tombstone in one set-based statement before the deferred feed phase so it
    // survives eviction of the live rows while keeping `ended_at` for in-flight Workers.
    await tx.execute(sql`
      INSERT INTO ${workspaceSidebarGrantRevocations} (id, parent_binding)
      SELECT id, parent_binding FROM ${sidebars}
      WHERE account_id = ${subject} AND org_id = ${orgId} AND ended_at IS NOT NULL
      ORDER BY id
      ON CONFLICT (id) DO NOTHING
    `);

    // Personal `kilo-cli` and `kilo-mobile` primary refresh grants and browser sessions can mint
    // org-scoped access tokens carrying their personal `sid` without binding the grant/session row
    // to `orgId`. Do not revoke those personal credentials (that would log the user out of
    // personal and other-org sessions); instead publish a `(subject, orgId)` `revoked_before`
    // cutoff in the deferred feed phase whenever any live personal credential could have minted an
    // unexpired token.
    const { rows: personalCreds } = await tx.execute<{ present: boolean }>(sql`
      SELECT (
        EXISTS (
          SELECT 1 FROM ${refreshGrants} AS g
          WHERE g.account_id = ${subject}
            AND g.org_id IS NULL
            AND g.parent_grant_id IS NULL
            AND g.client_id IN (${KILO_CLI_CLIENT_ID}, ${KILO_MOBILE_CLIENT_ID})
            AND g.status = 'active'
            AND g.idle_expires_at > ${grantFeedCutoff}
            AND g.expires_at > ${grantFeedCutoff}
        )
        OR EXISTS (
          SELECT 1 FROM ${browserSessions} AS bs
          WHERE bs.account_id = ${subject}
            AND bs.status = 'active'
            AND bs.idle_expires_at > ${grantFeedCutoff}
            AND bs.expires_at > ${grantFeedCutoff}
        )
      ) AS present
    `);
    needsOrgCutoff = personalCreds[0]?.present === true;
  }

  if (change === 'demoted') {
    // Role-gated durable grants do not survive a demotion: first-party, third-party and workflow
    // grants holding a scope only elevated roles may use, and every sandbox grant in the
    // organization. A refresh would drop to the live role; the tokens already issued would not.
    const g = refreshGrants;
    const orgGrants = await tx
      .select({ id: g.id, clientId: g.clientId, scopes: g.allowedScopes })
      .from(g)
      .where(and(eq(g.accountId, subject), eq(g.orgId, orgId), eq(g.status, 'active')));
    const elevatedGrants = new Map(
      orgGrants.filter(row => !memberMayHold(row.scopes)).map(row => [row.id, row.clientId])
    );
    if (elevatedGrants.size !== 0) {
      // Takes the parent-before-child locks, ends widget children and audits those children.
      const ended = await revokeFirstPartyGrants(
        tx,
        inArray(g.id, [...elevatedGrants.keys()]),
        reason,
        'credential',
        grantFeedIds
      );
      const grantAudits: Parameters<typeof writeAuditEvents>[1][number][] = [];
      for (const row of ended) {
        const clientId = elevatedGrants.get(row.id);
        if (!row.root || clientId === undefined) continue;
        grantAudits.push(
          systemAuditInput('ai.kilo.uts.grant.revoked', {
            grantId: row.id,
            clientId: await auditClientId(clientId),
            clientKind: 'first_party',
          })
        );
      }
      if (grantAudits.length !== 0) await writeAuditEvents(tx, grantAudits);
      counts.revokedGrants += grantAudits.length;
    }

    const f = thirdPartyGrantFamilies;
    const orgFamilies = await tx
      .select({ id: f.id, scopes: f.scopes, serviceAccountId: f.serviceAccountId })
      .from(f)
      .where(and(eq(f.accountId, subject), eq(f.orgId, orgId), eq(f.status, 'active')))
      .orderBy(f.id)
      .for('update');
    await endFamilies(
      orgFamilies
        .filter(row => row.serviceAccountId !== null || !memberMayHold(row.scopes))
        .map(row => row.id)
    );

    const w = workflowGrants;
    const demotedWorkflows = await tx
      .select({
        id: w.id,
        scopes: w.allowedScopes,
        principal: workSources.principal,
        kind: workSources.kind,
        parentGrantId: workSources.parentGrantId,
      })
      .from(w)
      .leftJoin(workSources, eq(workSources.grantId, w.id))
      .where(and(eq(w.accountId, subject), eq(w.orgId, orgId), eq(w.status, 'active')));
    const elevatedIds = demotedWorkflows
      .filter(
        ({ scopes, principal, kind, parentGrantId }) =>
          principal === 'webhook_bot' ||
          principal === 'security_actor' ||
          kind === 'root' ||
          parentGrantId != null ||
          !memberMayHold(scopes)
      )
      .map(row => row.id);
    const demotedIds: string[] = [];
    if (elevatedIds.length !== 0) {
      const endedWorkflows = await tx
        .update(w)
        .set({ status: 'revoked', revokedAt: sql`now()` })
        .where(and(inArray(w.id, elevatedIds), eq(w.accountId, subject), eq(w.status, 'active')))
        .returning({ id: w.id });
      demotedIds.push(...endedWorkflows.map(row => row.id));
    }
    const demotedAudits: Parameters<typeof writeAuditEvents>[1][number][] = [];
    for (let start = 0; start < demotedIds.length; start += 100) {
      demotedAudits.push(
        systemAuditInput('ai.kilo.uts.workflow_grant.revoked', {
          grantIds: demotedIds.slice(start, start + 100),
        })
      );
    }
    if (demotedAudits.length !== 0) await writeAuditEvents(tx, demotedAudits);
    counts.revokedWorkflowGrants = demotedIds.length;
    workflowFeedIds.push(...demotedIds);
  }

  counts.flaggedKeys = await flagBotKeys(tx, subject, environment, offboardReason, { orgId });
  const notified = await notifyAdmins(tx, {
    subject,
    orgId,
    notify,
    flaggedKeys: counts.flaggedKeys,
    stopsAt: botKeyStopsAt,
    oidcPolicyIds,
  });

  // Deferred revocation-feed writes: explicit entries first, then the statements whose triggers
  // publish entries for sandbox, worktree and bot-runtime retirements.
  const revocationsBranches: SQL[] = [];
  if (patIds.length !== 0)
    revocationsBranches.push(sql`
      SELECT 'pat'::uts.revocation_kind, id, ${credentialFeedExpiry}
      FROM unnest(${sql.param(patIds)}::text[]) AS ids(id)
    `);
  if (grantFeedIds.length !== 0)
    revocationsBranches.push(sql`
      SELECT 'grant'::uts.revocation_kind, id, ${grantFeedExpiry}
      FROM unnest(${sql.param(grantFeedIds)}::text[]) AS ids(id)
    `);
  if (workflowFeedIds.length !== 0)
    revocationsBranches.push(sql`
      SELECT 'workflow_grant'::uts.revocation_kind, id, ${grantFeedExpiry}
      FROM unnest(${sql.param(workflowFeedIds)}::text[]) AS ids(id)
    `);
  if (runtimeLeaseIds.length !== 0)
    revocationsBranches.push(sql`
      SELECT 'runtime_lease'::uts.revocation_kind, id, ${grantFeedExpiry}
      FROM unnest(${sql.param(runtimeLeaseIds)}::text[]) AS ids(id)
    `);
  if (revocationsBranches.length !== 0)
    await tx.execute(sql`
      INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      ${sql.join(revocationsBranches, sql` UNION ALL `)}
      ON CONFLICT (kind, subject_id) DO NOTHING
    `);
  if (needsOrgCutoff) {
    const orgRevocationId = await orgMembershipRevocationKey(subject, orgId);
    await tx.execute(sql`
      INSERT INTO ${revocations} (kind, subject_id, revoked_before, feed_expires_at)
      VALUES ('subject', ${orgRevocationId}, clock_timestamp(), ${grantFeedExpiry})
      ON CONFLICT (kind, subject_id) DO UPDATE SET
        revoked_before = CASE WHEN ${revocations.revokedAt} = now() THEN ${revocations.revokedBefore}
          ELSE greatest(${revocations.revokedBefore}, excluded.revoked_before) END,
        revoked_at = now(),
        feed_expires_at = greatest(${revocations.feedExpiresAt}, excluded.feed_expires_at)
    `);
  }
  if (thirdPartyFeedIds.length !== 0) {
    await recordThirdPartyFamilyRevocations(tx, thirdPartyFeedIds);
    await enqueueBackchannelLogoutsForFamilies(tx, thirdPartyFeedIds);
  }
  if (revokedServiceAccount !== null) {
    await writeServiceAccountRevocations(tx, revokedServiceAccount);
  }

  if (change === 'removed') {
    // Worktree runtime grants retire through their tombstone table in one set-based statement;
    // its trigger publishes the feed entry without moving the JSONB binding through the Worker.
    const worktrees = worktreeRuntimeGrants;
    const { rows: retiredWorktrees } = await tx.execute<{ id: string }>(sql`
      INSERT INTO ${worktreeRuntimeGrantRevocations} (id, binding)
      SELECT id, binding FROM ${worktrees}
      WHERE account_id = ${subject} AND org_id = ${orgId}
      ON CONFLICT DO NOTHING
      RETURNING id
    `);
    counts.retiredWorktreeGrants = retiredWorktrees.length;

    // Security-auto-analysis delegations name the removed user as the automation
    // source subject while their parent grant belongs to the authorizer: revoke by
    // source subject + organization (the retirement trigger publishes the feed entry).
    // The explicit non-null predicate matches the partial expression index.
    const bots = botRuntimeDelegations;
    const revokedBots = await tx
      .update(bots)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          isNull(bots.revokedAt),
          isNotNull(bots.automationSource),
          sql`${bots.automationSource} ->> 'subject' = ${subject}`,
          sql`${bots.automationSource} ->> 'organizationId' = ${orgId}`
        )
      )
      .returning({ id: bots.id });
    counts.revokedBotRuntimeDelegations = revokedBots.length;
  }

  // The `sandbox_grants_feed_end` trigger publishes each ended grant.
  const s = sandboxGrants;
  const sandboxes = await tx
    .update(s)
    .set({ status: 'ended', endedAt: sql`now()` })
    .where(and(eq(s.accountId, subject), eq(s.orgId, orgId), eq(s.status, 'active')))
    .returning({ id: s.id });
  counts.endedSandboxGrants = sandboxes.length;
  if (sandboxes.length !== 0)
    await writeAuditEvents(
      tx,
      sandboxes.map(row => systemAuditInput('ai.kilo.uts.grant.revoked', { grantId: row.id }))
    );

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
      activeOidcPolicies: oidcPolicyIds.length,
      notified,
    },
  });
  const feedEntries = await feedEntriesOfTransaction(tx);
  await recordOperation(tx, operationId, operation, subject, version, feedEntries, {
    ref,
    recoveryRequired: false,
  });
  const changed = needsOrgCutoff || Object.values(counts).some(count => count !== 0);
  return settleSyncResult(
    tx,
    { subject, operationId, effectKind, effect },
    { outcome: changed ? 'applied' : 'already_applied', feedEntries }
  );
}
