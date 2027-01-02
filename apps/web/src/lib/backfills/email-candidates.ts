import { kilocode_users } from '@kilocode/db';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { and, isNull, not, or, sql } from 'drizzle-orm';

// Deletion clears both fields. Don't race it or populate them from an anonymized address.
const notGoneOrDeleting = or(
  isNull(kilocode_users.blocked_reason),
  not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))
);

// Earlier releases stored the domain as lower-case Unicode instead of its ASCII A-label.
// Only domains whose labels have a shape IDNA canonicalization accepts can become an A-label;
// malformed dotted domains would stay unchanged and keep matching forever if selected. The
// guard also leaves mixed Punycode/Unicode and overlong labels to lookups' Unicode variants.
const DOMAIN_LABEL_CHARS = '[:alnum:]\u0300-\u036f';
const CANONICALIZABLE_DOMAIN_PATTERN = `^([${DOMAIN_LABEL_CHARS}]([${DOMAIN_LABEL_CHARS}-]*[${DOMAIN_LABEL_CHARS}])?\\.)+[${DOMAIN_LABEL_CHARS}][${DOMAIN_LABEL_CHARS}-]*[${DOMAIN_LABEL_CHARS}]$`;
const normalizedEmailDomain = sql`split_part(${kilocode_users.normalized_email}, '@', -1)`;
const legacyUnicodeNormalizedEmail = sql`${kilocode_users.normalized_email} IS NOT NULL AND strpos(${normalizedEmailDomain}, '.') > 0 AND octet_length(${normalizedEmailDomain}) > char_length(${normalizedEmailDomain}) AND char_length(${normalizedEmailDomain}) <= 253 AND ${normalizedEmailDomain} ~ '[[:alpha:]]' AND ${normalizedEmailDomain} !~ '(^|\\.)xn--' AND ${normalizedEmailDomain} !~ '[^.]{64,}' AND ${normalizedEmailDomain} ~ ${CANONICALIZABLE_DOMAIN_PATTERN}`;

export const normalizedEmailBackfillCandidates = and(
  or(isNull(kilocode_users.normalized_email), legacyUnicodeNormalizedEmail),
  notGoneOrDeleting
);

export const emailDomainBackfillCandidates = and(
  isNull(kilocode_users.email_domain),
  notGoneOrDeleting
);
