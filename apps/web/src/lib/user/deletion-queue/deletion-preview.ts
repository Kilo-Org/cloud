import { and, inArray, isNotNull, sql } from 'drizzle-orm';
import { kilocode_users, user_deletion_requests, type User } from '@kilocode/db/schema';
import { isSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findLiveSoftDeleteSubscriptions } from '@/lib/user';
import { hmacDeletionEmail, readDeletionHmacKey } from '@/lib/user/deletion-queue/deletion-hmac';
import {
  classifyProtectedIdentity,
  DeletionRefusalCode,
  type DeletionActorIdentity,
  previewDeletionTargets,
  type DeletionPreviewAccepted,
  type DeletionPreviewEntry,
  type DeletionPreviewRejected,
  type DeletionRefusalCode as RefusalCode,
} from '@/lib/user/deletion-queue/deletion-intake';
import { ACTIVE_REQUEST_STATUSES } from '@/lib/user/deletion-queue/deletion-types';

export const DeletionInspectWarning = {
  KiloPassActive: 'kilo_pass_active',
  KiloclawSubscriptionActive: 'kiloclaw_subscription_active',
  ResolvesAtPreflight: 'resolves_at_preflight',
} as const;

export type DeletionInspectAccepted = {
  ok: true;
  email: string;
  pylonTicket: string | null;
  warnings: string[];
  userId: string | null;
};

export type DeletionInspectResult = {
  accepted: DeletionInspectAccepted[];
  rejected: DeletionPreviewRejected[];
};

type PendingEmailTarget = {
  index: number;
  target: DeletionPreviewAccepted;
  user: User | null;
};

type PendingTicketTarget = {
  index: number;
  target: DeletionPreviewAccepted;
  normalizedTicket: string;
};

function normalizePylonTicket(ticket: string): string {
  return ticket.replace(/^#/, '');
}

export async function inspectDeletionTargets(
  entries: DeletionPreviewEntry[],
  actor?: DeletionActorIdentity | null
): Promise<DeletionInspectResult> {
  const local = previewDeletionTargets(entries);
  if (local.accepted.length === 0) {
    return { accepted: [], rejected: local.rejected };
  }

  const results: Array<DeletionInspectAccepted | DeletionPreviewRejected | undefined> = new Array(
    local.accepted.length
  );
  const seenEmails = new Set<string>();
  const emailTargetIndices: number[] = [];
  const ticketOnlyIndices: number[] = [];

  for (let index = 0; index < local.accepted.length; index++) {
    const target = local.accepted[index];
    if (!target.email) {
      ticketOnlyIndices.push(index);
      continue;
    }
    if (seenEmails.has(target.email)) {
      results[index] = rejectTarget(target, DeletionRefusalCode.DuplicateEntry);
      continue;
    }
    seenEmails.add(target.email);
    emailTargetIndices.push(index);
  }

  let pendingEmails: PendingEmailTarget[] = [];
  if (emailTargetIndices.length > 0) {
    const users = await loadCurrentUsersByEmails(
      emailTargetIndices.map(index => local.accepted[index].email)
    );
    const usersByEmail = new Map<string, User[]>();
    for (const user of users) {
      const email = user.google_user_email.toLowerCase();
      const matches = usersByEmail.get(email);
      if (matches) {
        matches.push(user);
      } else {
        usersByEmail.set(email, [user]);
      }
    }

    for (const index of emailTargetIndices) {
      const target = local.accepted[index];
      const matches = usersByEmail.get(target.email) ?? [];
      if (matches.length > 1) {
        results[index] = rejectTarget(target, DeletionRefusalCode.AmbiguousCloudIdentity);
        continue;
      }

      const user = matches[0] ?? null;
      const protectedCode = classifyProtectedIdentity({ email: target.email, user, actor });
      if (protectedCode) {
        results[index] = rejectTarget(target, protectedCode);
        continue;
      }

      pendingEmails.push({ index, target, user });
    }
  }

  if (pendingEmails.length > 0) {
    const hmacKey = await readDeletionHmacKey();
    const hmacs = await Promise.all(
      pendingEmails.map(pending => hmacDeletionEmail(pending.target.email, hmacKey))
    );
    const activeHmacs = await findActiveRequestEmailHmacs(hmacs);
    pendingEmails = pendingEmails.filter((pending, index) => {
      if (activeHmacs.has(hmacs[index])) {
        results[pending.index] = rejectTarget(pending.target, DeletionRefusalCode.AlreadyActive);
        return false;
      }
      return true;
    });
  }

  const ticketTargets: PendingTicketTarget[] = [];
  for (const index of ticketOnlyIndices) {
    const target = local.accepted[index];
    if (!target.pylonTicket) {
      results[index] = rejectTarget(target, DeletionRefusalCode.MalformedEmail);
      continue;
    }
    ticketTargets.push({
      index,
      target,
      normalizedTicket: normalizePylonTicket(target.pylonTicket),
    });
  }
  for (const pending of pendingEmails) {
    if (!pending.target.pylonTicket) continue;
    ticketTargets.push({
      index: pending.index,
      target: pending.target,
      normalizedTicket: normalizePylonTicket(pending.target.pylonTicket),
    });
  }

  const activeTickets =
    ticketTargets.length > 0
      ? await findActiveRequestPylonTickets([
          ...new Set(ticketTargets.map(ticketTarget => ticketTarget.normalizedTicket)),
        ])
      : new Set<string>();

  for (const index of ticketOnlyIndices) {
    const target = local.accepted[index];
    if (!target.pylonTicket) continue;
    if (activeTickets.has(normalizePylonTicket(target.pylonTicket))) {
      results[index] = rejectTarget(target, DeletionRefusalCode.TicketAlreadyActive);
      continue;
    }
    results[index] = {
      ok: true,
      email: '',
      pylonTicket: target.pylonTicket,
      warnings: [DeletionInspectWarning.ResolvesAtPreflight],
      userId: null,
    };
  }

  pendingEmails = pendingEmails.filter(pending => {
    if (
      pending.target.pylonTicket &&
      activeTickets.has(normalizePylonTicket(pending.target.pylonTicket))
    ) {
      results[pending.index] = rejectTarget(
        pending.target,
        DeletionRefusalCode.TicketAlreadyActive
      );
      return false;
    }
    return true;
  });

  const subscriptionUserIds = [
    ...new Set(
      pendingEmails
        .map(pending => pending.user?.id)
        .filter((userId): userId is string => Boolean(userId))
    ),
  ];
  const subscriptionBlockers = await findLiveSoftDeleteSubscriptions(subscriptionUserIds, db);

  for (const pending of pendingEmails) {
    const warnings: string[] = [];
    const user = pending.user;
    if (user) {
      const blocker = subscriptionBlockers.get(user.id);
      if (blocker) {
        warnings.push(
          blocker.kind === 'kilo_pass'
            ? DeletionInspectWarning.KiloPassActive
            : DeletionInspectWarning.KiloclawSubscriptionActive
        );
      }
    }

    results[pending.index] = {
      ok: true,
      email: pending.target.email,
      pylonTicket: pending.target.pylonTicket,
      warnings,
      userId: user?.id ?? null,
    };
  }

  const accepted: DeletionInspectAccepted[] = [];
  const rejected: DeletionPreviewRejected[] = [...local.rejected];
  for (const result of results) {
    if (!result) continue;
    if (result.ok) {
      accepted.push(result);
    } else {
      rejected.push(result);
    }
  }

  return { accepted, rejected };
}

function rejectTarget(target: DeletionPreviewAccepted, code: RefusalCode): DeletionPreviewRejected {
  return {
    ok: false,
    email: target.email,
    pylonTicket: target.pylonTicket,
    code,
  };
}

async function loadCurrentUsersByEmails(emails: string[]): Promise<User[]> {
  const users = await db
    .select()
    .from(kilocode_users)
    .where(inArray(sql`lower(${kilocode_users.google_user_email})`, emails));
  return users.filter(user => !isSoftDeletedBlockedReason(user.blocked_reason));
}

async function findActiveRequestPylonTickets(tickets: string[]): Promise<Set<string>> {
  const normalized = sql`regexp_replace(${user_deletion_requests.pylon_ticket_ref}, '^#', '')`;
  const rows = await db
    .select({ ticket: normalized })
    .from(user_deletion_requests)
    .where(
      and(
        isNotNull(user_deletion_requests.pylon_ticket_ref),
        inArray(normalized, tickets),
        inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES)
      )
    );
  return new Set(
    rows.map(row => row.ticket).filter((ticket): ticket is string => typeof ticket === 'string')
  );
}

async function findActiveRequestEmailHmacs(hmacs: string[]): Promise<Set<string>> {
  const rows = await db
    .select({ hmac: user_deletion_requests.target_email_hmac })
    .from(user_deletion_requests)
    .where(
      and(
        inArray(user_deletion_requests.target_email_hmac, hmacs),
        inArray(user_deletion_requests.status, ACTIVE_REQUEST_STATUSES)
      )
    );
  return new Set(
    rows.map(row => row.hmac).filter((hmac): hmac is string => typeof hmac === 'string')
  );
}
