import {
  UTS_AUTHORITY_KIND_EMAIL,
  UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
} from '@kilocode/uts-contracts';
import { and, eq, ne, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { writeAuditEvent, writeAuditEvents } from '../audit/write';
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
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  unconfirmedMailboxReceipts,
  workflowGrants,
} from '../db/schema';
import { type FeedMode, revokeFirstPartyGrants, revokeThirdPartyFamilies } from '../grants/end';
import { feedEntriesOfTransaction } from '../revocation/store';
import { grantFeedExpiry, type FeedEntry } from '../revocation/entries';
import { lockSsoDomain, lockSubject } from './authority-locks';
import {
  containCredentialRecovery,
  lockMailboxes,
  mailboxConflicts,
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
import { emailAmr, hasEmailAmr } from './email-amr';
import { recordOperation, repeatedOperation, replayFeedEntries } from './operation-receipts';
import {
  consumeSignInEmailCodesForAddresses,
  emailProvenPass,
  endRuntimeLeases,
  flagBotKeys,
  revokeCiTrustPolicies,
  revokeEmailCredentials,
  revokePats,
  revokeThirdPartyConsents,
} from './revoke-store';
import type { EmailSyncInput, SyncRow } from './store';

const operation = 'email_sync';
const emailTaken = { outcome: 'retry_later', error: 'email_taken' } as const;
const recoveryError = UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED;
const a = accounts;
const m = signInMethods;
const p = pendingMailboxMoves;
const t = subjectTombstones;
const ops = subjectOperations;
const receipts = unconfirmedMailboxReceipts;
const now = sql`now()`;
const revoked = { status: sql`'revoked'`, revokedAt: now, revokeReason: sql`'scim_mailbox_move'` };

type Settled = Exclude<SyncRow, { outcome: 'retry_later' }>;

export async function revokeMailboxAccess(
  tx: UtsDb,
  subject: string,
  environment: string,
  feedMode: FeedMode,
  workosOrganizationId: string | null = null,
  includesNonSso = false
) {
  const ssoAmr = sql`ARRAY['sso']::uts.auth_method[]`;
  // Only an SSO proof of the requiring WorkOS organization survives: a foreign employer's SSO
  // session is not this domain's SSO. With no requiring organization known (a misconfigured
  // required policy) no proof can match, so every session ends.
  const notRequiredSso = (amr: SQLWrapper, ssoOrganizationId: SQLWrapper): SQL =>
    or(
      sql`not (${amr} @> ${ssoAmr})`,
      workosOrganizationId === null
        ? sql`true`
        : sql`${ssoOrganizationId} IS DISTINCT FROM ${workosOrganizationId}`
    ) as SQL;
  const match = (amr: SQLWrapper, ssoOrganizationId: SQLWrapper): SQL => {
    const email = sql`${amr} && ${emailAmr}`;
    return includesNonSso ? (or(email, notRequiredSso(amr, ssoOrganizationId)) as SQL) : email;
  };

  // Non-feed writes run before the first uts.revocations write so the feed-metadata row lock is
  // held across fewer statements.
  const { rows: deviceCodeRows } = await tx.execute<{ email_match: boolean }>(sql`
    WITH matched AS (
      SELECT code.id, (code.amr && ${emailAmr}) AS email_match
      FROM ${deviceCodes} AS code
      WHERE code.account_id = ${subject}
        AND code.status = 'approved'
        AND (${match(sql.raw('code.amr'), sql.raw('code.selected_sso_organization'))})
      FOR UPDATE
    )
    UPDATE ${deviceCodes} AS code
    SET status = 'denied', denied_at = now(), approved_at = NULL, gate_pass_id = NULL,
        auth_time = NULL, amr = NULL, selected_sso_connection = NULL,
        selected_sso_organization = NULL, selected_sso_activation = NULL
    FROM matched
    WHERE code.id = matched.id
    RETURNING matched.email_match
  `);
  const { rows: authorizationCodeRows } = await tx.execute<{ email_match: boolean }>(sql`
    DELETE FROM ${authorizationCodes} AS code
    WHERE code.account_id = ${subject}
      AND code.status = 'issued'
      AND (${match(sql.raw('code.amr'), sql.raw('code.selected_sso_organization'))})
    RETURNING (code.amr && ${emailAmr}) AS email_match
  `);
  // Lock runtime lease rows before the first revocation write: a concurrent lease revocation
  // locks its lease row and then writes its `runtime_lease` feed entry, so acquiring the
  // feed-metadata lock first would invert the lock order. Defer that feed entry to the insert
  // before the sandbox update below.
  const runtimeLeaseIds: string[] = [];
  const endedRuntimeLeases = await endRuntimeLeases(tx, subject, runtimeLeaseIds);
  const b = browserSessions;
  const browser = await tx
    .update(b)
    .set(revoked)
    .where(and(eq(b.accountId, subject), eq(b.status, 'active'), match(b.amr, b.ssoOrganizationId)))
    .returning({ email: sql<boolean>`${b.amr} && ${emailAmr}` });

  const g = refreshGrants;
  const grantMatches = and(
    eq(g.accountId, subject),
    sql`EXISTS (
      SELECT 1 FROM ${deviceSessions} AS session
      WHERE session.id = ${g.deviceSessionId}
        AND (${match(sql.raw('session.amr'), sql.raw('session.sso_organization_id'))})
    )`
  ) as SQL;
  const grants = await revokeFirstPartyGrants(tx, grantMatches, 'scim_mailbox_move', feedMode);
  const rootGrants = grants.filter(grant => grant.root);

  const d = deviceSessions;
  await tx
    .update(d)
    .set(revoked)
    .where(
      and(eq(d.accountId, subject), eq(d.status, 'active'), match(d.amr, d.ssoOrganizationId))
    );

  const f = thirdPartyGrantFamilies;
  // Families tied to an active email-proven consent are revoked by revokeEmailCredentials below
  // with the default credential feed mode, as before the union sweep; keep them out of the
  // non-SSO branch so the count and feed publication stay unchanged.
  const familyMatch = includesNonSso
    ? or(
        sql`${f.amr} && ${emailAmr}`,
        and(
          notRequiredSso(f.amr, f.ssoOrganizationId),
          sql`NOT EXISTS (
            SELECT 1 FROM ${thirdPartyConsents} AS consent
            WHERE consent.id = ${f.consentId}
              AND consent.account_id = ${subject}
              AND consent.status = 'active'
              AND (${emailProvenPass(sql.raw('consent.gate_pass_id'))})
          )`
        )
      )
    : sql`${f.amr} && ${emailAmr}`;
  const families = await revokeThirdPartyFamilies(
    tx,
    and(eq(f.accountId, subject), familyMatch) as SQL,
    'scim_mailbox_move',
    feedMode
  );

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
        includesNonSso ? undefined : eq(workflowGrants.serverMigration, false)
      )
    )
    .returning({ id: workflowGrants.id });
  if (workflows.length !== 0) {
    await tx.execute(sql`
      INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'workflow_grant', id, ${grantFeedExpiry}
      FROM unnest(${sql.param(workflows.map(row => row.id))}::text[]) AS ids(id)
      ON CONFLICT (kind, subject_id) DO NOTHING
    `);
    await writeAuditEvents(
      tx,
      workflows.map(({ id }) => ({
        environment,
        accountId: subject,
        type: 'ai.kilo.uts.workflow_grant.revoked',
        classUid: 3002,
        activityId: 2,
        outcome: 'success',
        actor: { kind: 'system' as const, id: 'uts' },
        attributes: { grantId: id, reason: 'scim_mailbox_move' },
      }))
    );
  }
  const revokedNonSsoPats = includesNonSso
    ? await revokePats(tx, subject, 'scim_mailbox_move', environment)
    : 0;
  // Pre-SSO non-email credentials and consents would otherwise survive the move into an
  // SSO-required domain, so sweep everything revokeEmailCredentials' proof filter skipped,
  // except consents approved through the requiring organization's SSO session.
  const flaggedNonSsoBotKeys = includesNonSso
    ? await flagBotKeys(tx, subject, environment, 'scim_mailbox_move')
    : 0;
  const revokedNonSsoCiTrustPolicies = includesNonSso
    ? await revokeCiTrustPolicies(tx, subject)
    : 0;
  const revokedNonSsoConsents = includesNonSso
    ? await revokeThirdPartyConsents(tx, subject, undefined, feedMode, workosOrganizationId)
    : 0;
  if (runtimeLeaseIds.length !== 0) {
    await tx.execute(sql`
      INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'runtime_lease'::uts.revocation_kind, id, ${grantFeedExpiry}
      FROM unnest(${sql.param(runtimeLeaseIds)}::text[]) AS ids(id)
      ON CONFLICT (kind, subject_id) DO NOTHING
    `);
  }
  // The sandbox trigger writes a revocation row, taking the feed-metadata lock. Keep it after the
  // browser-session rows and every other revocation write so the lock cannot invert with a
  // concurrent sign-out that holds a row and waits on the same feed lock.
  const sandboxes = await tx
    .update(sandboxGrants)
    .set({ status: 'ended', endedAt: now })
    .where(and(eq(sandboxGrants.accountId, subject), eq(sandboxGrants.status, 'active')));

  const endedEmailDeviceGrants = rootGrants.filter(grant => hasEmailAmr(grant.sessionAmr)).length;
  const endedEmailThirdPartyFamilies = families.filter(row => hasEmailAmr(row.amr)).length;
  const deniedEmailDeviceCodes = deviceCodeRows.filter(row => row.email_match).length;
  const removedEmailAuthorizationCodes = authorizationCodeRows.filter(
    row => row.email_match
  ).length;
  return {
    endedEmailSessions: browser.filter(row => row.email).length,
    endedEmailDeviceGrants,
    endedEmailThirdPartyFamilies,
    deniedEmailDeviceCodes,
    removedEmailAuthorizationCodes,
    ...credentials,
    endedWorkflowGrants: workflows.length,
    endedSandboxGrants: sandboxes.rowCount ?? 0,
    endedRuntimeLeases,
    ...(includesNonSso
      ? {
          endedNonSsoSessions: browser.filter(row => !row.email).length,
          endedNonSsoGrants: rootGrants.filter(grant => !hasEmailAmr(grant.sessionAmr)).length,
          endedNonSsoFamilies: families.filter(row => !hasEmailAmr(row.amr)).length,
          deniedNonSsoDeviceCodes: deviceCodeRows.filter(row => !row.email_match).length,
          removedNonSsoAuthorizationCodes: authorizationCodeRows.filter(row => !row.email_match)
            .length,
          revokedNonSsoPats,
          flaggedNonSsoBotKeys,
          revokedNonSsoCiTrustPolicies,
          revokedNonSsoConsents,
        }
      : {}),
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
  const scimMove = input.actor === 'system:scim-mailbox-move';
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
      scimMove ? null : required.kind === 'required' ? required.workosOrganizationId : null,
      scimMove ? true : required.kind === 'required'
    );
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
  const input = { ...request, operationId, digest };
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
      const entries = await replayFeedEntries(
        tx,
        subject,
        (await repeatedOperation(tx, operationId, operation, subject, version)) ?? []
      );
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
    kind: UTS_AUTHORITY_KIND_EMAIL,
    body,
  });
  if (effect.kind === 'replay')
    return settledMailbox(
      effect.outcome,
      await replayFeedEntries(tx, subject, effect.feedEntries),
      unconfirmed,
      effect.mailboxAction
    );
  const repeated = await repeatedOperation(tx, operationId, operation, subject, version);
  if (repeated !== null && unconfirmed) rejectAuthorityEffect('22023');
  let result: Settled;
  if (repeated !== null) {
    const [receipt] = await tx
      .select({ recovery: ops.credentialRecoveryRequired })
      .from(ops)
      .where(eq(ops.operationId, operationId));
    result = settledMailbox(
      receipt.recovery ? 'refused' : 'already_applied',
      await replayFeedEntries(tx, subject, repeated),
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
          effectKind: UTS_AUTHORITY_KIND_EMAIL,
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
      effectKind: UTS_AUTHORITY_KIND_EMAIL,
      hold: effect,
      result,
    });
  return result;
}

async function syncMailboxRows(
  tx: UtsDb,
  input: EmailSyncInput & { digest: ReturnType<typeof authorityEffectDigest> },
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
    const conflicts = await mailboxConflicts(tx, subject, email);
    if (conflicts.holder || conflicts.otherMethod) return emailTaken;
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
    // Consume pending sign-in codes/links for both the old address (before releasing it, on every
    // settlement path) and the destination address: a code minted for either must not redeem
    // across the move.
    await consumeSignInEmailCodesForAddresses(tx, [account.email, email]);
    await tx
      .update(a)
      .set({ primaryEmail: email, emailVersion: versionString, updatedAt: now })
      .where(target);
    const removed = await tx
      .delete(m)
      .where(
        and(
          eq(m.accountId, subject),
          eq(m.provider, 'email'),
          unconfirmed ? undefined : ne(m.providerSubject, email)
        )
      );
    await auditEmail(tx, input, 'primary_email.synced', {
      requestedBy: actor,
      sourceVersion: version,
      removedEmailMethods: removed.rowCount,
    });
    // A move into an SSO-required domain settles even when no email method row was deleted
    // (a Google/passkey/WorkOS-only account): its non-SSO access still must not carry over,
    // and the remaining-methods quarantine check still must run.
    if (
      removed.rowCount !== 0 ||
      required.kind === 'required' ||
      actor === 'system:scim-mailbox-move'
    ) {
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
    if (!changed && !deleted) await consumeSignInEmailCodesForAddresses(tx, [email]);
    if (account) {
      const removed = changed
        ? 0
        : (
            await tx
              .delete(m)
              .where(
                and(eq(m.accountId, subject), eq(m.provider, 'email'), eq(m.providerSubject, email))
              )
          ).rowCount;
      if (outcome !== 'refused' && !settled) {
        // If neither an old nor destination email method was removed, still verify a usable
        // method. A required-domain move settles here too when the changed branch did not,
        // and a directory move always sweeps its prior access even when the address already
        // matches the account.
        const scimMove = actor === 'system:scim-mailbox-move';
        const unusable =
          removed === 0 &&
          required.kind !== 'required' &&
          !scimMove &&
          !(await remainingMethods(tx, subject, email, required, unmirrored)).usable;
        if (unusable || removed !== 0 || required.kind === 'required' || scimMove) {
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
  input: EmailSyncInput & { digest: ReturnType<typeof authorityEffectDigest> },
  outcome: Settled['outcome'],
  action: string | null
) {
  const { subject, operationId, digest } = input;
  await tx.execute(sql`
    INSERT INTO ${receipts} (operation_id, subject, effect_digest, outcome, mailbox_action, expires_at)
    SELECT ${operationId}::uuid, ${subject}::text, ${digest}, ${outcome}::text, ${action}::text, ${ops.expiresAt}
    FROM ${ops} WHERE ${ops.operationId} = ${operationId}
      AND NOT EXISTS (SELECT 1 FROM ${authorityHoldEffects} WHERE operation_id = ${operationId})
  `);
}
