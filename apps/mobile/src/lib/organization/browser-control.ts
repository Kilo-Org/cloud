import { ORGANIZATION_BROWSER_CONTROL_MODES } from '@kilocode/app-shared/organizations';
import * as z from 'zod';

/** How every Kilo client may drive a browser for this organization's members. */
export type BrowserControlMode = (typeof ORGANIZATION_BROWSER_CONTROL_MODES)[number];

/** The most allowed origins one settings save accepts. */
export const MAX_BROWSER_ALLOWED_ORIGINS = 200;

const MAX_ORIGIN_LENGTH = 2048;
const DEFAULT_BROWSER_CONTROL: BrowserControlMode = 'allow';

const storedBrowserSettingsSchema = z.object({
  browserControl: z.unknown().optional(),
  browserAllowedOrigins: z.unknown().optional(),
});
const browserControlModeSchema = z.enum(ORGANIZATION_BROWSER_CONTROL_MODES);
const browserAllowedOriginsSchema = z.array(z.unknown());
const originStringSchema = z.string();

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * The canonical bare http(s) origin for an allow-list entry, or null when the
 * value is not one. Mirrors the server's stored schema: no credentials, path
 * other than `/`, query, or fragment.
 */
export function normalizeBrowserOrigin(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ORIGIN_LENGTH) {
    return null;
  }
  const url = parseUrl(trimmed);
  if (url === null) {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (url.pathname !== '/') {
    return null;
  }
  return url.origin;
}

export type BrowserControlValues = Readonly<{
  browserControl: BrowserControlMode;
  browserAllowedOrigins: string[];
  /**
   * A control mode is stored but unreadable, so every Kilo client enforces Off.
   * Settings surfaces show Off and let the person repair the stored value.
   */
  controlUnreadable: boolean;
}>;

type ReadControlResult = {
  browserControl: BrowserControlMode;
  controlUnreadable: boolean;
};

function readControl(value: unknown): ReadControlResult {
  if (value === undefined) {
    return { browserControl: DEFAULT_BROWSER_CONTROL, controlUnreadable: false };
  }
  const parsed = browserControlModeSchema.safeParse(value);
  if (parsed.success) {
    return { browserControl: parsed.data, controlUnreadable: false };
  }
  return { browserControl: 'off', controlUnreadable: true };
}

function readOrigins(value: unknown): string[] {
  const parsed = browserAllowedOriginsSchema.safeParse(value);
  if (!parsed.success) {
    return [];
  }
  const origins = new Set<string>();
  for (const entry of parsed.data) {
    if (origins.size >= MAX_BROWSER_ALLOWED_ORIGINS) {
      break;
    }
    const text = originStringSchema.safeParse(entry);
    if (text.success) {
      const origin = normalizeBrowserOrigin(text.data);
      if (origin !== null) {
        origins.add(origin);
      }
    }
  }
  return [...origins];
}

/**
 * The values the editor shows for an organization's stored settings. An absent
 * control mode keeps the client default; a stored but unreadable mode fails
 * closed to Off and flags itself so the person can repair it. Each origin is an
 * independent grant, so one unreadable entry drops only itself.
 */
export function browserControlValues(settings: unknown): BrowserControlValues {
  const parsed = storedBrowserSettingsSchema.safeParse(settings);
  const stored = parsed.success ? parsed.data : {};
  const control = readControl(stored.browserControl);
  return {
    browserControl: control.browserControl,
    browserAllowedOrigins: readOrigins(stored.browserAllowedOrigins),
    controlUnreadable: control.controlUnreadable,
  };
}

export type BrowserOriginLineError =
  | Readonly<{ kind: 'invalid'; entries: string[] }>
  | Readonly<{ kind: 'limit'; max: number }>;

type BrowserOriginLinesResult =
  | Readonly<{ ok: true; origins: string[] }>
  | Readonly<{ ok: false; error: BrowserOriginLineError }>;

/**
 * Parses the editor's one-origin-per-line text. Invalid lines fail the whole
 * draft rather than being silently dropped, mirroring the server's schema, and
 * duplicates normalize to one origin.
 */
export function parseBrowserOriginLines(text: string): BrowserOriginLinesResult {
  const entries = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  const invalid: string[] = [];
  const origins = new Set<string>();
  for (const entry of entries) {
    const origin = normalizeBrowserOrigin(entry);
    if (origin === null) {
      invalid.push(entry);
    } else {
      origins.add(origin);
    }
  }
  if (invalid.length > 0) {
    return { ok: false, error: { kind: 'invalid', entries: invalid } };
  }
  if (origins.size > MAX_BROWSER_ALLOWED_ORIGINS) {
    return {
      ok: false,
      error: { kind: 'limit', max: MAX_BROWSER_ALLOWED_ORIGINS },
    };
  }
  return { ok: true, origins: [...origins] };
}
