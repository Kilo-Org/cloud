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
// canonicalization leaves them unchanged. Callers evaluate normalizeEmail on the returned
// rows, since URL parsing can also leave some non-ASCII domains unchanged.
// This predicate matches IDX_kilocode_users_noncanonical_normalized_email so both the
// count and backfill queries read only candidate rows through the partial index.
export const nonCanonicalNormalizedEmailCandidates = and(
  isNotNull(kilocode_users.normalized_email),
  sql`octet_length(${normalizedEmailDomainSql}) > length(${normalizedEmailDomainSql})`,
  sql`${normalizedEmailDomainSql} !~ '[[:space:][:cntrl:]/?#:@%]'`,
  sql`strpos(${normalizedEmailDomainSql}, chr(92)) = 0`,
  notGoneOrDeleting
);

export const emailDomainBackfillCandidates = and(
  isNull(kilocode_users.email_domain),
  notGoneOrDeleting
);
