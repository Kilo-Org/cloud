import { kilocode_users } from '@kilocode/db';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { and, isNull, not, or } from 'drizzle-orm';

// Deletion clears both fields. Don't race it or populate them from an anonymized address.
const notGoneOrDeleting = or(
  isNull(kilocode_users.blocked_reason),
  not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))
);

export const normalizedEmailBackfillCandidates = and(
  isNull(kilocode_users.normalized_email),
  notGoneOrDeleting
);

export const emailDomainBackfillCandidates = and(
  isNull(kilocode_users.email_domain),
  notGoneOrDeleting
);
