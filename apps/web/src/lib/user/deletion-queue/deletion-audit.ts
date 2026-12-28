import type { SQL } from 'drizzle-orm';
import { user_deletion_activity, user_deletion_audit_events } from '@kilocode/db/schema';
import {
  type UserDeletionAuditEventType,
  type UserDeletionStepKey,
  type UserDeletionActivityDetails,
  type UserDeletionAuditDetails,
} from '@kilocode/db/schema-types';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

export type AuditWrite = {
  requestId?: string | null;
  eventType: UserDeletionAuditEventType;
  actorKiloUserId?: string | null;
  targetEmailHmac: string;
  subjectKey: string;
  details?: UserDeletionAuditDetails;
  createdAt?: SQL;
};

export type ActivityWrite = {
  requestId: string;
  stepKey?: UserDeletionStepKey | null;
  eventType: string;
  details?: UserDeletionActivityDetails;
  createdAt?: SQL;
};

export async function writeDeletionAudit(tx: DrizzleTransaction, event: AuditWrite): Promise<void> {
  await tx
    .insert(user_deletion_audit_events)
    .values({
      request_id: event.requestId ?? null,
      event_type: event.eventType,
      actor_kilo_user_id: event.actorKiloUserId ?? null,
      target_email_hmac: event.targetEmailHmac,
      subject_key: event.subjectKey,
      details_json: event.details ?? {},
      ...(event.createdAt ? { created_at: event.createdAt } : {}),
    })
    .onConflictDoNothing();
}

export async function writeDeletionAudits(
  tx: DrizzleTransaction,
  events: readonly AuditWrite[]
): Promise<void> {
  if (events.length === 0) return;
  await tx
    .insert(user_deletion_audit_events)
    .values(
      events.map(event => ({
        request_id: event.requestId ?? null,
        event_type: event.eventType,
        actor_kilo_user_id: event.actorKiloUserId ?? null,
        target_email_hmac: event.targetEmailHmac,
        subject_key: event.subjectKey,
        details_json: event.details ?? {},
        ...(event.createdAt ? { created_at: event.createdAt } : {}),
      }))
    )
    .onConflictDoNothing();
}

export async function writeDeletionActivity(
  tx: DrizzleTransaction,
  event: ActivityWrite
): Promise<void> {
  await tx.insert(user_deletion_activity).values({
    request_id: event.requestId,
    step_key: event.stepKey ?? null,
    event_type: event.eventType,
    details_json: event.details ?? {},
    ...(event.createdAt ? { created_at: event.createdAt } : {}),
  });
}

export async function writeDeletionActivities(
  tx: DrizzleTransaction,
  events: readonly ActivityWrite[]
): Promise<void> {
  if (events.length === 0) return;
  await tx.insert(user_deletion_activity).values(
    events.map(event => ({
      request_id: event.requestId,
      step_key: event.stepKey ?? null,
      event_type: event.eventType,
      details_json: event.details ?? {},
      ...(event.createdAt ? { created_at: event.createdAt } : {}),
    }))
  );
}
