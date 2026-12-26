import { eq, or, sql } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import type { UserDeletionTaskProgress } from '@kilocode/db/schema-types';
import { isSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import { writeDeletionActivities } from '@/lib/user/deletion-queue/deletion-audit';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import {
  deletionEmailsEqual,
  normalizeDeletionEmail,
} from '@/lib/user/deletion-queue/deletion-intake';
import {
  asNonEmptyString,
  classifyResponse,
  continueIfLowTime,
  incrementProcessed,
  isRecord,
  requireTargetEmail,
  shouldStopStarting,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import {
  pylonConfig,
  pylonJson,
  pylonRequest,
} from '@/lib/user/deletion-queue/handlers/pylon-client';

type PylonContact = {
  id: string;
  emails: string[];
};

export const PYLON_CONTACT_DELETE_CONCURRENCY = 5;

function attachProgress(
  outcome: DeletionHandlerOutcome,
  progress: UserDeletionTaskProgress
): DeletionHandlerOutcome {
  if (
    outcome.kind === 'retry' ||
    outcome.kind === 'rate_limited' ||
    outcome.kind === 'needs_attention'
  ) {
    return { ...outcome, progress };
  }
  return outcome;
}

function collectContactEmails(contact: Record<string, unknown>): string[] {
  const emails = new Set<string>();
  const primary = asNonEmptyString(contact.email);
  if (primary) emails.add(primary);
  if (Array.isArray(contact.emails)) {
    for (const value of contact.emails) {
      if (typeof value === 'string' && value) emails.add(value);
      if (isRecord(value)) {
        const nested = asNonEmptyString(value.email) ?? asNonEmptyString(value.address);
        if (nested) emails.add(nested);
      }
    }
  }
  return [...emails];
}

function contactEntries(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return null;
  if (!('data' in payload) || payload.data == null) return [];
  const data = payload.data;
  if (Array.isArray(data)) return data;
  if (isRecord(data) && Array.isArray(data.contacts)) return data.contacts;
  return null;
}

function parseContacts(
  payload: unknown
): { contacts: PylonContact[]; cursor: string | null } | null {
  const list = contactEntries(payload);
  if (!list) return null;

  const contacts: PylonContact[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) return null;
    const id = asNonEmptyString(entry.id);
    if (!id) return null;
    contacts.push({ id, emails: collectContactEmails(entry) });
  }

  const pagination = isRecord(payload) && isRecord(payload.pagination) ? payload.pagination : null;
  const cursor =
    (pagination ? asNonEmptyString(pagination.cursor) : null) ??
    (isRecord(payload) ? asNonEmptyString(payload.cursor) : null);
  const hasNext =
    pagination && typeof pagination.has_next_page === 'boolean'
      ? pagination.has_next_page
      : Boolean(cursor);
  return { contacts, cursor: hasNext ? cursor : null };
}

async function kiloUsersForEmails(emails: string[]): Promise<Array<{ id: string; email: string }>> {
  const normalized = [...new Set(emails.map(normalizeDeletionEmail))];
  if (normalized.length === 0) return [];
  const match = or(
    ...normalized.map(email => eq(sql`lower(${kilocode_users.google_user_email})`, email))
  );
  if (!match) return [];
  const users = await db
    .select({
      id: kilocode_users.id,
      google_user_email: kilocode_users.google_user_email,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(match);
  return users
    .filter(user => !isSoftDeletedBlockedReason(user.blocked_reason))
    .map(user => ({ id: user.id, email: normalizeDeletionEmail(user.google_user_email) }));
}

export const handlePylonContact: DeletionHandler = async ({ request, step, context }) => {
  const stop = continueIfLowTime(context, step.progress_json);
  if (stop) return stop;

  const emailOrOutcome = requireTargetEmail(request);
  if (typeof emailOrOutcome !== 'string') return emailOrOutcome;

  const config = await pylonConfig();
  if (!('apiKey' in config)) return config;

  const cursor = step.progress_json.cursor;
  const searchBody: Record<string, unknown> = {
    filter: { field: 'email', operator: 'equals', value: emailOrOutcome },
    limit: USER_DELETION_RESOURCE_BATCH_SIZE,
  };
  if (cursor) searchBody.cursor = cursor;

  const search = await pylonRequest(context, config.apiKey, '/contacts/search', {
    method: 'POST',
    body: JSON.stringify(searchBody),
  });
  if ('outcome' in search) return search.outcome;
  const searchJson = await pylonJson(search.response);
  if ('outcome' in searchJson) return searchJson.outcome;

  const parsed = parseContacts(searchJson.payload);
  if (!parsed) {
    return { kind: 'needs_attention', errorCode: 'pylon_contact_lookup_incomplete' };
  }

  const startedEmpty =
    (step.progress_json.processed_count ?? 0) === 0 && !cursor && parsed.contacts.length === 0;
  if (parsed.contacts.length === 0 && !parsed.cursor) {
    return startedEmpty
      ? { kind: 'not_applicable' }
      : {
          kind: 'succeeded',
          progress: { processed_count: step.progress_json.processed_count, clean_pass: true },
        };
  }

  // The search filter is Pylon's to apply. A contact that does not show the target
  // address is not proven to be this person, so nothing in the batch is deleted.
  if (
    parsed.contacts.some(
      contact => !contact.emails.some(email => deletionEmailsEqual(email, emailOrOutcome))
    )
  ) {
    return { kind: 'needs_attention', errorCode: 'pylon_contact_lookup_incomplete' };
  }

  const extras = parsed.contacts.flatMap(contact =>
    contact.emails.filter(email => !deletionEmailsEqual(email, emailOrOutcome))
  );
  const kiloUsers = await kiloUsersForEmails(extras);
  if (kiloUsers.some(user => user.id !== request.user_id)) {
    return { kind: 'needs_attention', errorCode: 'pylon_contact_shared_identity' };
  }
  const known = new Set(kiloUsers.map(user => user.email));
  const unknownExtras = extras.filter(extra => !known.has(normalizeDeletionEmail(extra)));
  if (unknownExtras.length > 0) {
    const activities = await Promise.all(
      unknownExtras.map(async extra => ({
        requestId: request.id,
        stepKey: context.stepKey,
        eventType: 'pylon_contact_extra_email',
        details: { resource_hmac: await hmacDeletionEmail(normalizeDeletionEmail(extra)) },
      }))
    );
    await db.transaction(async tx => {
      await writeDeletionActivities(tx, activities);
    });
  }

  const batch = parsed.contacts.slice(0, USER_DELETION_RESOURCE_BATCH_SIZE);
  let progress = step.progress_json;
  let deleted = 0;
  let nextIndex = 0;
  let stopped = false;
  const failures: Array<{ index: number; outcome: DeletionHandlerOutcome }> = [];

  const deleteContact = async (contact: PylonContact): Promise<DeletionHandlerOutcome | null> => {
    const remove = await pylonRequest(
      context,
      config.apiKey,
      `/contacts/${encodeURIComponent(contact.id)}`,
      { method: 'DELETE' }
    );
    if ('outcome' in remove) return remove.outcome;
    if (!remove.response.ok && remove.response.status !== 404) {
      return classifyResponse(remove.response);
    }
    return null;
  };

  const worker = async (): Promise<void> => {
    while (failures.length === 0 && !stopped) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= batch.length) return;
      if (shouldStopStarting(context)) {
        stopped = true;
        return;
      }

      const failure = await deleteContact(batch[index]);
      if (failure) {
        failures.push({ index, outcome: failure });
        return;
      }
      deleted += 1;
      progress = incrementProcessed(progress);
    }
  };

  const concurrency = Math.min(PYLON_CONTACT_DELETE_CONCURRENCY, batch.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  if (failures.length > 0) {
    const firstFailure = failures.reduce((best, failure) =>
      failure.index < best.index ? failure : best
    );
    return deleted > 0 ? attachProgress(firstFailure.outcome, progress) : firstFailure.outcome;
  }
  if (stopped) return { kind: 'continue', progress };

  if (deleted > 0) {
    return {
      kind: 'continue',
      progress: { processed_count: progress.processed_count, clean_pass: false },
    };
  }
  if (parsed.cursor) {
    return { kind: 'continue', progress: { ...progress, cursor: parsed.cursor } };
  }
  return {
    kind: 'succeeded',
    progress: { processed_count: progress.processed_count, clean_pass: true },
  };
};
