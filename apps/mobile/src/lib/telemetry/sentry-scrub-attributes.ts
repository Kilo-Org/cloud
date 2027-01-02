/** Shared attribute-map scrubbing for Sentry events, spans, and breadcrumbs. */

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns,
 * anti-slop/no-known-value-widening -- Sentry payloads are external and
 * arbitrarily shaped, so attribute maps and values are opaque and must never
 * throw on a malformed shape. */

import { TRPC_PATH } from '@/lib/telemetry/request-target';
import { redactString, redactValue } from '@/lib/telemetry/sentry-redact';
import { isAllowedRequestHeader } from '@/lib/telemetry/sentry-scrub-request';
import { scrubUrl } from '@/lib/telemetry/sentry-url-policy';

/**
 * A tRPC origin prefix: empty for a relative path, or one `scheme://authority`
 * with no path segments before `/api/trpc/`.
 */
const TRPC_URL_PREFIX_PATTERN = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]+)?$/u;

/**
 * A comma-separated list of dotted tRPC procedures. Each segment starts
 * lowercase and continues with ASCII letters or digits; the separators keep
 * every quantifier disjoint, so matching stays linear.
 */
const TRPC_PROCEDURE_LIST_PATTERN =
  /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*(?:,[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*)*$/u;

/**
 * Split a URL into the tRPC path prefix and its procedure list when it is a
 * strict single-segment `/api/trpc/<procedureList>` URL. A URL with any extra
 * path segment before `/api/trpc/` or after the list is not a tRPC URL here.
 */
function splitTrpcUrl(url: string): { prefix: string; procedure: string } | undefined {
  const index = url.indexOf(TRPC_PATH);
  if (index === -1) {
    return undefined;
  }
  const origin = url.slice(0, index);
  const procedure = url.slice(index + TRPC_PATH.length);
  if (!TRPC_URL_PREFIX_PATTERN.test(origin) || !TRPC_PROCEDURE_LIST_PATTERN.test(procedure)) {
    return undefined;
  }
  return { prefix: `${origin}${TRPC_PATH}`, procedure };
}

/**
 * The URL form telemetry carries: {@link scrubUrl}, with long opaque runs
 * replaced by `[redacted]`. Word-chain identifiers stay readable only in the
 * procedure list of a strict `/api/trpc/<procedureList>` URL; the origin prefix
 * and every other URL never keep them.
 */
export function redactUrlText(url: unknown): string {
  const scrubbed = scrubUrl(url);
  const trpc = splitTrpcUrl(scrubbed);
  if (trpc === undefined) {
    return redactString(scrubbed, false);
  }
  return `${redactString(trpc.prefix, false)}${redactString(trpc.procedure, true)}`;
}

/**
 * The text form for a tRPC procedure reported in error metadata: a strict
 * procedure list keeps its app-set word-chain identifiers readable, while a
 * URL, path, or any other value is scrubbed and redacted without that
 * exemption.
 */
export function redactTrpcProcedureText(value: unknown): string {
  const scrubbed = scrubUrl(value);
  return redactString(scrubbed, TRPC_PROCEDURE_LIST_PATTERN.test(scrubbed));
}

/**
 * {@link redactString} for a text that names app code, such as a span
 * description or a transaction name: a word chain stays readable, and an
 * embedded URL is reduced to its origin and path.
 */
export function redactNamedText(text: string): string {
  return redactString(text, true);
}

/** Span/crumb attributes whose value is a URL or a path. */
const URL_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  'url',
  'http.url',
  'url.full',
  'http.target',
  'url.path',
  'deeplink.url',
]);

/** Breadcrumb URL fields, which also carry navigation origins and targets. */
const BREADCRUMB_URL_FIELDS: ReadonlySet<string> = new Set([...URL_ATTRIBUTE_KEYS, 'from', 'to']);

/** Attributes that carry only a query string or a fragment. */
const QUERY_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  'http.query',
  'url.query',
  'http.fragment',
  'url.fragment',
]);

const REQUEST_HEADER_PREFIX = 'http.request.header.';
const RESPONSE_HEADER_PREFIX = 'http.response.header.';

/**
 * True for an attribute that is dropped rather than scrubbed: a query or
 * fragment field, any response header, and any request header outside the
 * allow-list.
 */
function isDroppedAttribute(key: string): boolean {
  if (QUERY_ATTRIBUTE_KEYS.has(key) || key.startsWith(RESPONSE_HEADER_PREFIX)) {
    return true;
  }
  return (
    key.startsWith(REQUEST_HEADER_PREFIX) &&
    !isAllowedRequestHeader(key.slice(REQUEST_HEADER_PREFIX.length))
  );
}

type AttributeScrubOptions = {
  urlFields: ReadonlySet<string>;
  keepIdentifiers: boolean;
  pathSection: string;
};

function scrubAttributeMap(
  data: Record<string, unknown>,
  options: AttributeScrubOptions
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!isDroppedAttribute(key)) {
      if (options.urlFields.has(key)) {
        result[key] = redactUrlText(value);
      } else if (typeof value === 'string') {
        result[key] = options.keepIdentifiers ? redactNamedText(value) : redactString(value, false);
      } else {
        result[key] = redactValue(value, new WeakMap(), [options.pathSection, key]);
      }
    }
  }
  return result;
}

/**
 * Scrub one open attribute map (a span's `data` or a trace context's `data`):
 * URLs go through {@link redactUrlText}, query/fragment/header attributes are
 * dropped, other strings through {@link redactNamedText}, and nested values
 * through {@link redactValue}.
 */
export function scrubSpanData(data: Record<string, unknown>): Record<string, unknown> {
  return scrubAttributeMap(data, {
    urlFields: URL_ATTRIBUTE_KEYS,
    keepIdentifiers: true,
    pathSection: 'span',
  });
}

/** Scrub a breadcrumb's `data` map with the breadcrumb URL field policy. */
export function scrubBreadcrumbData(data: Record<string, unknown>): Record<string, unknown> {
  return scrubAttributeMap(data, {
    urlFields: BREADCRUMB_URL_FIELDS,
    keepIdentifiers: false,
    pathSection: 'breadcrumb',
  });
}
