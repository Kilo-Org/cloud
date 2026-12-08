import { and, eq, inArray, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  absentMembershipReceipts,
  authorityHoldEffects,
  authorityHolds,
  notices,
  orgBotKeys,
  orgMemberships,
  personalAccessTokens,
  refreshGrants,
  revocations,
  subjectTombstones,
  thirdPartyGrantFamilies,
} from '../db/schema';
import { endGrant } from '../grants/end';
import type { FeedEntry } from '../revocation/entries';
import { feedEntriesOfTransaction } from '../revocation/store';
import { base64url } from '../token/credentials';
import { lockAccount, lockSubject } from './authority-locks';
import {
  beginAuthorityEffect,
  rejectAuthorityEffect,
  restoreHeldAccount,
  settleAuthorityEffect,
} from './held-effects';
import { recordOperation, repeatedOperation } from './operation-receipts';
import type { MembershipSyncInput } from './store';

const now = sql`now()`;
const membershipSync = 'membership_sync';
const removed = 'member_removed';

function audit(
  tx: UtsDb,
  input: MembershipSyncInput,
  event: string,
  attributes: Record<string, unknown>,
  classUid = 3001,
  activityId = 99,
  system = false
) {
  return writeAuditEvent(tx, {
    environment: input.environment,
    type: `ai.kilo.uts.${event}`,
    classUid,
    activityId,
    accountId: input.subject,
    outcome: 'success',
    actor: system ? { kind: 'system', id: 'uts' } : { kind: 'workload', id: input.workload },
    attributes,
  });
}

async function revokeMemberCredentials(tx: UtsDb, input: MembershipSyncInput) {
  const { subject, orgId, sourceVersion } = input;
  const p = personalAccessTokens;
  const keys = orgBotKeys;
  const members = orgMemberships;
  const credentials = await tx
    .update(p)
    .set({ status: 'revoked', revokedAt: now, revokeReason: removed })
    .where(and(eq(p.accountId, subject), eq(p.orgId, orgId), eq(p.status, 'active')))
    .returning({ id: p.id, hash: p.tokenHash });
  if (credentials.length !== 0) {
    await tx.execute(sql`
      INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      SELECT 'pat', id, now() + interval '15 minutes'
      FROM unnest(${sql.param(credentials.map(row => row.id))}::text[]) AS ids(id)
      ON CONFLICT (kind, subject_id) DO NOTHING
    `);
    for (const { id, hash } of credentials) {
      await audit(
        tx,
        input,
        'pat.revoked',
        { patId: id, patRef: base64url(hash).slice(0, 8), reason: removed, org: orgId },
        6003,
        4,
        true
      );
    }
  }
  let revokedGrants = 0;
  const g = refreshGrants;
  const f = thirdPartyGrantFamilies;
  const grants = await tx
    .select({ kind: sql<'first_party' | 'third_party'>`'first_party'::uts.client_kind`, id: g.id })
    .from(g)
    .where(and(eq(g.accountId, subject), eq(g.orgId, orgId), eq(g.status, 'active')))
    .unionAll(
      tx
        .select({
          kind: sql<'first_party' | 'third_party'>`'third_party'::uts.client_kind`,
          id: f.id,
        })
        .from(f)
        .where(and(eq(f.accountId, subject), eq(f.orgId, orgId), eq(f.status, 'active')))
    );
  for (const { kind, id } of grants) {
    if ((await endGrant(tx, kind, id, removed)) === null) continue;
    await audit(
      tx,
      input,
      'grant.revoked',
      { grantId: id, clientKind: kind, reason: removed, org: orgId },
      3002,
      2,
      true
    );
    revokedGrants++;
  }
  const flagged = await tx
    .update(keys)
    .set({ status: 'flagged', flaggedAt: now })
    .where(and(eq(keys.orgId, orgId), eq(keys.createdBy, subject), eq(keys.status, 'active')))
    .returning({ id: keys.id, hash: keys.tokenHash });
  if (flagged.length !== 0) {
    const {
      rows: [{ stops_at: stopsAt }],
    } = await tx.execute<{ stops_at: string }>(sql`
      SELECT to_char((now() + interval '168 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS stops_at
    `);
    for (const { id, hash } of flagged) {
      await audit(
        tx,
        input,
        'bot_key.flagged',
        {
          botKeyId: id,
          botKeyRef: base64url(hash).slice(0, 8),
          org: orgId,
          reason: removed,
          stopsAt,
        },
        6003,
        3,
        true
      );
    }
    await tx.execute(sql`
      INSERT INTO ${notices} (account_id, kind, details)
      SELECT ${members.accountId}, 'bot_key_flagged', ${JSON.stringify({ org: orgId, flaggedKeys: flagged.length, stopsAt })}::jsonb
      FROM ${members} WHERE ${members.orgId} = ${orgId} AND ${members.status} = 'active'
        AND ${inArray(members.role, ['owner', 'admin'])}
    `);
  }
  await audit(
    tx,
    input,
    'org_member.removed',
    {
      org: orgId,
      eventVersion: sourceVersion,
      flaggedKeys: flagged.length,
      revokedPats: credentials.length,
      revokedGrants,
    },
    3001,
    99,
    true
  );
}

export async function syncOrgMembership(tx: UtsDb, input: MembershipSyncInput) {
  const { subject, orgId, actor, role, sourceVersion, workload, repair } = input;
  const operationId = input.operationId.toLowerCase();
  const eventVersion = String(sourceVersion);
  await lockSubject(tx, subject);
  const r = absentMembershipReceipts;
  const digest = sql`sha256(convert_to((jsonb_build_array(${subject}::text, ${orgId}::uuid, ${role}::uts.org_role, ${actor}::text, ${eventVersion}::bigint)
    ${repair ? sql`|| jsonb_build_array(${JSON.stringify(repair)}::jsonb)` : sql``})::text, 'UTF8'))`;
  const [absent] = await tx
    .select({ subject: r.subject, matches: sql<boolean>`${r.effectDigest} = ${digest}` })
    .from(r)
    .where(eq(r.operationId, operationId));
  if (absent) {
    if (absent.subject !== subject || !absent.matches) rejectAuthorityEffect('22023');
    return { outcome: 'no_subject' as const, feedEntries: [] };
  }
  // A committed hold already carries the subject's authority. A mirror snapshot may keep its own
  // row current only when it asks for the state that hold applied; any other change needs a new
  // hold, so the fence in beginAuthorityEffect still refuses it.
  const {
    rows: [guard],
  } = await tx.execute<{ planned: boolean; committed: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM ${authorityHoldEffects} WHERE operation_id = ${operationId}) AS planned,
      EXISTS (SELECT 1 FROM ${authorityHolds} WHERE subject = ${subject} AND state = 'committed') AS committed
  `);
  if (guard?.committed && !guard.planned) {
    const [current] = await tx
      .select({ role: orgMemberships.role, status: orgMemberships.status })
      .from(orgMemberships)
      .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.accountId, subject)));
    const unchanged =
      current !== undefined &&
      (role === null
        ? current.status === 'removed'
        : current.status === 'active' && current.role === role);
    if (unchanged) return { outcome: 'already_applied' as const, feedEntries: [] };
  }
  const kind = 'membership';
  const effect = await beginAuthorityEffect(tx, {
    operationId,
    subject,
    workload,
    kind,
    body: {
      operation_id: operationId.toLowerCase(),
      subject,
      app_organization_id: orgId.toLowerCase(),
      role,
      actor,
      source_version: sourceVersion,
      ...(repair && { repair }),
    },
  });
  if (effect.kind === 'replay') {
    if (effect.outcome === 'refused') rejectAuthorityEffect('22023');
    return { outcome: effect.outcome, feedEntries: effect.feedEntries };
  }
  const m = orgMemberships;
  const target = and(eq(m.orgId, orgId), eq(m.accountId, subject));
  const version = BigInt(eventVersion);
  if (effect.kind === 'held') {
    const [existing] = await tx.select({ eventVersion: m.eventVersion }).from(m).where(target);
    if (existing && BigInt(existing.eventVersion) >= version) rejectAuthorityEffect('40001');
    await restoreHeldAccount(tx, subject, effect.intentId);
  }
  let result: { outcome: 'applied' | 'already_applied' | 'no_subject'; feedEntries: FeedEntry[] };
  const repeated = await repeatedOperation(tx, operationId, membershipSync, subject, sourceVersion);
  const [account] = repeated === null ? await lockAccount(tx, subject, 'update') : [];
  if (repeated !== null) {
    result = { outcome: 'already_applied', feedEntries: repeated };
  } else if (!account) {
    const t = subjectTombstones;
    const [deleted] = await tx
      .select({ subject: t.subject })
      .from(t)
      .where(and(eq(t.subject, subject), eq(t.reason, 'account_deleted')))
      .limit(1);
    if (!deleted) {
      await tx.execute(sql`
        INSERT INTO ${t} (subject, operation, source_version, operation_id)
        VALUES (${subject}, ${membershipSync}, ${eventVersion}, ${operationId})
      `);
      await audit(tx, input, 'subject.tombstoned', {
        operationId,
        operation: membershipSync,
        requestedBy: actor,
        sourceVersion,
      });
    }
    result = { outcome: 'no_subject', feedEntries: [] };
    await recordOperation(tx, operationId, membershipSync, subject, sourceVersion, []);
    if (!deleted) await tx.insert(r).values({ operationId, subject, effectDigest: digest });
  } else if (repair && account.status !== 'active') {
    result = { outcome: 'already_applied', feedEntries: [] };
    await recordOperation(tx, operationId, membershipSync, subject, sourceVersion, []);
  } else {
    const [current] = await tx
      .select({ role: m.role, status: m.status, eventVersion: m.eventVersion })
      .from(m)
      .where(target)
      .for('update');
    const mayUpdate =
      current &&
      BigInt(current.eventVersion) < version &&
      (!repair ||
        (repair.kind === 'role' &&
          current.status === 'active' &&
          BigInt(current.eventVersion) === BigInt(repair.source_version)));
    let changed = false;
    if (!current && repair?.kind !== 'role') {
      if (role === null) {
        const inserted = await tx.execute(sql`
          INSERT INTO ${m} (account_id, org_id, role, event_version, status, removed_at)
          VALUES (${subject}, ${orgId}, 'member', ${eventVersion}, 'removed', now())
          ON CONFLICT (org_id, account_id) DO NOTHING
        `);
        changed = inserted.rowCount === 1;
      } else {
        await tx.execute(sql`
          INSERT INTO ${m} (account_id, org_id, role, event_version)
          VALUES (${subject}, ${orgId}, ${role}, ${eventVersion})
        `);
        changed = true;
      }
    } else if (current && mayUpdate) {
      if (role === null) {
        changed = current.status === 'active';
        await tx
          .update(m)
          .set(
            changed
              ? { status: 'removed', removedAt: now, eventVersion, updatedAt: now }
              : { eventVersion, updatedAt: now }
          )
          .where(target);
        if (changed) await revokeMemberCredentials(tx, input);
      } else {
        changed = current.status !== 'active' || current.role !== role;
        await tx
          .update(m)
          .set(
            changed
              ? { role, status: 'active', removedAt: null, eventVersion, updatedAt: now }
              : { eventVersion }
          )
          .where(target);
      }
    }
    if (changed || mayUpdate)
      await audit(tx, input, 'org_member.synced', {
        operationId,
        org: orgId,
        role,
        removed: role === null,
        requestedBy: actor,
        sourceVersion,
      });
    const feedEntries = await feedEntriesOfTransaction(tx);
    result = { outcome: changed ? 'applied' : 'already_applied', feedEntries };
    await recordOperation(tx, operationId, membershipSync, subject, sourceVersion, feedEntries);
  }
  if (effect.kind === 'held') {
    if (result.outcome !== 'no_subject') {
      const [exact] = await tx
        .select({ id: m.accountId })
        .from(m)
        .where(
          and(
            target,
            eq(m.eventVersion, eventVersion),
            role === null ? eq(m.status, 'removed') : and(eq(m.status, 'active'), eq(m.role, role))
          )
        );
      if (!exact) rejectAuthorityEffect('40001');
    }
    await settleAuthorityEffect(tx, {
      subject,
      operationId,
      effectKind: kind,
      hold: effect,
      result,
    });
  }
  return result;
}
