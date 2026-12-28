/**
 * Normalizes free text before it is stored or logged and redacts pasted email
 * addresses. Kept dependency-free so both audit storage and operational error
 * scrubbing can share the exact same matcher.
 */

/**
 * PostgreSQL refuses U+0000 in `jsonb` and `text`, and lone surrogates are
 * invalid JSONB Unicode, so one malformed staff-typed reason would fail the
 * insert and leave the action without its durable row. Every stored string
 * is normalized to well-formed Unicode with control characters dropped
 * (tab and newline survive, as ordinary prose). Normalization runs before
 * any redaction, so removal cannot reconstitute a redacted address.
 */
export function withoutNul(text: string): string {
  const wellFormed =
    typeof text.toWellFormed === 'function'
      ? text.toWellFormed()
      : text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
  return (
    wellFormed
      .normalize('NFC')
      // oxlint-disable-next-line no-control-regex -- intentionally stripping C0/C1 control chars before audit storage
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
  );
}

// A local part starts with a letter or a digit, so punctuation that precedes a
// pasted address in prose stays in the text: brackets, quotes, an ellipsis, a
// dash, a question or exclamation mark, and a slash. Everything after that first
// character is replaced, whatever it is, so no fragment of the local part
// survives.
const EMAIL_ADDRESS_PATTERN = /[\p{L}\p{N}][^\s@]*@[^\s@]+\.[\p{L}\p{M}]{2,}/gu;

/** Operator free text stored in an audit row is bounded before it is scanned or stored. */
export const MAX_AUDIT_TEXT_CHARS = 4096;

/**
 * Replaces email addresses in operator-typed free text, such as the reason an
 * admin gives for a refund. Apply it at the boundary where operator text enters
 * and use the result for every record written from it: the audit table is
 * browsable by every platform admin, and the target user records hold block
 * reason, admin note and credit transaction description that admins read too.
 *
 * The domain match accepts Unicode letters and combining marks and requires a
 * dotted domain of at least two letters: an intranet host without a dot, and a
 * bracketed IP literal, are not treated as customer addresses and stay in the
 * text.
 */
export function redactEmailAddressesInAuditText(text: string): string {
  // Normalize first, then redact BEFORE slicing to the stored bound: an
  // address straddling the bound must match whole, or the surviving
  // fragment (too few domain letters for the pattern) would be stored
  // unredacted. The scan input stays bounded: the stored prefix plus the
  // rest of the whitespace-delimited token that straddles the bound, capped
  // at twice the bound so the scan cannot grow with unbounded input.
  const normalized = withoutNul(text);
  let scanEnd = Math.min(normalized.length, MAX_AUDIT_TEXT_CHARS);
  while (
    scanEnd < normalized.length &&
    scanEnd < MAX_AUDIT_TEXT_CHARS * 2 &&
    !/\s/.test(normalized.charAt(scanEnd))
  ) {
    scanEnd += 1;
  }
  const redacted = normalized.slice(0, scanEnd).replace(EMAIL_ADDRESS_PATTERN, '[redacted-email]');
  const sliced = redacted.slice(0, MAX_AUDIT_TEXT_CHARS);
  if (redacted.length <= MAX_AUDIT_TEXT_CHARS) return sliced;
  // The bound cut inside a token: if that token carries an `@`, it is a
  // truncated address fragment (its domain was cut too short to match), so
  // drop the fragment instead of storing part of an address.
  const tail = /[^\s]*$/.exec(sliced)?.[0] ?? '';
  return tail.includes('@') ? sliced.slice(0, sliced.length - tail.length) : sliced;
}
