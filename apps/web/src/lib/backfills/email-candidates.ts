import { kilocode_users } from '@kilocode/db';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { and, isNotNull, isNull, not, or, sql } from 'drizzle-orm';

// Deletion clears both fields. Don't race it or populate them from an anonymized address.
const notGoneOrDeleting = or(
  isNull(kilocode_users.blocked_reason),
  not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))
);

export const missingNormalizedEmailCandidates = and(
  isNull(kilocode_users.normalized_email),
  notGoneOrDeleting
);

const normalizedEmailDomainSql = sql`substring(${kilocode_users.normalized_email} from '@([^@]*)$')`;

// Stored normalized addresses written before IDN domains were canonicalized keep a
// non-ASCII domain part. They are rewritten from their stored normalized address so an
// address whose primary spelling changed is not replaced by the login spelling.
// Domains carrying whitespace, URL delimiters, or control characters are skipped because
// canonicalization leaves them unchanged.
export const nonCanonicalNormalizedEmailCandidates = and(
  isNotNull(kilocode_users.normalized_email),
  sql`octet_length(${normalizedEmailDomainSql}) > length(${normalizedEmailDomainSql})`,
  sql`${normalizedEmailDomainSql} !~ ${'[[:space:][:cntrl:]/?#:@%]'}`,
  sql`strpos(${normalizedEmailDomainSql}, ${'\\'}) = 0`,
  notGoneOrDeleting
);

export const normalizedEmailBackfillCandidates = or(
  missingNormalizedEmailCandidates,
  nonCanonicalNormalizedEmailCandidates
);

export const emailDomainBackfillCandidates = and(
  isNull(kilocode_users.email_domain),
  notGoneOrDeleting
);
