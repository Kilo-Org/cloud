import { and, asc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import {
  deleted_user_email_tombstones,
  kilocode_users,
  user_deletion_requests,
  user_deletion_steps,
  type User,
} from '@kilocode/db/schema';
import {
  UserDeletionAuditEventType,
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
} from '@kilocode/db/schema-types';
import { isSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete';
import { hashNormalizedEmailForDeletionTombstone } from '@/lib/impact/referral';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { catalogForVersion } from '@/lib/user/deletion-queue/deletion-catalog';
import { USER_DELETION_CATALOG_VERSION } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  writeDeletionAudit,
  writeDeletionAudits,
  type AuditWrite,
} from '@/lib/user/deletion-queue/deletion-audit';
import {
  deletionAdvisoryLockKey,
  deletionRequestAuditHmac,
  deletionTicketAdvisoryLockKey,
  hmacDeletionEmail,
  readDeletionHmacKey,
} from '@/lib/user/deletion-queue/deletion-hmac';
import {
  classifyDeletionEnqueueTarget,
  classifyProtectedIdentity,
  DeletionRefusalCode,
  normalizeDeletionEmail,
  type DeletionRefusalCode as RefusalCode,
} from '@/lib/user/deletion-queue/deletion-intake';
import { ACTIVE_REQUEST_STATUSES } from '@/lib/user/deletion-queue/deletion-types';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  enqueueUserAuthority,
  holdsWebAuthority,
  userAuthorityActor,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

export type EnqueueActor = {
  kiloUserId: string | null;
  email?: string | null;
};

export type EnqueueTarget = {
  email?: string;
  pylonTicket?: string;
  trustedUserId?: string | null;
  allowSelf?: boolean;
};

type PreparedEnqueueTarget =
  | {
      index: number;
      target: EnqueueTarget;
      kind: 'ticket';
      canonicalKey: string;
      ticket: string;
    }
  | {
      index: number;
      target: EnqueueTarget;
      kind: 'email';
      canonicalKey: string;
      email: string;
      ticket: string | null;
      pastedEmail: string;
    };

export type EnqueueResult =
  | { status: 'enqueued'; requestId: string; userId: string | null }
  | { status: 'already_active'; requestId: string }
  | { status: 'refused'; code: RefusalCode }
  | { status: 'invalid'; code: RefusalCode };

export type CloudSubjectClassification = {
  resolution: UserDeletionCloudSubjectResolution;
  userId: string | null;
  proofRef: string | null;
};

const INSERT_CHUNK_SIZE = 500;

export function chunks<T>(items: readonly T[], size = INSERT_CHUNK_SIZE): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

export function sortedAdvisoryLockKeys(keys: Iterable<bigint>): bigint[] {
  return [...new Set(keys)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export async function acquireAdvisoryLocks(tx: DrizzleTransaction, keys: bigint[]): Promise<void> {
  if (keys.length === 0) return;
  const keyList = sql.join(
    keys.map(key => sql`${key.toString()}::bigint`),
    sql`, `
  );
  await tx.execute(sql`
    WITH ordered AS MATERIALIZED (
      SELECT key_value FROM unnest(ARRAY[${keyList}]::bigint[]) AS lock_keys(key_value)
        ORDER BY key_value
    )
    SELECT pg_advisory_xact_lock(key_value) FROM ordered
  `);
}

function normalizedTicket(ticket: string): string {
  return ticket.replace(/^#/, '');
}

function requiredHmac(hmacs: Map<string, string>, key: string): string {
  const hmac = hmacs.get(key);
  if (!hmac) throw new Error('Missing deletion HMAC for prepared target');
  return hmac;
}

export async function enqueueUserDeletionTargets(params: {
  actor: EnqueueActor;
  targets: EnqueueTarget[];
  catalogVersion?: number;
}): Promise<EnqueueResult[]> {
  const catalogVersion = resolvedCatalogVersion(params.catalogVersion);
  const results = new Array<EnqueueResult>(params.targets.length);
  const preparedTargets: PreparedEnqueueTarget[] = [];

  params.targets.forEach((target, index) => {
    const classified = classifyDeletionEnqueueTarget(target);
    if (classified.kind === 'invalid' || classified.kind === 'refused') {
      results[index] = { status: classified.kind, code: classified.code };
      return;
    }
    preparedTargets.push(
      classified.kind === 'ticket'
        ? {
            index,
            target,
            kind: 'ticket',
            canonicalKey: classified.canonicalKey,
            ticket: classified.ticket,
          }
        : {
            index,
            target,
            kind: 'email',
            canonicalKey: classified.canonicalKey,
            email: classified.email,
            ticket: classified.ticket,
            pastedEmail: classified.pastedEmail,
          }
    );
  });

  if (preparedTargets.length === 0) return results;

  const hmacKey = await readDeletionHmacKey();
  const emailHmacs = new Map<string, string>();
  const ticketAuditHmacs = new Map<string, string>();
  for (const item of preparedTargets) {
    if (item.kind === 'email' && !emailHmacs.has(item.email)) {
      emailHmacs.set(item.email, await hmacDeletionEmail(item.email, hmacKey));
    }
    const ticket = item.ticket;
    if (ticket) {
      const normalized = normalizedTicket(ticket);
      if (!ticketAuditHmacs.has(normalized)) {
        ticketAuditHmacs.set(normalized, await hmacDeletionEmail(`ticket:${normalized}`, hmacKey));
      }
    }
  }
  const requestedBy = requestedByEmail(params.actor);
  const catalogSteps = catalogForVersion(catalogVersion);

  const runBatch = () =>
    db.transaction(async tx => {
      const lockKeys = sortedAdvisoryLockKeys(
        preparedTargets.flatMap(item =>
          item.kind === 'email'
            ? [
                deletionAdvisoryLockKey(item.email),
                ...(item.ticket ? [deletionTicketAdvisoryLockKey(item.ticket)] : []),
              ]
            : [deletionTicketAdvisoryLockKey(item.ticket)]
        )
      );
      await acquireAdvisoryLocks(tx, lockKeys);

      const emailTargets = preparedTargets.filter(
        (item): item is Extract<PreparedEnqueueTarget, { kind: 'email' }> => item.kind === 'email'
      );
      const emails = [...new Set(emailTargets.map(item => item.email))];
      const usersByEmail = new Map<string, User[]>();
      if (emails.length > 0) {
        const users = await tx
          .select()
          .from(kilocode_users)
          .where(
            sql`lower(${kilocode_users.google_user_email}) IN (${sql.join(
              emails.map(email => sql`${email}`),
              sql`, `
            )})`
          );
        for (const user of users) {
          if (isSoftDeletedBlockedReason(user.blocked_reason)) continue;
          const key = user.google_user_email.toLowerCase();
          const current = usersByEmail.get(key);
          if (current) {
            current.push(user);
          } else {
            usersByEmail.set(key, [user]);
          }
        }
      }

      const emailHmacValues = [
        ...new Set(emailTargets.map(item => requiredHmac(emailHmacs, item.email))),
      ];
      const currentUserIds = [...new Set([...usersByEmail.values()].flat().map(user => user.id))];
      const ticketValues = [
        ...new Set(
          preparedTargets.flatMap(item => {
            if (item.kind === 'ticket') return [normalizedTicket(item.ticket)];
            return item.ticket ? [normalizedTicket(item.ticket)] : [];
          })
        ),
      ];
      const activeConditions: SQL[] = [];
      if (emailHmacValues.length > 0) {
        activeConditions.push(inArray(user_deletion_requests.target_email_hmac, emailHmacValues));
      }
      if (currentUserIds.length > 0) {
        activeConditions.push(inArray(user_deletion_requests.user_id, currentUserIds));
      }
      if (ticketValues.length > 0) {
        activeConditions.push(
          sql`regexp_replace(${user_deletion_requests.pylon_ticket_ref}, '^#', '') IN (${sql.join(
            ticketValues.map(ticket => sql`${ticket}`),
            sql`, `
          )})`
        );
      }
      const activeByHmac = new Map<string, string>();
      const activeByUserId = new Map<string, string>();
      const activeByTicket = new Map<string, string>();
      if (activeConditions.length > 0) {
        const activeRows = await tx
          .select({
            id: user_deletion_requests.id,
            user_id: user_deletion_requests.user_id,
            target_email_hmac: user_deletion_requests.target_email_hmac,
            pylon_ticket_ref: user_deletion_requests.pylon_ticket_ref,
          })
          .from(user_deletion_requests)
          .where(
            and(
              inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES),
              or(...activeConditions)
            )
          );
        for (const row of activeRows) {
          if (row.target_email_hmac && !activeByHmac.has(row.target_email_hmac)) {
            activeByHmac.set(row.target_email_hmac, row.id);
          }
          if (row.user_id && !activeByUserId.has(row.user_id)) {
            activeByUserId.set(row.user_id, row.id);
          }
          if (row.pylon_ticket_ref) {
            const normalized = normalizedTicket(row.pylon_ticket_ref);
            if (!activeByTicket.has(normalized)) activeByTicket.set(normalized, row.id);
          }
        }
      }

      const tombstoneHashes = new Set<string>();
      const completedHmacs = new Set<string>();
      for (const item of emailTargets) {
        if ((usersByEmail.get(item.email)?.length ?? 0) !== 0) continue;
        const writeHmac = requiredHmac(emailHmacs, item.email);
        completedHmacs.add(writeHmac);
        tombstoneHashes.add(hashNormalizedEmailForDeletionTombstone(item.email));
        tombstoneHashes.add(hashNormalizedEmailForDeletionTombstone(normalizeEmail(item.email)));
      }
      const tombstoneSet = new Set<string>();
      if (tombstoneHashes.size > 0) {
        const rows = await tx
          .select({ hash: deleted_user_email_tombstones.normalized_email_hash })
          .from(deleted_user_email_tombstones)
          .where(
            inArray(deleted_user_email_tombstones.normalized_email_hash, [...tombstoneHashes])
          );
        for (const row of rows) tombstoneSet.add(row.hash);
      }
      const completedByHmac = new Map<string, string>();
      if (completedHmacs.size > 0) {
        const rows = await tx
          .select({
            id: user_deletion_requests.id,
            target_email_hmac: user_deletion_requests.target_email_hmac,
          })
          .from(user_deletion_requests)
          .where(
            and(
              inArray(user_deletion_requests.target_email_hmac, [...completedHmacs]),
              eq(user_deletion_requests.status, UserDeletionRequestStatus.Completed)
            )
          )
          .orderBy(asc(user_deletion_requests.completed_at), asc(user_deletion_requests.id));
        for (const row of rows) {
          if (row.target_email_hmac && !completedByHmac.has(row.target_email_hmac)) {
            completedByHmac.set(row.target_email_hmac, row.id);
          }
        }
      }

      const requestInserts: (typeof user_deletion_requests.$inferInsert)[] = [];
      const stepInserts: (typeof user_deletion_steps.$inferInsert)[] = [];
      const auditWrites: AuditWrite[] = [];
      const createdByHmac = new Map<string, string>();
      const createdByUserId = new Map<string, string>();
      const createdByTicket = new Map<string, string>();
      const findActiveByHmac = (hmac: string) => createdByHmac.get(hmac) ?? activeByHmac.get(hmac);
      const findActiveByUserId = (userId: string) =>
        createdByUserId.get(userId) ?? activeByUserId.get(userId);
      const findActiveByTicket = (ticket: string) =>
        createdByTicket.get(ticket) ?? activeByTicket.get(ticket);
      const pushRefusalAudit = (targetEmailHmac: string, code: RefusalCode) => {
        auditWrites.push({
          requestId: null,
          eventType: UserDeletionAuditEventType.IntakeRefused,
          actorKiloUserId: params.actor.kiloUserId,
          targetEmailHmac,
          subjectKey: code,
          details: { code },
        });
      };
      const pushCreatedRequest = (created: {
        requestId: string;
        userId: string | null;
        targetEmail: string | null;
        targetEmailHmac: string | null;
        pylonTicketRef: string | null;
        resolution: UserDeletionCloudSubjectResolution;
        proofRef: string | null;
        auditTargetEmailHmac: string;
      }) => {
        requestInserts.push({
          id: created.requestId,
          user_id: created.userId,
          status: UserDeletionRequestStatus.Pending,
          catalog_version: catalogVersion,
          requested_by_kilo_user_id: params.actor.kiloUserId,
          requested_by_email: requestedBy,
          target_email: created.targetEmail,
          target_email_hmac: created.targetEmailHmac,
          pylon_ticket_ref: created.pylonTicketRef,
          cloud_subject_resolution: created.resolution,
          cloud_subject_proof_ref: created.proofRef,
        });
        for (const entry of catalogSteps) {
          stepInserts.push({
            request_id: created.requestId,
            step_key: entry.stepKey,
          });
        }
        auditWrites.push({
          requestId: created.requestId,
          eventType: UserDeletionAuditEventType.RequestCreated,
          actorKiloUserId: params.actor.kiloUserId,
          targetEmailHmac: created.auditTargetEmailHmac,
          subjectKey: 'request',
          details: { catalog_version: catalogVersion },
        });
      };

      for (const item of preparedTargets) {
        if (item.kind === 'ticket') {
          const ticket = normalizedTicket(item.ticket);
          const active = findActiveByTicket(ticket);
          if (active) {
            results[item.index] = { status: 'already_active', requestId: active };
            continue;
          }
          const requestId = crypto.randomUUID();
          pushCreatedRequest({
            requestId,
            userId: null,
            targetEmail: null,
            targetEmailHmac: null,
            pylonTicketRef: item.ticket,
            resolution: UserDeletionCloudSubjectResolution.Unresolved,
            proofRef: null,
            auditTargetEmailHmac: requiredHmac(ticketAuditHmacs, ticket),
          });
          createdByTicket.set(ticket, requestId);
          results[item.index] = { status: 'enqueued', requestId, userId: null };
          continue;
        }

        const writeHmac = requiredHmac(emailHmacs, item.email);
        const activeByEmail = findActiveByHmac(writeHmac);
        if (activeByEmail) {
          results[item.index] = { status: 'already_active', requestId: activeByEmail };
          continue;
        }
        if (item.ticket) {
          const activeTicket = findActiveByTicket(normalizedTicket(item.ticket));
          if (activeTicket) {
            results[item.index] = { status: 'already_active', requestId: activeTicket };
            continue;
          }
        }

        const currentUsers = usersByEmail.get(item.email) ?? [];
        if (currentUsers.length > 1) {
          pushRefusalAudit(writeHmac, DeletionRefusalCode.AmbiguousCloudIdentity);
          results[item.index] = {
            status: 'refused',
            code: DeletionRefusalCode.AmbiguousCloudIdentity,
          };
          continue;
        }

        const currentUser = currentUsers[0] ?? null;
        if (item.target.trustedUserId !== undefined) {
          if (item.target.trustedUserId === null) {
            if (currentUser) {
              results[item.index] = {
                status: 'invalid',
                code: DeletionRefusalCode.UserHintMismatch,
              };
              continue;
            }
          } else {
            if (!currentUser || currentUser.id !== item.target.trustedUserId) {
              results[item.index] = {
                status: 'invalid',
                code: DeletionRefusalCode.UserHintMismatch,
              };
              continue;
            }
            if (normalizeDeletionEmail(currentUser.google_user_email) !== item.email) {
              results[item.index] = {
                status: 'invalid',
                code: DeletionRefusalCode.UserHintMismatch,
              };
              continue;
            }
          }
        }

        const refusal = classifyProtectedIdentity({
          email: item.email,
          user: currentUser,
          actor: { id: params.actor.kiloUserId, email: params.actor.email ?? null },
          allowSelf: item.target.allowSelf,
        });
        if (refusal) {
          pushRefusalAudit(writeHmac, refusal);
          results[item.index] = { status: 'refused', code: refusal };
          continue;
        }

        if (currentUser) {
          const activeByUser = findActiveByUserId(currentUser.id);
          if (activeByUser) {
            results[item.index] = { status: 'already_active', requestId: activeByUser };
            continue;
          }
        }

        let subject: CloudSubjectClassification;
        if (currentUser) {
          subject = {
            resolution: UserDeletionCloudSubjectResolution.CurrentUser,
            userId: currentUser.id,
            proofRef: null,
          };
        } else {
          const completedId = completedByHmac.get(writeHmac);
          const hasTombstone =
            tombstoneSet.has(hashNormalizedEmailForDeletionTombstone(item.email)) ||
            tombstoneSet.has(hashNormalizedEmailForDeletionTombstone(normalizeEmail(item.email)));
          if (completedId) {
            subject = {
              resolution: UserDeletionCloudSubjectResolution.PriorQueueCleanup,
              userId: null,
              proofRef: completedId,
            };
          } else if (hasTombstone) {
            subject = {
              resolution: UserDeletionCloudSubjectResolution.LegacyIdentityUnresolved,
              userId: null,
              proofRef: 'deleted_user_email_tombstone',
            };
          } else {
            subject = {
              resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
              userId: null,
              proofRef: null,
            };
          }
        }

        const requestId = crypto.randomUUID();
        pushCreatedRequest({
          requestId,
          userId: subject.userId,
          targetEmail: currentUser ? currentUser.google_user_email : item.pastedEmail,
          targetEmailHmac: writeHmac,
          pylonTicketRef: item.ticket,
          resolution: subject.resolution,
          proofRef: subject.proofRef,
          auditTargetEmailHmac: writeHmac,
        });
        createdByHmac.set(writeHmac, requestId);
        if (subject.userId) createdByUserId.set(subject.userId, requestId);
        if (item.ticket) createdByTicket.set(normalizedTicket(item.ticket), requestId);
        results[item.index] = { status: 'enqueued', requestId, userId: subject.userId };
      }

      for (const chunk of chunks(requestInserts)) {
        await tx.insert(user_deletion_requests).values(chunk);
      }
      for (const chunk of chunks(stepInserts)) {
        await tx.insert(user_deletion_steps).values(chunk);
      }
      for (const chunk of chunks(auditWrites)) {
        await writeDeletionAudits(tx, chunk);
      }
      return results;
    });

  for (let attempt = 0; ; attempt++) {
    try {
      return await runBatch();
    } catch (error) {
      if (attempt === 0 && isUniqueActiveTargetError(error)) continue;
      throw error;
    }
  }
}

function requestedByEmail(actor: EnqueueActor): string | null {
  const email = actor.email?.trim() ?? '';
  return email || null;
}

function resolvedCatalogVersion(version: number | undefined): number {
  const resolved = version ?? USER_DELETION_CATALOG_VERSION;
  catalogForVersion(resolved);
  return resolved;
}

export async function cancelPendingDeletionRequest(params: {
  requestId: string;
  actorKiloUserId: string;
}): Promise<{ cancelled: true } | { cancelled: false; code: 'not_pending' | 'not_found' }> {
  const authority = webAuthorityEnabled();
  const cancel = async (tx: DrizzleTransaction) => {
    const [request] = await tx
      .select()
      .from(user_deletion_requests)
      .where(eq(user_deletion_requests.id, params.requestId))
      .for('update');

    if (!request) {
      return { cancelled: false as const, code: 'not_found' as const };
    }
    if (request.status !== UserDeletionRequestStatus.Pending) {
      return { cancelled: false as const, code: 'not_pending' as const };
    }
    if (request.target_email) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${deletionAdvisoryLockKey(normalizeDeletionEmail(request.target_email)).toString()}::int8)`
      );
    }

    await writeDeletionAudit(tx, {
      requestId: request.id,
      eventType: UserDeletionAuditEventType.Cancelled,
      actorKiloUserId: params.actorKiloUserId,
      targetEmailHmac: await deletionRequestAuditHmac({
        targetEmailHmac: request.target_email_hmac,
        pylonTicketRef: request.pylon_ticket_ref,
      }),
      subjectKey: 'request',
    });

    await scrubControlPlanePii(tx, request.id, UserDeletionRequestStatus.Cancelled);
    // A sign-in that raced this request may have blocked the account's UTS copy. A cancelled
    // deletion lifts that block, unless Web itself still blocks the account. Repeating it is safe.
    if (authority && request.user_id) {
      const [user] = await tx
        .select({
          blocked_at: kilocode_users.blocked_at,
          blocked_reason: kilocode_users.blocked_reason,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, request.user_id))
        .for('update');
      if (user && !isBlockedAccount(user) && !(await holdsWebAuthority(tx, request.user_id))) {
        await enqueueUserAuthority(tx, request.user_id, {
          kind: 'unblock',
          body: {
            actor: userAuthorityActor(params.actorKiloUserId, 'account-deletion'),
            reason: 'access_unblock',
          },
        });
      }
    }
    return { cancelled: true as const };
  };
  return authority ? withWebAuthorityWriter(cancel) : db.transaction(cancel);
}

export async function scrubControlPlanePii(
  tx: DrizzleTransaction,
  requestId: string,
  terminalStatus:
    | typeof UserDeletionRequestStatus.Completed
    | typeof UserDeletionRequestStatus.Cancelled
): Promise<void> {
  const now = sql`now()`;
  await tx
    .update(user_deletion_requests)
    .set({
      status: terminalStatus,
      target_email: null,
      requested_by_email: null,
      pylon_ticket_ref: null,
      user_id: null,
      completed_at: terminalStatus === UserDeletionRequestStatus.Completed ? now : null,
      cancelled_at: terminalStatus === UserDeletionRequestStatus.Cancelled ? now : null,
    })
    .where(eq(user_deletion_requests.id, requestId));

  await tx.execute(sql`
    UPDATE user_deletion_steps
    SET last_error_code = NULL,
      progress_json = '{}'::jsonb,
      manual_evidence_json = CASE
        WHEN manual_evidence_json IS NULL THEN NULL
        ELSE jsonb_build_object(
          'reason', '',
          'evidence', '',
          'actor_kilo_user_id', COALESCE(manual_evidence_json->>'actor_kilo_user_id', ''),
          'recorded_at', COALESCE(manual_evidence_json->>'recorded_at', '')
        )
      END
    WHERE request_id = ${requestId}
  `);

  await tx.execute(sql`
    UPDATE user_deletion_activity
    SET details_json = '{}'::jsonb
    WHERE request_id = ${requestId}
  `);
}

export async function classifyCloudSubject(
  tx: DrizzleTransaction,
  params: {
    email: string;
    currentUser: User | null;
  }
): Promise<CloudSubjectClassification> {
  if (params.currentUser) {
    return {
      resolution: UserDeletionCloudSubjectResolution.CurrentUser,
      userId: params.currentUser.id,
      proofRef: null,
    };
  }

  const tombstoneHashes = [
    hashNormalizedEmailForDeletionTombstone(params.email),
    hashNormalizedEmailForDeletionTombstone(normalizeEmail(params.email)),
  ];
  const [tombstone] = await tx
    .select({ hash: deleted_user_email_tombstones.normalized_email_hash })
    .from(deleted_user_email_tombstones)
    .where(inArray(deleted_user_email_tombstones.normalized_email_hash, tombstoneHashes))
    .limit(1);

  const hmac = await hmacDeletionEmail(params.email);
  const [completed] = await tx
    .select({ id: user_deletion_requests.id })
    .from(user_deletion_requests)
    .where(
      and(
        eq(user_deletion_requests.target_email_hmac, hmac),
        eq(user_deletion_requests.status, UserDeletionRequestStatus.Completed)
      )
    )
    .orderBy(user_deletion_requests.completed_at)
    .limit(1);

  if (completed) {
    return {
      resolution: UserDeletionCloudSubjectResolution.PriorQueueCleanup,
      userId: null,
      proofRef: completed.id,
    };
  }
  if (tombstone) {
    return {
      resolution: UserDeletionCloudSubjectResolution.LegacyIdentityUnresolved,
      userId: null,
      proofRef: 'deleted_user_email_tombstone',
    };
  }
  return {
    resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
    userId: null,
    proofRef: null,
  };
}

function isUniqueActiveTargetError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const cause = 'cause' in error ? error.cause : error;
  if (!cause || typeof cause !== 'object') return false;
  const constraint = 'constraint' in cause ? cause.constraint : undefined;
  return (
    constraint === 'UQ_user_deletion_requests_active_email_hmac' ||
    constraint === 'UQ_user_deletion_requests_active_user_id' ||
    constraint === 'UQ_user_deletion_requests_active_pylon_ticket'
  );
}

export { UserDeletionStepKey };
