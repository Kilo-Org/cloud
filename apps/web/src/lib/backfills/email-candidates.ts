import { kilocode_users } from '@kilocode/db';
import { goneOrDeletingBlockedReasonSql } from '@kilocode/db/user-soft-delete';
import { and, isNull, not, or, sql } from 'drizzle-orm';

// Deletion clears both fields. Don't race it or populate them from an anonymized address.
const notGoneOrDeleting = or(
  isNull(kilocode_users.blocked_reason),
  not(goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason))
);

// Earlier releases stored the domain as lower-case Unicode instead of its ASCII A-label.
// Only domains whose labels can be canonicalized to a valid A-label are selected; malformed
// domains would stay unchanged and keep matching forever if selected. Lookup variants cover
// stored rows excluded here.
//
// The guard bounds every label to 8 characters and the whole domain to 35 characters, and applies
// the same bounds and shape checks to the NFKC form. Punycode can emit at most 7 characters per
// code point for these labels, so each encoded label stays within 63 bytes and the hostname within
// 253 bytes. Matching dot counts keep compatibility characters from introducing label separators.
// RTL and Hangul filler code points can make URL/IDNA validation reject otherwise-shaped labels,
// and labels starting with `xn--` are left to lookup variants because SQL cannot validate their
// Punycode body.
const DOMAIN_ALNUM = '[[:alnum:]]';
const DOMAIN_INNER = '[[:alnum:]\u0300-\u036f-]';
const CANONICALIZABLE_DOMAIN_PATTERN = `^(${DOMAIN_ALNUM}((${DOMAIN_INNER}*${DOMAIN_ALNUM})?)\\.)+${DOMAIN_ALNUM}((${DOMAIN_INNER}*${DOMAIN_ALNUM})?)$`;
const RTL_OR_FILLER_PATTERN = `[${String.fromCharCode(
  0x0590
)}-${String.fromCharCode(0x08ff)}${String.fromCharCode(0xfb1d)}-${String.fromCharCode(
  0xfdff
)}${String.fromCharCode(0xfe70)}-${String.fromCharCode(0xfeff)}${String.fromCodePoint(
  0x10800
)}-${String.fromCodePoint(0x10fff)}${String.fromCodePoint(0x1e800)}-${String.fromCodePoint(
  0x1efff
)}${String.fromCharCode(0x115f, 0x1160)}]`;

const normalizedEmailDomain = sql`split_part(${kilocode_users.normalized_email}, '@', -1)`;
const normalizedEmailDomainNfkc = sql`normalize(${normalizedEmailDomain}, NFKC)`;
const legacyUnicodeNormalizedEmail = sql`${kilocode_users.normalized_email} IS NOT NULL AND strpos(${kilocode_users.normalized_email}, '@') > 0 AND strpos(${normalizedEmailDomain}, '.') > 0 AND octet_length(${normalizedEmailDomain}) > char_length(${normalizedEmailDomain}) AND char_length(${normalizedEmailDomain}) <= 35 AND char_length(${normalizedEmailDomainNfkc}) <= 35 AND ${normalizedEmailDomain} !~ '[^.]{9,}' AND ${normalizedEmailDomainNfkc} !~ '[^.]{9,}' AND ${normalizedEmailDomain} ~ ${CANONICALIZABLE_DOMAIN_PATTERN} AND ${normalizedEmailDomainNfkc} ~ ${CANONICALIZABLE_DOMAIN_PATTERN} AND ${normalizedEmailDomain} !~ '(^|\\.)xn--' AND ${normalizedEmailDomainNfkc} !~ '(^|\\.)xn--' AND ${normalizedEmailDomainNfkc} ~ '[[:alpha:]]' AND char_length(${normalizedEmailDomainNfkc}) - char_length(replace(${normalizedEmailDomainNfkc}, '.', '')) = char_length(${normalizedEmailDomain}) - char_length(replace(${normalizedEmailDomain}, '.', '')) AND ${normalizedEmailDomainNfkc} !~ ${RTL_OR_FILLER_PATTERN}`;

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
