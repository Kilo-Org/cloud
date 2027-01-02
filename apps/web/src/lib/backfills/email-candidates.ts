import { kilocode_users, legacyUnicodeNormalizedEmailSql } from '@kilocode/db';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { and, isNull, not, or } from 'drizzle-orm';

// Deletion clears both fields. Don't race it or populate them from an anonymized address.
const notGoneOrDeleting = or(
  isNull(kilocode_users.blocked_reason),
  not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))
);

const legacyUnicodeNormalizedEmail = legacyUnicodeNormalizedEmailSql(
  kilocode_users.normalized_email
);

/** Rows with no stored normalized address, matching the existing partial index. */
export const missingNormalizedEmailCandidates = and(
  isNull(kilocode_users.normalized_email),
  notGoneOrDeleting
);

/** Stored Unicode domains written before canonicalization, queried separately from missing rows. */
export const legacyUnicodeNormalizedEmailCandidates = and(
  legacyUnicodeNormalizedEmail,
  notGoneOrDeleting
);

export const normalizedEmailBackfillCandidates = and(
  or(isNull(kilocode_users.normalized_email), legacyUnicodeNormalizedEmail),
  notGoneOrDeleting
);

export const emailDomainBackfillCandidates = and(
  isNull(kilocode_users.email_domain),
  notGoneOrDeleting
);
