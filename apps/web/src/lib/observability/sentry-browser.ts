import * as Sentry from '@sentry/nextjs';
import type { Breadcrumb, ErrorEvent } from '@sentry/nextjs';
import {
  scrubSentryBreadcrumb,
  scrubSentryEvent,
} from '@kilocode/web-shared/lib/observability/sentry-event-scrub';

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EXTENSION_SCHEMES = [
  'chrome-extension://',
  'moz-extension://',
  'safari-extension://',
  'safari-web-extension://',
];

function eventMessageText(event: ErrorEvent): string {
  const parts: string[] = [];
  if (typeof event.message === 'string') parts.push(event.message);
  if (event.logentry?.message) parts.push(event.logentry.message);
  for (const value of event.exception?.values ?? []) {
    if (value.value) parts.push(value.value);
  }
  return parts.join('\n');
}

function originatesInExtension(event: ErrorEvent): boolean {
  const values = event.exception?.values ?? [];
  const frames = values[values.length - 1]?.stacktrace?.frames ?? [];
  const originating = frames[frames.length - 1];
  if (!originating) return false;
  return [originating.filename, originating.abs_path].some(
    path => typeof path === 'string' && EXTENSION_SCHEMES.some(scheme => path.startsWith(scheme))
  );
}

export function isBenignBrowserNoise(event: ErrorEvent): boolean {
  if (eventMessageText(event).includes('ResizeObserver loop')) return true;
  return originatesInExtension(event);
}

function stripUrlQueryAndFragment(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

const BREADCRUMB_URL_FIELDS = ['from', 'to', 'url'] as const;

function stripBreadcrumbUrls(breadcrumb: Breadcrumb): Breadcrumb {
  if (!breadcrumb.data) return breadcrumb;
  const data = { ...breadcrumb.data };
  for (const field of BREADCRUMB_URL_FIELDS) {
    const value = data[field];
    if (typeof value === 'string') data[field] = stripUrlQueryAndFragment(value);
  }
  return { ...breadcrumb, data };
}

export function scrubBrowserSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  return scrubSentryBreadcrumb(stripBreadcrumbUrls(breadcrumb));
}

export function redactEmailsDeep(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (typeof value === 'string') return value.replace(EMAIL_PATTERN, '[Filtered]');
  if (value === null || typeof value !== 'object') return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const redacted: unknown[] = [];
    seen.set(value, redacted);
    for (const item of value) redacted.push(redactEmailsDeep(item, seen));
    return redacted;
  }
  const redacted: Record<string, unknown> = {};
  seen.set(value, redacted);
  for (const [key, item] of Object.entries(value)) {
    const redactedItem = redactEmailsDeep(item, seen);
    const baseKey = key.replace(EMAIL_PATTERN, '[Filtered]');
    let targetKey = baseKey;
    for (let suffix = 2; Object.hasOwn(redacted, targetKey); suffix += 1) {
      targetKey = `${baseKey}#${suffix}`;
    }
    Object.defineProperty(redacted, targetKey, {
      value: redactedItem,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return redacted;
}

export function scrubBrowserSentryEvent(event: ErrorEvent): ErrorEvent | null {
  if (isBenignBrowserNoise(event)) return null;
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(stripBreadcrumbUrls);
  delete event.user;
  if (event.request) {
    delete event.request.query_string;
    delete event.request.cookies;
    delete event.request.data;
    if (event.request.headers) {
      for (const name of Object.keys(event.request.headers)) {
        const lower = name.toLowerCase();
        if (lower === 'authorization' || lower === 'cookie' || lower.startsWith('x-api')) {
          delete event.request.headers[name];
        }
      }
    }
    if (typeof event.request.url === 'string') {
      event.request.url = stripUrlQueryAndFragment(event.request.url);
    }
  }
  const scrubbed = scrubSentryEvent(event);
  for (const value of scrubbed.exception?.values ?? []) {
    if (value.value) value.value = value.value.replace(EMAIL_PATTERN, '[Filtered]');
  }
  if (typeof scrubbed.message === 'string') {
    scrubbed.message = scrubbed.message.replace(EMAIL_PATTERN, '[Filtered]');
  }
  if (scrubbed.breadcrumbs) {
    scrubbed.breadcrumbs = redactEmailsDeep(scrubbed.breadcrumbs) as ErrorEvent['breadcrumbs'];
  }
  if (scrubbed.extra) scrubbed.extra = redactEmailsDeep(scrubbed.extra) as ErrorEvent['extra'];
  if (scrubbed.contexts) {
    scrubbed.contexts = redactEmailsDeep(scrubbed.contexts) as ErrorEvent['contexts'];
  }
  if (scrubbed.tags) scrubbed.tags = redactEmailsDeep(scrubbed.tags) as ErrorEvent['tags'];
  if (scrubbed.request?.url) {
    scrubbed.request.url = stripUrlQueryAndFragment(scrubbed.request.url);
    delete scrubbed.request.query_string;
  }
  delete scrubbed.user;
  return scrubbed;
}

export function captureBrowserException(error: unknown): void {
  Sentry.captureException(error);
}
