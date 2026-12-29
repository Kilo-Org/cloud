import { kilocode_users } from '@kilocode/db';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { and, isNull, not, or, sql } from 'drizzle-orm';

// Deletion clears both fields. Don't race it or populate them from an anonymized address.
const notGoneOrDeleting = or(
  isNull(kilocode_users.blocked_reason),
  not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))
);

const normalizedEmailDomain = sql`split_part(${kilocode_users.normalized_email}, '@', -1)`;

export const normalizedEmailBackfillCandidates = and(
  or(
    isNull(kilocode_users.normalized_email),
    sql`octet_length(${normalizedEmailDomain}) > char_length(${normalizedEmailDomain})`
  ),
  notGoneOrDeleting
);

export const emailDomainBackfillCandidates = and(
  isNull(kilocode_users.email_domain),
  notGoneOrDeleting
);
