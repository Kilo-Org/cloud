/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-known-value-widening
 * -- a Sentry transaction and its spans are external and arbitrarily shaped,
 * the scrubber must never throw on a malformed shape, and span data is an open
 * attribute map. */

import { redactNamedText, scrubEvent, scrubSpanData } from '@/lib/telemetry/sentry-scrub';

function scrubSpan(span: unknown): void {
  if (span == null || typeof span !== 'object') {
    return;
  }
  const record = span as Record<string, unknown>;
  if (typeof record.description === 'string') {
    record.description = redactNamedText(record.description);
  }
  if (record.data != null && typeof record.data === 'object') {
    record.data = scrubSpanData(record.data as Record<string, unknown>);
  }
}

/**
 * Scrub a Sentry transaction before it is sent: everything {@link scrubEvent}
 * does, plus the transaction name, the root span (`contexts.trace`), and child
 * spans. A URL attribute goes through {@link scrubSpanData}'s URL policy; the
 * name and span descriptions lose tokens, share-link credentials and the query
 * and userinfo of an embedded URL; other string attributes lose tokens and
 * queries while keeping app-set word-chain identifiers, and nested values are
 * scrubbed recursively; query, fragment, response-header and non-allowlisted
 * request-header attributes are dropped. A scrub that throws drops the
 * transaction rather than sending it partly scrubbed.
 */
export function scrubTransactionEvent<T>(event: T): T | null {
  const scrubbed = scrubEvent(event);
  try {
    if (scrubbed == null || typeof scrubbed !== 'object') {
      return scrubbed;
    }
    if ('transaction' in scrubbed && typeof scrubbed.transaction === 'string') {
      scrubbed.transaction = redactNamedText(scrubbed.transaction);
    }
    if (
      'contexts' in scrubbed &&
      scrubbed.contexts != null &&
      typeof scrubbed.contexts === 'object'
    ) {
      scrubSpan((scrubbed.contexts as Record<string, unknown>).trace);
    }
    if ('spans' in scrubbed && Array.isArray(scrubbed.spans)) {
      for (const span of scrubbed.spans) {
        scrubSpan(span);
      }
    }
    return scrubbed;
  } catch {
    // A failed scrub drops the transaction rather than sending partly
    // scrubbed span data.
    return null;
  }
}
