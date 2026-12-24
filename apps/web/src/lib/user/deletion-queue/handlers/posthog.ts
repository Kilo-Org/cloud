import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { kilocode_users, user_deletion_steps } from '@kilocode/db/schema';
import {
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { writeDeletionActivity } from '@/lib/user/deletion-queue/deletion-audit';
import {
  USER_DELETION_DEFAULT_POSTHOG_HOST,
  USER_DELETION_ID_ONLY_CATALOG_VERSION,
  USER_DELETION_LEGACY_ID_ONLY_CATALOG_VERSION,
  USER_DELETION_POSTHOG_MAX_VERIFY_ATTEMPTS,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import {
  DeletionCryptoError,
  decryptDeletionResourceIds,
  encryptDeletionResourceIds,
} from '@/lib/user/deletion-queue/deletion-crypto';
import { hmacResourceRef } from '@/lib/user/deletion-queue/deletion-hmac';
import {
  deletionEmailsEqual,
  normalizeDeletionEmail,
} from '@/lib/user/deletion-queue/deletion-intake';
import {
  assertCurrentClaim,
  classifyResponse,
  continueIfLowTime,
  deletionFetch,
  isRecord,
  readJsonUnknown,
  requireTargetEmail,
  type DeletionHandler,
} from '@/lib/user/deletion-queue/handlers/common';
import type {
  DeletionHandlerContext,
  DeletionHandlerOutcome,
} from '@/lib/user/deletion-queue/deletion-types';

type PosthogIdentity = {
  kind: 'email' | 'user_id';
  value: string;
};

type PosthogPerson = {
  uuid: string;
  emails: string[];
  distinctIds: string[];
};

type ParsePersonsResult =
  | { kind: 'ok'; persons: PosthogPerson[]; next: string | null }
  | { kind: 'incomplete' }
  | { kind: 'missing_uuid' };

function posthogHost(): string {
  const configured = getEnvVariable('POSTHOG_HOST').trim().replace(/\/$/, '');
  return configured || USER_DELETION_DEFAULT_POSTHOG_HOST;
}

function environmentsBase(host: string, environmentId: string): string {
  return `${host}/api/environments/${encodeURIComponent(environmentId)}`;
}

function collectEmails(person: Record<string, unknown>): string[] {
  const emails = new Set<string>();
  const properties = isRecord(person.properties) ? person.properties : null;
  for (const value of [properties?.email, properties?.$email]) {
    if (typeof value === 'string' && value.includes('@')) emails.add(value);
  }
  const distinctIds = Array.isArray(person.distinct_ids) ? person.distinct_ids : [];
  for (const value of distinctIds) {
    if (typeof value === 'string' && value.includes('@')) emails.add(value);
  }
  return [...emails];
}

function parsePersons(
  payload: unknown,
  options: { distinctId?: string; email?: string } = {}
): ParsePersonsResult {
  if (!isRecord(payload) || !Array.isArray(payload.results)) return { kind: 'incomplete' };
  let next: string | null = null;
  if (payload.next !== undefined && payload.next !== null) {
    if (typeof payload.next !== 'string' || payload.next.trim().length === 0) {
      return { kind: 'incomplete' };
    }
    next = payload.next;
  }
  const byUuid = new Map<string, PosthogPerson>();
  let missingUuid = false;
  for (const entry of payload.results) {
    if (!isRecord(entry)) return { kind: 'incomplete' };
    if (
      !Array.isArray(entry.distinct_ids) ||
      entry.distinct_ids.some(value => typeof value !== 'string')
    ) {
      return { kind: 'incomplete' };
    }
    if (options.distinctId !== undefined && !entry.distinct_ids.includes(options.distinctId)) {
      continue;
    }
    const emails = collectEmails(entry);
    const targetEmail = options.email;
    if (
      targetEmail !== undefined &&
      !emails.some(email => deletionEmailsEqual(email, targetEmail))
    ) {
      continue;
    }
    const uuid = typeof entry.uuid === 'string' && entry.uuid.length > 0 ? entry.uuid : null;
    if (!uuid) {
      missingUuid = true;
      continue;
    }
    const distinctIds = Array.isArray(entry.distinct_ids)
      ? entry.distinct_ids.filter((value): value is string => typeof value === 'string')
      : [];
    const existing = byUuid.get(uuid);
    if (existing) {
      existing.emails = [...new Set([...existing.emails, ...emails])];
      existing.distinctIds = [...new Set([...existing.distinctIds, ...distinctIds])];
      continue;
    }
    byUuid.set(uuid, { uuid, emails, distinctIds });
  }
  if (missingUuid) return { kind: 'missing_uuid' };
  return { kind: 'ok', persons: [...byUuid.values()], next };
}

function validatePersonsNextUrl(next: string, host: string, environmentId: string): string | null {
  const expected = new URL(`${environmentsBase(host, environmentId)}/persons/`);
  let candidate: URL;
  try {
    candidate = new URL(next, expected);
  } catch {
    return null;
  }
  if (candidate.username || candidate.password) return null;
  if (candidate.origin !== expected.origin) return null;
  if (candidate.pathname !== expected.pathname) return null;
  candidate.hash = '';
  return candidate.href;
}

function isAcceptedBulkDelete(status: number, body: unknown, ids: string[]): boolean {
  if (status !== 202 || !isRecord(body)) return false;
  const deletionErrors = Array.isArray(body.deletion_errors) ? body.deletion_errors : null;
  const personsDeleted = typeof body.persons_deleted === 'number' ? body.persons_deleted : null;
  const personsQueued =
    typeof body.persons_queued_for_deletion === 'number' ? body.persons_queued_for_deletion : 0;
  return (
    body.persons_found === ids.length &&
    personsDeleted !== null &&
    personsDeleted + personsQueued === ids.length &&
    body.events_queued_for_deletion === true &&
    body.recordings_queued_for_deletion === true &&
    deletionErrors !== null &&
    deletionErrors.length === 0
  );
}

function posthogManual(): DeletionHandlerOutcome {
  return { kind: 'manual_action_required', errorCode: 'posthog_manual_required' };
}

function classifyPosthogResponse(response: Response): DeletionHandlerOutcome {
  if (response.status === 401 || response.status === 403) return posthogManual();
  return classifyResponse(response);
}

async function decryptCheckpoint(progress: UserDeletionTaskProgress): Promise<string[] | null> {
  if (!progress.encrypted_resource_ids) return null;
  try {
    return await decryptDeletionResourceIds(progress.encrypted_resource_ids);
  } catch (error) {
    if (error instanceof DeletionCryptoError) return null;
    throw error;
  }
}

async function saveProgress(
  context: DeletionHandlerContext,
  progress: UserDeletionTaskProgress
): Promise<DeletionHandlerOutcome | null> {
  const [updated] = await db
    .update(user_deletion_steps)
    .set({ progress_json: progress })
    .where(
      and(
        eq(user_deletion_steps.request_id, context.requestId),
        eq(user_deletion_steps.step_key, context.stepKey),
        eq(user_deletion_steps.claim_token, context.claimToken),
        eq(user_deletion_steps.status, UserDeletionStepStatus.Running)
      )
    )
    .returning({ id: user_deletion_steps.id });
  if (updated) return null;
  return { kind: 'retry', errorCode: 'claim_lost', httpStatusClass: 'error' };
}

async function recordPosthogActivity(
  requestId: string,
  eventType: string,
  resourceHmac?: string
): Promise<void> {
  await db.transaction(async tx => {
    await writeDeletionActivity(tx, {
      requestId,
      stepKey: UserDeletionStepKey.Posthog,
      eventType,
      details: resourceHmac ? { resource_hmac: resourceHmac } : {},
    });
  });
}

async function extraKiloUserIds(
  targetEmail: string | null,
  subjectUserId: string | null,
  persons: PosthogPerson[]
): Promise<string[]> {
  const extraEmails = [
    ...new Set(
      persons
        .flatMap(person =>
          person.emails.filter(
            email => targetEmail === null || !deletionEmailsEqual(email, targetEmail)
          )
        )
        .map(normalizeDeletionEmail)
    ),
  ];
  const extraDistinctIds = [
    ...new Set(
      persons.flatMap(person =>
        person.distinctIds.filter(distinctId => !subjectUserId || distinctId !== subjectUserId)
      )
    ),
  ];
  if (extraEmails.length === 0 && extraDistinctIds.length === 0) return [];
  const conditions = [
    ...(extraEmails.length > 0
      ? [inArray(sql`lower(${kilocode_users.google_user_email})`, extraEmails)]
      : []),
    ...(extraDistinctIds.length > 0 ? [inArray(kilocode_users.id, extraDistinctIds)] : []),
  ];
  const match = or(...conditions);
  if (!match) return [];
  const users = (
    await db
      .select({ id: kilocode_users.id, blocked_reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(match)
  ).filter(user => !isGoneOrDeletingBlockedReason(user.blocked_reason));
  const ids = new Set<string>();
  for (const user of users) {
    if (subjectUserId && user.id === subjectUserId) continue;
    ids.add(user.id);
  }
  return [...ids];
}

async function lookupPersons(
  context: DeletionHandlerContext,
  host: string,
  environmentId: string,
  headers: Record<string, string>,
  identity: PosthogIdentity,
  userId?: string | null
): Promise<{ persons: PosthogPerson[] } | { outcome: DeletionHandlerOutcome }> {
  const base = environmentsBase(host, environmentId);
  const merged = new Map<string, PosthogPerson>();
  const lookups: Array<{
    param: 'distinct_id' | 'email';
    value: string;
    filter: { distinctId?: string; email?: string };
  }> =
    identity.kind === 'user_id'
      ? [
          {
            param: 'distinct_id',
            value: identity.value,
            filter: { distinctId: identity.value },
          },
        ]
      : [
          { param: 'distinct_id', value: identity.value, filter: { email: identity.value } },
          { param: 'email', value: identity.value, filter: { email: identity.value } },
          ...(userId
            ? [
                {
                  param: 'distinct_id' as const,
                  value: userId,
                  filter: { distinctId: userId },
                },
              ]
            : []),
        ];
  for (const lookupQuery of lookups) {
    const visited = new Set<string>();
    let nextUrl: string | null =
      `${base}/persons/?${lookupQuery.param}=${encodeURIComponent(lookupQuery.value)}`;
    while (nextUrl) {
      const normalizedUrl = new URL(nextUrl);
      normalizedUrl.hash = '';
      const requestUrl = normalizedUrl.href;
      if (visited.has(requestUrl)) {
        return { outcome: { kind: 'needs_attention', errorCode: 'posthog_lookup_incomplete' } };
      }
      visited.add(requestUrl);

      const pageStop = continueIfLowTime(context);
      if (pageStop) return { outcome: pageStop };

      const lookup = await deletionFetch(context, requestUrl, { headers });
      if ('outcome' in lookup) return lookup;
      if (!lookup.response.ok) return { outcome: classifyPosthogResponse(lookup.response) };
      const parsed = parsePersons(await readJsonUnknown(lookup.response), lookupQuery.filter);
      if (parsed.kind === 'incomplete') {
        return { outcome: { kind: 'needs_attention', errorCode: 'posthog_lookup_incomplete' } };
      }
      if (parsed.kind === 'missing_uuid') {
        return {
          outcome: { kind: 'manual_action_required', errorCode: 'posthog_manual_required' },
        };
      }
      for (const person of parsed.persons) {
        const existing = merged.get(person.uuid);
        if (existing) {
          existing.emails = [...new Set([...existing.emails, ...person.emails])];
          existing.distinctIds = [...new Set([...existing.distinctIds, ...person.distinctIds])];
          continue;
        }
        merged.set(person.uuid, person);
      }
      if (parsed.next === null) {
        nextUrl = null;
        continue;
      }
      nextUrl = validatePersonsNextUrl(parsed.next, host, environmentId);
      if (!nextUrl) {
        return { outcome: { kind: 'needs_attention', errorCode: 'posthog_lookup_incomplete' } };
      }
    }
  }
  return { persons: [...merged.values()] };
}

function isCompletedDeletionStatus(
  entry: unknown,
  personUuid: string,
  checkpointMs: number
): boolean {
  if (!isRecord(entry)) return false;
  const createdAt =
    typeof entry.created_at === 'string' ? Date.parse(entry.created_at) : Number.NaN;
  return (
    entry.person_uuid === personUuid &&
    entry.status === 'completed' &&
    Number.isFinite(createdAt) &&
    createdAt >= checkpointMs &&
    typeof entry.delete_verified_at === 'string' &&
    entry.delete_verified_at.length > 0
  );
}

async function personsVerifiedGone(
  context: DeletionHandlerContext,
  host: string,
  environmentId: string,
  headers: Record<string, string>,
  personIds: string[],
  checkpointAt: string | undefined
): Promise<{ gone: true } | { pending: true } | { outcome: DeletionHandlerOutcome }> {
  const checkpointMs = checkpointAt ? Date.parse(checkpointAt) : Number.NaN;
  if (!Number.isFinite(checkpointMs)) {
    return { outcome: { kind: 'needs_attention', errorCode: 'posthog_checkpoint_invalid' } };
  }
  const base = environmentsBase(host, environmentId);
  for (const personId of personIds) {
    const pollStop = continueIfLowTime(context);
    if (pollStop) return { outcome: pollStop };

    const poll = await deletionFetch(context, `${base}/persons/${encodeURIComponent(personId)}/`, {
      headers,
    });
    if ('outcome' in poll) return poll;
    if (poll.response.status !== 404) {
      if (!poll.response.ok) return { outcome: classifyPosthogResponse(poll.response) };
      return { pending: true };
    }

    const statusUrl = new URL(`${base}/persons/deletion_status/`);
    statusUrl.searchParams.set('person_uuid', personId);
    statusUrl.searchParams.set('status', 'all');
    const statusPoll = await deletionFetch(context, statusUrl.toString(), { headers });
    if ('outcome' in statusPoll) return statusPoll;
    if (!statusPoll.response.ok) return { outcome: classifyPosthogResponse(statusPoll.response) };
    const body = await readJsonUnknown(statusPoll.response);
    if (!isRecord(body) || !Array.isArray(body.results)) {
      return { pending: true };
    }
    const completed = body.results.some(entry =>
      isCompletedDeletionStatus(entry, personId, checkpointMs)
    );
    if (!completed) return { pending: true };
  }
  return { gone: true };
}

async function verifyPersonsGone(
  context: DeletionHandlerContext,
  requestId: string,
  host: string,
  environmentId: string,
  headers: Record<string, string>,
  progress: UserDeletionTaskProgress,
  personIds: string[]
): Promise<DeletionHandlerOutcome> {
  if (personIds.length === 0) {
    return { kind: 'needs_attention', errorCode: 'posthog_checkpoint_invalid' };
  }

  const verified = await personsVerifiedGone(
    context,
    host,
    environmentId,
    headers,
    personIds,
    progress.checkpoint_at
  );
  if ('outcome' in verified) return verified.outcome;
  if ('gone' in verified) return { kind: 'succeeded', progress };

  const nextCount = (progress.verify_attempt_count ?? 0) + 1;
  if (nextCount <= USER_DELETION_POSTHOG_MAX_VERIFY_ATTEMPTS) {
    const nextProgress = { ...progress, verify_attempt_count: nextCount };
    const lost = await saveProgress(context, nextProgress);
    if (lost) return lost;
    return { kind: 'continue', progress: nextProgress };
  }

  const lost = await assertCurrentClaim(context);
  if (lost) return lost;
  await recordPosthogActivity(requestId, 'posthog_verify_unconfirmed');
  // PostHog runs ClickHouse event deletions in a weekly batch job (up to 1-2 weeks
  // before `delete_verified_at` is set), while `bulk_delete` 202 has already accepted
  // and queued the deletion. Do not move the step to `needs_attention` here or account
  // anonymization and customer notifications stall for weeks.
  return { kind: 'succeeded', progress };
}

export const handlePosthog: DeletionHandler = async ({ request, step, context }) => {
  const stop = continueIfLowTime(context);
  if (stop) return stop;

  let identity: PosthogIdentity;
  if (
    request.catalog_version === USER_DELETION_LEGACY_ID_ONLY_CATALOG_VERSION ||
    request.catalog_version === USER_DELETION_ID_ONLY_CATALOG_VERSION
  ) {
    if (!request.user_id) return { kind: 'needs_attention', errorCode: 'user_missing' };
    identity = { kind: 'user_id', value: request.user_id };
  } else {
    const emailOrOutcome = requireTargetEmail(request);
    if (typeof emailOrOutcome !== 'string') return emailOrOutcome;
    identity = { kind: 'email', value: emailOrOutcome };
  }

  const apiKey = (await readServerSecret('POSTHOG_PERSONAL_API_KEY').catch(() => '')).trim();
  const environmentId = getEnvVariable('POSTHOG_ENVIRONMENT_ID').trim();
  if (!apiKey || !environmentId) return posthogManual();

  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  const host = posthogHost();
  let progress = step.progress_json;

  if (progress.provider_ref && progress.provider_ref !== 'reserved') {
    const personIds = await decryptCheckpoint(progress);
    if (!personIds) {
      return { kind: 'needs_attention', errorCode: 'posthog_checkpoint_invalid' };
    }
    return verifyPersonsGone(
      context,
      request.id,
      host,
      environmentId,
      headers,
      progress,
      personIds
    );
  }

  let personIds: string[] = [];
  if (progress.encrypted_resource_ids) {
    const decrypted = await decryptCheckpoint(progress);
    if (!decrypted) {
      return { kind: 'needs_attention', errorCode: 'posthog_checkpoint_invalid' };
    }
    personIds = decrypted;
  }

  const lookup = await lookupPersons(
    context,
    host,
    environmentId,
    headers,
    identity,
    request.user_id
  );
  if ('outcome' in lookup) return lookup.outcome;

  if (lookup.persons.length === 0) {
    if (progress.provider_ref !== 'reserved') {
      return { kind: 'not_applicable' };
    }
    if (personIds.length === 0) {
      return { kind: 'needs_attention', errorCode: 'posthog_checkpoint_invalid' };
    }
    return verifyPersonsGone(
      context,
      request.id,
      host,
      environmentId,
      headers,
      progress,
      personIds
    );
  }

  const extraUserIds = await extraKiloUserIds(
    identity.kind === 'email' ? identity.value : null,
    request.user_id,
    lookup.persons
  );
  for (const userId of extraUserIds) {
    await recordPosthogActivity(
      request.id,
      'posthog_shared_identity',
      await hmacResourceRef(userId)
    );
  }
  if (extraUserIds.length > 0) {
    return { kind: 'needs_attention', errorCode: 'posthog_shared_identity' };
  }

  personIds = [...new Set(lookup.persons.map(person => person.uuid))];

  progress = {
    ...progress,
    provider_ref: 'reserved',
    encrypted_resource_ids: await encryptDeletionResourceIds(personIds),
    checkpoint_at: progress.checkpoint_at ?? new Date().toISOString(),
  };
  const lostAfterReserve = await saveProgress(context, progress);
  if (lostAfterReserve) return lostAfterReserve;

  const submitStop = continueIfLowTime(context);
  if (submitStop) return submitStop;

  const lostBeforeSubmit = await assertCurrentClaim(context);
  if (lostBeforeSubmit) return lostBeforeSubmit;

  const checkpointAt = new Date().toISOString();
  const submit = await deletionFetch(
    context,
    `${environmentsBase(host, environmentId)}/persons/bulk_delete/`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ids: personIds,
        delete_events: true,
        delete_recordings: true,
        keep_person: false,
      }),
    }
  );
  if ('outcome' in submit) return submit.outcome;
  if (submit.response.status === 401 || submit.response.status === 403) return posthogManual();
  if (
    submit.response.status === 429 ||
    submit.response.status === 408 ||
    submit.response.status >= 500
  ) {
    return classifyResponse(submit.response);
  }

  const accepted = await readJsonUnknown(submit.response);
  if (!isAcceptedBulkDelete(submit.response.status, accepted, personIds)) {
    return { kind: 'needs_attention', errorCode: 'posthog_acceptance_incomplete' };
  }

  const providerRef =
    isRecord(accepted) && typeof accepted.id === 'string'
      ? accepted.id
      : isRecord(accepted) && typeof accepted.request_id === 'string'
        ? accepted.request_id
        : 'submitted';
  progress = {
    ...progress,
    provider_ref: providerRef,
    encrypted_resource_ids: await encryptDeletionResourceIds(personIds),
    checkpoint_at: checkpointAt,
  };
  const lostAfterConfirm = await saveProgress(context, progress);
  if (lostAfterConfirm) return lostAfterConfirm;

  return verifyPersonsGone(context, request.id, host, environmentId, headers, progress, personIds);
};
