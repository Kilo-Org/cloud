import { TRPCError } from '@trpc/server';
import {
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT,
} from '@/lib/cloud-agent/constants';

/**
 * A pending-upload ceiling refusal. Callers that can free capacity retry only
 * this typed refusal, never another BAD_REQUEST.
 */
export class PendingUploadQuotaRefusalError extends TRPCError {
  constructor(message: string) {
    super({ code: 'BAD_REQUEST', message });
  }
}

/** Refusal for a message that already holds its maximum attachments. */
export function pendingUploadMessageQuotaRefusal(): PendingUploadQuotaRefusalError {
  return new PendingUploadQuotaRefusalError(
    `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} attachments allowed per message`
  );
}

/** Refusal for an account that already holds its maximum pending uploads. */
export function pendingUploadAccountQuotaRefusal(): PendingUploadQuotaRefusalError {
  return new PendingUploadQuotaRefusalError(
    `Maximum ${CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT} uploads allowed per account`
  );
}
