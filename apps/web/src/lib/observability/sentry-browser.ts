import * as Sentry from '@sentry/nextjs';
import type { ErrorEvent } from '@sentry/nextjs';
import { scrubSentryEvent } from '@kilocode/web-shared/lib/observability/sentry-event-scrub';

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EXTENSION_SCHEMES = ['chrome-extension://', 'moz-extension://', 'safari-extension://'];

function eventText(event: ErrorEvent): string {
  const parts: string[] = [];
  if (typeof event.message === 'string') parts.push(event.message);
  if (event.logentry?.message) parts.push(event.logentry.message);
  for (const value of event.exception?.values ?? []) {
    if (value.value) parts.push(value.value);
    for (const frame of value.stacktrace?.frames ?? []) {
      if (frame.filename) parts.push(frame.filename);
      if (frame.abs_path) parts.push(frame.abs_path);
    }
  }
  return parts.join('\n');
}

export function isBenignBrowserNoise(event: ErrorEvent): boolean {
  const text = eventText(event);
  if (text.includes('ResizeObserver loop')) return true;
  if (EXTENSION_SCHEMES.some(scheme => text.includes(scheme))) return true;
  return false;
}

function stripUrlQueryAndFragment(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

export function scrubBrowserSentryEvent(event: ErrorEvent): ErrorEvent | null {
  if (isBenignBrowserNoise(event)) return null;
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
