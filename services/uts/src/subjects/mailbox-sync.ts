import { and, eq, ne, or, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  authorityHoldEffects,
  authorizationCodes,
  browserSessions,
  deviceCodes,
  deviceSessions,
  pendingMailboxMoves,
  refreshGrants,
  revocations,
  sandboxGrants,
  signInMethods,
  subjectOperations,
  subjectTombstones,
  thirdPartyGrantFamilies,
  unconfirmedMailboxReceipts,
  workflowGrants,
} from '../db/schema';
import { type FeedMode, endGrant } from '../grants/end';
import { feedEntriesOfTransaction } from '../revocation/store';
import { grantFeedExpiry, type FeedEntry } from '../revocation/entries';
import { lockSsoDomain, lockSubject } from './authority-locks';
import {
  containCredentialRecovery,
  lockMailboxes,
  mailboxDomain,
  remainingMethods,
  type SsoRequirement,
  type UnmirroredWorkos,
} from './credential-authority';
import {
  authorityEffectDigest,
  beginAuthorityEffect,
  rejectAuthorityEffect,
  restoreHeldAccount,
  settleAuthorityEffect,
} from './held-effects';
import { recordOperation, repeatedOperation } from './operation-receipts';
import {
  consumeSignInEmailCodesForAddresses,
  revokeEmailCredentials,
  revokePats,
} from './revoke-store';
import type { EmailSyncInput, SyncRow } from './store';

const operation = 'email_sync';
const emailTaken = { outcome: 'retry_later', error: 'email_taken' } as const;
const recoveryError = 'credential_recovery_required';
const a = accounts;
const m = signInMethods;
const p = pendingMailboxMoves;
const t = subjectTombstones;
const ops = subjectOperations;
const receipts = unconfirmedMailboxReceipts;
const now = sql`now()`;
const emailAmr = sql`ARRAY['email_link', 'email_code']::uts.auth_method[]`;
const revoked = { status: sql`'revoked'`, revokedAt: now, revokeReason: sql`'scim_mailbox_move'` };

type Settled = Exclude<SyncRow, { outcome: 'retry_later' }>;

async function revokeMailboxAccess(
  tx: UtsDb,
  subject: string,
  environment: string,
  feedMode: FeedMode,
  includeServerMigrated = false
) {
  const b = browserSessions;
  const browser = await tx
    .update(b)
    .set(revoked)
    .where(and(eq(b.accountId, subject), eq(b.status, 'active'), sql`${b.amr} && ${emailAmr}`));
  const g = refreshGrants;
  const d = deviceSessions;
  const grants = await tx
    .select({ id: g.id })
    .from(g)
    .innerJoin(d, eq(d.id, g.deviceSessionId))
    .where(and(eq(g.accountId, subject), eq(g.status, 'active'), sql`${d.amr} && ${emailAmr}`))
    .orderBy(sql`${g.parentGrantId} NULLS FIRST`, g.id);
  let endedEmailDeviceGrants = 0;
  for (const { id } of grants)
    if ((await endGrant(tx, 'first_party', id, 'scim_mailbox_move', feedMode)) !== null)
      endedEmailDeviceGrants++;
  await tx
    .update(d)
    .set(revoked)
    .where(and(eq(d.accountId, subject), eq(d.status, 'active'), sql`${d.amr} && ${emailAmr}`));
  const f = thirdPartyGrantFamilies;
  const families = await tx
    .select({ id: f.id })
    .from(f)
    .where(and(eq(f.accountId, subject), eq(f.status, 'active'), sql`${f.amr} && ${emailAmr}`));
  let endedEmailThirdPartyFamilies = 0;
  for (const { id } of families)
    if ((await endGrant(tx, 'third_party', id, 'scim_mailbox_move', feedMode)) !== null)
      endedEmailThirdPartyFamilies++;
  const dc = deviceCodes;
  const codes = await tx
    .update(dc)
    .set({
      status: 'denied',
      deniedAt: now,
      approvedAt: null,
      gatePassId: null,
      authTime: null,
      amr: null,
      selectedSsoConnection: null,
      selectedSsoOrganization: null,
      selectedSsoActivation: null,
    })
    .where(
      and(eq(dc.accountId, subject), eq(dc.status, 'approved'), sql`${dc.amr} && ${emailAmr}`)
    );
  const ac = authorizationCodes;
  const auth = await tx
    .delete(ac)
    .where(and(eq(ac.accountId, subject), eq(ac.status, 'issued'), sql`${ac.amr} && ${emailAmr}`));
  return {
    endedEmailSessions: browser.rowCount,
    endedEmailDeviceGrants,
    endedEmailThirdPartyFamilies,
    deniedEmailDeviceCodes: codes.rowCount,
    removedEmailAuthorizationCodes: auth.rowCount,
    ...(await revokeDerivedEmailAccess(tx, subject, environment, includeServerMigrated)),
  };
}

async function revokeDerivedEmailAccess(
  tx: UtsDb,
  subject: string,
  environment: string,
  includeServerMigrated = false
) {
  const credentials = await revokeEmailCredentials(tx, subject, environment);
  // Browser-created workflow grants have no durable session binding. End all of them, but
  // keep server-migrated grants, which never derive from a mailbox session — except on a move
  // into an SSO-required domain, where no pre-SSO authorization carries over at all.
  const workflows = await tx
    .update(workflowGrants)
    .set({ status: 'revoked', revokedAt: now })
    .where(
      and(
        eq(workflowGrants.accountId, subject),
        eq(workflowGrants.status, 'active'),
        includeServerMigrated ? undefined : eq(workflowGrants.serverMigration, false)
      )
    )
    .returning({ id: workflowGrants.id });
  if (workflows.length !== 0)
    await tx.execute(sql`
      INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'workflow_grant', id, ${grantFeedExpiry}
      FROM unnest(${sql.param(workflows.map(row => row.id))}::text[]) AS ids(id)
      ON CONFLICT (kind, subject_id) DO NOTHING
    `);
  for (const { id } of workflows) {
    await writeAuditEvent(tx, {
      environment,
      accountId: subject,
      type: 'ai.kilo.uts.workflow_grant.revoked',
      classUid: 3002,
      activityId: 2,
      outcome: 'success',
      actor: { kind: 'system', id: 'uts' },
      attributes: { grantId: id, reason: 'scim_mailbox_move' },
    });
  }
  // A sandbox grant has no session binding either: end every active one, as a revocation does.
  const sandboxes = await tx
    .update(sandboxGrants)
    .set({ status: 'ended', endedAt: now })
    .where(and(eq(sandboxGrants.accountId, subject), eq(sandboxGrants.status, 'active')));
  return {
    ...credentials,
    endedWorkflowGrants: workflows.length,
    endedSandboxGrants: sandboxes.rowCount ?? 0,
  };
}

async function revokeNonSsoMailboxAccess(
  tx: UtsDb,
  subject: string,
  environment: string,
  feedMode: FeedMode,
  workosOrganizationId: string | null
) {
  const ssoAmr = sql`ARRAY['sso']::uts.auth_method[]`;
  // Only an SSO proof of the requiring WorkOS organization survives: a foreign employer's SSO
  // session is not this domain's SSO. With no requiring organization known (a misconfigured
  // required policy) no proof can match, so every session ends.
  const notRequiredSso = (
    amr:
      | typeof browserSessions.amr
      | typeof deviceSessions.amr
      | typeof thirdPartyGrantFamilies.amr,
    ssoOrganizationId:
      | typeof browserSessions.ssoOrganizationId
      | typeof deviceSessions.ssoOrganizationId
      | typeof thirdPartyGrantFamilies.ssoOrganizationId
  ) =>
    or(
      sql`not (${amr} @> ${ssoAmr})`,
      workosOrganizationId === null
        ? sql`true`
        : sql`${ssoOrganizationId} IS DISTINCT FROM ${workosOrganizationId}`
    );
  const b = browserSessions;
  const sessions = await tx
    .update(b)
    .set(revoked)
    .where(
      and(
        eq(b.accountId, subject),
        eq(b.status, 'active'),
        notRequiredSso(b.amr, b.ssoOrganizationId)
      )
    );
  const g = refreshGrants;
  const d = deviceSessions;
  const grants = await tx
    .select({ id: g.id })
    .from(g)
    .innerJoin(d, eq(d.id, g.deviceSessionId))
    .where(
      and(
        eq(g.accountId, subject),
        eq(g.status, 'active'),
        notRequiredSso(d.amr, d.ssoOrganizationId)
      )
    )
    .orderBy(sql`${g.parentGrantId} NULLS FIRST`, g.id);
  let endedGrants = 0;
  for (const { id } of grants)
    if ((await endGrant(tx, 'first_party', id, 'scim_mailbox_move', feedMode)) !== null)
      endedGrants++;
  await tx
    .update(d)
    .set(revoked)
    .where(
      and(
        eq(d.accountId, subject),
        eq(d.status, 'active'),
        notRequiredSso(d.amr, d.ssoOrganizationId)
      )
    );
  const f = thirdPartyGrantFamilies;
  const families = await tx
    .select({ id: f.id })
    .from(f)
    .where(
      and(
        eq(f.accountId, subject),
        eq(f.status, 'active'),
        notRequiredSso(f.amr, f.ssoOrganizationId)
      )
    );
  let endedFamilies = 0;
  for (const { id } of families)
    if ((await endGrant(tx, 'third_party', id, 'scim_mailbox_move', feedMode)) !== null)
      endedFamilies++;
  // Pending non-SSO authorization and device codes carry no requiring-org proof either: the
  // email-amr sweep above only reaches codes the old mailbox itself proved.
  const dc = deviceCodes;
  const codes = await tx
    .update(dc)
    .set({
      status: 'denied',
      deniedAt: now,
      approvedAt: null,
      gatePassId: null,
      authTime: null,
      amr: null,
      selectedSsoConnection: null,
      selectedSsoOrganization: null,
      selectedSsoActivation: null,
    })
    .where(
      and(
        eq(dc.accountId, subject),
        eq(dc.status, 'approved'),
        or(
          sql`not (${dc.amr} @> ${ssoAmr})`,
          workosOrganizationId === null
            ? sql`true`
            : sql`${dc.selectedSsoOrganization} IS DISTINCT FROM ${workosOrganizationId}`
        )
      )
    );
  const ac = authorizationCodes;
  const auth = await tx
    .delete(ac)
    .where(
      and(
        eq(ac.accountId, subject),
        eq(ac.status, 'issued'),
        or(
          sql`not (${ac.amr} @> ${ssoAmr})`,
          workosOrganizationId === null
            ? sql`true`
            : sql`${ac.selectedSsoOrganization} IS DISTINCT FROM ${workosOrganizationId}`
        )
      )
    );
  return {
    endedNonSsoSessions: sessions.rowCount ?? 0,
    endedNonSsoGrants: endedGrants,
    endedNonSsoFamilies: endedFamilies,
    deniedNonSsoDeviceCodes: codes.rowCount ?? 0,
    removedNonSsoAuthorizationCodes: auth.rowCount ?? 0,
    revokedNonSsoPats: await revokePats(tx, subject, 'scim_mailbox_move', environment),
  };
}

function auditEmail(
  tx: UtsDb,
  input: EmailSyncInput,
  type: string,
  attributes: Record<string, unknown>,
  session = false
) {
  return writeAuditEvent(tx, {
    environment: input.environment,
    accountId: input.subject,
    actor: { kind: 'workload', id: input.workload },
    type: `ai.kilo.uts.${type}`,
    outcome: 'success',
    classUid: session ? 3002 : 3001,
    activityId: session ? 2 : 99,
    attributes: { operationId: input.operationId, ...attributes },
  });
}

async function settleEmailRemoval(
  tx: UtsDb,
  input: EmailSyncInput,
  required: SsoRequirement,
  unmirrored: UnmirroredWorkos,
  feedMode: FeedMode
) {
  const { subject, primaryEmail } = input;
  const recoveryRequired = !(
    await remainingMethods(tx, subject, primaryEmail, required, unmirrored)
  ).usable;
  let counts;
  if (recoveryRequired) {
    await containCredentialRecovery(tx, subject, 'scim_mailbox_move', input.environment, feedMode);
  } else {
    counts = await revokeMailboxAccess(
      tx,
      subject,
      input.environment,
      feedMode,
      required.kind === 'required'
    );
    if (required.kind === 'required') {
      // The mailbox moved into an SSO-required domain: pre-existing non-SSO sessions,
      // grants and PATs do not carry over, even where a WorkOS method keeps the account
      // usable. Only sessions that proved the requiring organization's SSO stay.
      counts = {
        ...counts,
        ...(await revokeNonSsoMailboxAccess(
          tx,
          subject,
          input.environment,
          feedMode,
          required.workosOrganizationId
        )),
      };
    }
  }
  const feedEntries = await feedEntriesOfTransaction(tx);
  await auditEmail(
    tx,
    input,
    'primary_email.sessions_revoked',
    { ...counts, recoveryRequired },
    true
  );
  return { feedEntries, recoveryRequired };
}

function settledMailbox(
  outcome: Settled['outcome'],
  feedEntries: FeedEntry[],
  unconfirmed: boolean,
  action: string | null | undefined
): Settled {
  const move = unconfirmed ? { mailboxMove: 'unconfirmed' as const } : {};
  return outcome === 'refused'
    ? {
        outcome,
        error: recoveryError,
        feedEntries,
        ...move,
        ...(action === 'assisted_recovery' ? { mailboxAction: action } : {}),
      }
    : {
        outcome,
        feedEntries,
        ...move,
        ...(action === 'confirm_with_existing_method' ? { mailboxAction: action } : {}),
      };
}

export async function syncPrimaryEmail(
  tx: UtsDb,
  request: EmailSyncInput,
  required: SsoRequirement = { kind: 'not_required' },
  unmirrored: UnmirroredWorkos = new Map(),
  feedMode: FeedMode = 'credential'
): Promise<SyncRow> {
  const { subject, primaryEmail: email, actor, sourceVersion: version, workload } = request;
  const operationId = request.operationId.toLowerCase();
  const input = { ...request, operationId };
  const unconfirmed = request.move === 'unconfirmed';
  // Web sync never rewrites a UTS-native account's mailbox, confirmed or unconfirmed.
  if (workload === 'web' && subject.startsWith('uts_')) rejectAuthorityEffect('22023');
  if (unconfirmed && workload !== 'web') rejectAuthorityEffect('22023');
  const body = {
    operation_id: operationId,
    subject,
    primary_email: email,
    actor,
    source_version: version,
    ...(unconfirmed ? { move: { kind: 'unconfirmed' } } : {}),
  };
  await lockSubject(tx, subject);
  const digest = authorityEffectDigest('email', body);
  if (unconfirmed) {
    const [receipt] = await tx
      .select({
        subject: receipts.subject,
        outcome: receipts.outcome,
        action: receipts.mailboxAction,
        exact: sql<boolean>`${receipts.effectDigest} = ${digest}`,
      })
      .from(receipts)
      .where(eq(receipts.operationId, operationId));
    if (receipt) {
      if (receipt.subject !== subject || !receipt.exact) rejectAuthorityEffect('22023');
      let entries = (await repeatedOperation(tx, operationId, operation, subject, version)) ?? [];
      if (entries.some(entry => entry.kind === 'blocked_account')) {
        const [current] = await tx.select({ status: a.status }).from(a).where(eq(a.id, subject));
        if (current?.status === 'active') {
          entries = entries.filter(entry => entry.kind !== 'blocked_account');
        }
      }
      switch (receipt.outcome) {
        case 'applied':
        case 'already_applied':
          return settledMailbox('already_applied', entries, true, receipt.action);
        case 'no_subject':
        case 'refused':
          return settledMailbox(receipt.outcome, entries, true, receipt.action);
        default:
          throw new Error('Invalid mailbox receipt outcome');
      }
    }
  }
  const effect = await beginAuthorityEffect(tx, {
    operationId,
    subject,
    workload,
    kind: 'email',
    body,
  });
  if (effect.kind === 'replay')
    return settledMailbox(effect.outcome, effect.feedEntries, unconfirmed, effect.mailboxAction);
  const repeated = await repeatedOperation(tx, operationId, operation, subject, version);
  if (repeated !== null && unconfirmed) rejectAuthorityEffect('22023');
  let result: Settled;
  if (repeated !== null) {
    const [receipt] = await tx
      .select({ recovery: ops.credentialRecoveryRequired })
      .from(ops)
      .where(eq(ops.operationId, operationId));
    let feedEntries = repeated;
    if (repeated.some(entry => entry.kind === 'blocked_account')) {
      const [current] = await tx.select({ status: a.status }).from(a).where(eq(a.id, subject));
      if (current?.status === 'active') {
        feedEntries = repeated.filter(entry => entry.kind !== 'blocked_account');
      }
    }
    result = settledMailbox(
      receipt.recovery ? 'refused' : 'already_applied',
      feedEntries,
      false,
      null
    );
  } else {
    const [initial] = await tx.select({ email: a.primaryEmail }).from(a).where(eq(a.id, subject));
    // Unknown-method sign-in takes the address before it can touch the account row. Confirmed
    // moves take the same shared domain lock — after the subject lock above, before the
    // mailbox locks — so the required policy read before the transaction cannot race an
    // enforcement flip that takes the exclusive domain lock.
    await lockSsoDomain(tx, mailboxDomain(email), 'shared');
    await lockMailboxes(tx, initial?.email, email);
    const [reserved] = await tx
      .select({ subject: p.subject })
      .from(p)
      .where(and(eq(p.primaryEmail, email), ne(p.subject, subject)))
      .limit(1);
    if (reserved) return emailTaken;
    if (effect.kind === 'held') await restoreHeldAccount(tx, subject, effect.intentId);
    const applied = await syncMailboxRows(tx, input, unconfirmed, required, unmirrored, feedMode);
    if (applied.outcome === 'retry_later') {
      if (effect.kind === 'held')
        await settleAuthorityEffect(tx, {
          subject,
          operationId,
          effectKind: 'email',
          hold: effect,
          result: { outcome: applied.outcome, feedEntries: [] },
        });
      return applied;
    }
    result = applied;
  }
  if (effect.kind === 'held')
    await settleAuthorityEffect(tx, {
      subject,
      operationId,
      effectKind: 'email',
      hold: effect,
      result,
    });
  return result;
}

async function syncMailboxRows(
  tx: UtsDb,
  input: EmailSyncInput,
  unconfirmed: boolean,
  required: SsoRequirement,
  unmirrored: UnmirroredWorkos,
  feedMode: FeedMode
): Promise<SyncRow> {
  const { subject, primaryEmail: email, sourceVersion: version, operationId, actor } = input;
  const versionString = String(version);
  const before = BigInt(version);
  const target = eq(a.id, subject);
  const [account] = await tx
    .select({
      email: a.primaryEmail,
      // A mirror snapshot also orders mailbox effects, without writing an email operation.
      version: sql<string>`greatest(${a.emailVersion}, ${a.credentialImportVersion})`,
    })
    .from(a)
    .where(target)
    .for('update');
  const [pending] = await tx
    .select({ version: p.sourceVersion })
    .from(p)
    .where(eq(p.subject, subject));
  const facts = account
    ? []
    : await tx
        .select({ operation: t.operation, reason: t.reason, version: t.sourceVersion })
        .from(t)
        .where(eq(t.subject, subject));
  const deleted = facts.some(fact => fact.reason === 'account_deleted');
  const staleAbsent =
    !deleted && facts.some(fact => fact.operation === operation && BigInt(fact.version) > before);
  if (
    unconfirmed &&
    ((account && BigInt(account.version) > before) ||
      (pending && BigInt(pending.version) >= before) ||
      staleAbsent)
  ) {
    await recordOperation(tx, operationId, operation, subject, version, []);
    if (!deleted) await recordMailboxReceipt(tx, input, 'already_applied', null);
    return { outcome: 'already_applied', feedEntries: [], mailboxMove: 'unconfirmed' };
  }
  const changed =
    account !== undefined && account.email !== email && BigInt(account.version) <= before;
  if (changed || unconfirmed) {
    const [held] = await tx
      .select({ subject: a.id })
      .from(a)
      .where(and(eq(a.primaryEmail, email), ne(a.id, subject)));
    const [method] = await tx
      .select({ subject: m.accountId })
      .from(m)
      .where(and(eq(m.provider, 'email'), eq(m.providerSubject, email), ne(m.accountId, subject)));
    if (held || method) return emailTaken;
  }
  let feedEntries: FeedEntry[] = [];
  let settled = false;
  let outcome: Settled['outcome'] = changed
    ? 'applied'
    : account
      ? 'already_applied'
      : 'no_subject';
  if (!account && !deleted) {
    await tx.execute(sql`
      INSERT INTO ${t} (subject, operation, source_version, operation_id)
      VALUES (${subject}, ${operation}, ${version}, ${operationId})
    `);
    await auditEmail(tx, input, 'subject.tombstoned', {
      operation,
      requestedBy: actor,
      sourceVersion: version,
    });
  } else if (changed) {
    // Consume the old address's pending sign-in codes/links before releasing it, on every
    // settlement path (including recovery, which otherwise skips code consumption): a code
    // minted for the old address must not redeem into whoever holds it next.
    await consumeSignInEmailCodesForAddresses(tx, [account.email]);
    await tx
      .update(a)
      .set({ primaryEmail: email, emailVersion: versionString, updatedAt: now })
      .where(target);
    const removed = await tx
      .delete(m)
      .where(and(eq(m.accountId, subject), eq(m.provider, 'email'), ne(m.providerSubject, email)));
    await auditEmail(tx, input, 'primary_email.synced', {
      requestedBy: actor,
      sourceVersion: version,
      removedEmailMethods: removed.rowCount,
    });
    // A move into an SSO-required domain settles even when no email method row was deleted
    // (a Google/passkey/WorkOS-only account): its non-SSO access still must not carry over,
    // and the remaining-methods quarantine check still must run.
    if (removed.rowCount !== 0 || required.kind === 'required') {
      const settlement = await settleEmailRemoval(tx, input, required, unmirrored, feedMode);
      settled = true;
      feedEntries = settlement.feedEntries;
      if (settlement.recoveryRequired) outcome = 'refused';
    }
  } else if (account && BigInt(account.version) < before) {
    await tx.update(a).set({ emailVersion: versionString }).where(target);
  }
  let mailboxAction: 'assisted_recovery' | 'confirm_with_existing_method' | null = null;
  if (unconfirmed) {
    if (account) {
      const removed = await tx
        .delete(m)
        .where(
          and(eq(m.accountId, subject), eq(m.provider, 'email'), eq(m.providerSubject, email))
        );
      if (outcome !== 'refused' && !settled) {
        // If neither an old nor destination email method was removed, still verify a usable
        // method. A required-domain move settles here too when the changed branch did not.
        const unusable =
          removed.rowCount === 0 &&
          required.kind !== 'required' &&
          !(await remainingMethods(tx, subject, email, required, unmirrored)).usable;
        if (unusable || removed.rowCount !== 0 || required.kind === 'required') {
          const settlement = await settleEmailRemoval(tx, input, required, unmirrored, feedMode);
          feedEntries = settlement.feedEntries;
          if (settlement.recoveryRequired) outcome = 'refused';
        }
      }
      mailboxAction = outcome === 'refused' ? 'assisted_recovery' : 'confirm_with_existing_method';
    }
    if (!deleted) {
      await auditEmail(tx, input, 'primary_email.reservation_requested', {
        requestedBy: actor,
        sourceVersion: version,
      });
      await tx.execute(sql`
        INSERT INTO ${p} (subject, primary_email, source_version) VALUES (${subject}, ${email}, ${version})
        ON CONFLICT (subject) DO UPDATE SET primary_email = excluded.primary_email, source_version = excluded.source_version
        WHERE ${p.sourceVersion} < excluded.source_version
      `);
    }
  } else if (
    pending &&
    (outcome === 'applied' ||
      (outcome === 'no_subject' &&
        !deleted &&
        !facts.some(fact => fact.operation === operation && BigInt(fact.version) >= before)))
  ) {
    await tx
      .delete(p)
      .where(
        and(
          eq(p.subject, subject),
          sql`${p.sourceVersion} < ${version}::bigint`,
          account ? eq(p.primaryEmail, account.email) : ne(p.primaryEmail, email)
        )
      );
  }
  await recordOperation(tx, operationId, operation, subject, version, feedEntries, {
    recoveryRequired: outcome === 'refused',
  });
  if (unconfirmed && !deleted) await recordMailboxReceipt(tx, input, outcome, mailboxAction);
  return settledMailbox(outcome, feedEntries, unconfirmed, mailboxAction);
}

async function recordMailboxReceipt(
  tx: UtsDb,
  input: EmailSyncInput,
  outcome: Settled['outcome'],
  action: string | null
) {
  const { subject, primaryEmail, actor, operationId, sourceVersion } = input;
  const digest = authorityEffectDigest('email', {
    operation_id: operationId,
    subject,
    primary_email: primaryEmail,
    actor,
    source_version: sourceVersion,
    move: { kind: 'unconfirmed' },
  });
  await tx.execute(sql`
    INSERT INTO ${receipts} (operation_id, subject, effect_digest, outcome, mailbox_action, expires_at)
    SELECT ${operationId}::uuid, ${subject}::text, ${digest}, ${outcome}::text, ${action}::text, ${ops.expiresAt}
    FROM ${ops} WHERE ${ops.operationId} = ${operationId}
      AND NOT EXISTS (SELECT 1 FROM ${authorityHoldEffects} WHERE operation_id = ${operationId})
  `);
}
