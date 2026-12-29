import { ORGANIZATION_BROWSER_CONTROL_MODES } from '@kilocode/app-shared/organizations';
import { z } from 'zod';

import { i18n } from '@/i18n';

export type OrganizationBrowserControl = (typeof ORGANIZATION_BROWSER_CONTROL_MODES)[number];

/**
 * What a Kilo client must apply for browser automation in this organization.
 * `allow` lets each member decide, `playwright_only` admits only the bundled
 * browser, and `off` removes browser tools.
 */
export type OrganizationBrowserPolicy = {
  browserControl: OrganizationBrowserControl;
  browserAllowedOrigins: string[];
};

export const DEFAULT_ORGANIZATION_BROWSER_POLICY: OrganizationBrowserPolicy = {
  browserControl: 'allow',
  browserAllowedOrigins: [],
};

export const MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS = 200;
export const MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH = 2048;

export type OrganizationBrowserStoredControl = 'absent' | 'readable' | 'unreadable';

export type OrganizationBrowserPolicyReport = {
  policy: OrganizationBrowserPolicy;
  /**
   * `unreadable` means a control mode is stored but no client can parse it, so
   * the policy is enforced as `off`. Settings surfaces show the enforced value
   * and offer to repair it instead of re-sending the invalid one.
   */
  storedControl: OrganizationBrowserStoredControl;
};

const settingsRecordSchema = z.record(z.string(), z.unknown());
const browserControlSchema = z.enum(ORGANIZATION_BROWSER_CONTROL_MODES);
const unknownArraySchema = z.array(z.unknown());
const stringSchema = z.string();

type SettingsRecord = z.infer<typeof settingsRecordSchema>;

type BrowserControlReadResult = {
  browserControl: OrganizationBrowserControl;
  storedControl: OrganizationBrowserStoredControl;
};

function parseSettings(organization: unknown): SettingsRecord | undefined {
  const parsed = settingsRecordSchema.safeParse(organization);
  if (!parsed.success) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(parsed.data, 'settings');
  if (descriptor === undefined) {
    return parsed.data;
  }
  const nested = settingsRecordSchema.safeParse(descriptor.value);
  return nested.success ? nested.data : undefined;
}

function parseHttpOrigin(value: string): URL | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return null;
    }
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      return null;
    }
    if (url.pathname !== '/') {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

/**
 * The canonical origin for an allow-list entry, or null when the value is not
 * a bare http(s) origin within the stored length limit. Clients grant
 * `<class>:<origin>`, so a path or query in a stored value would silently grant
 * nothing usable.
 */
export function normalizeOrganizationBrowserOrigin(value: string): string | null {
  return parseHttpOrigin(value)?.origin ?? null;
}

function readControl(value: unknown): BrowserControlReadResult {
  if (value === undefined) {
    return {
      browserControl: DEFAULT_ORGANIZATION_BROWSER_POLICY.browserControl,
      storedControl: 'absent',
    };
  }
  const parsed = browserControlSchema.safeParse(value);
  if (parsed.success) {
    return { browserControl: parsed.data, storedControl: 'readable' };
  }
  return { browserControl: 'off', storedControl: 'unreadable' };
}

function readOrigins(value: unknown): string[] {
  const parsed = unknownArraySchema.safeParse(value);
  if (!parsed.success) {
    return [];
  }
  const origins = new Set<string>();
  for (const entry of parsed.data) {
    if (origins.size >= MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS) {
      break;
    }
    const entryResult = stringSchema.safeParse(entry);
    if (entryResult.success) {
      const origin = normalizeOrganizationBrowserOrigin(entryResult.data);
      if (origin !== null) {
        origins.add(origin);
      }
    }
  }
  return [...origins];
}

/**
 * The policy every client applies, plus how the stored control mode read. Each
 * settings field is parsed on its own: a damaged origin must not erase a
 * readable control mode, and vice versa.
 */
export function inspectOrganizationBrowserPolicy(
  organization: unknown
): OrganizationBrowserPolicyReport {
  const settings = parseSettings(organization);
  const control = readControl(settings?.browserControl);
  return {
    policy: {
      browserControl: control.browserControl,
      browserAllowedOrigins: readOrigins(settings?.browserAllowedOrigins),
    },
    storedControl: control.storedControl,
  };
}

/** The policy every client applies; settings surfaces read the full report instead. */
export function resolveOrganizationBrowserPolicy(organization: unknown): OrganizationBrowserPolicy {
  return inspectOrganizationBrowserPolicy(organization).policy;
}

export type BrowserControlCardValues = {
  browserControl: OrganizationBrowserControl;
  browserAllowedOrigins: string[];
  controlUnreadable: boolean;
};

export function browserControlCardValues(settings: unknown): BrowserControlCardValues {
  const report = inspectOrganizationBrowserPolicy(settings);
  return {
    browserControl: report.policy.browserControl,
    browserAllowedOrigins: report.policy.browserAllowedOrigins,
    controlUnreadable: report.storedControl === 'unreadable',
  };
}

export type OrganizationBrowserOriginsParseResult =
  | { origins: string[] }
  | { error: 'invalid'; invalid: string[] }
  | { error: 'too-many'; max: number };

function parseOriginsText(text: string): OrganizationBrowserOriginsParseResult {
  const entries = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  const invalid = entries.filter(entry => normalizeOrganizationBrowserOrigin(entry) === null);
  if (invalid.length > 0) {
    return { error: 'invalid', invalid };
  }
  const origins = new Set<string>();
  for (const entry of entries) {
    const origin = normalizeOrganizationBrowserOrigin(entry);
    if (origin !== null) {
      origins.add(origin);
    }
  }
  if (origins.size > MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS) {
    return { error: 'too-many', max: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS };
  }
  return { origins: [...origins] };
}

export const parseOrganizationBrowserOriginsText = parseOriginsText;
export const parseOrganizationBrowserOrigins = parseOriginsText;
export const parseBrowserOriginsText = parseOriginsText;

export function unreadableBrowserControlMessage(params: {
  readonly: boolean;
  isTrialReadOnly: boolean;
}): string {
  if (params.readonly) {
    return i18n.t('organization.browserControl.unreadableReadonly');
  }
  if (params.isTrialReadOnly) {
    return i18n.t('organization.browserControl.unreadableTrial');
  }
  return i18n.t('organization.browserControl.unreadableRepairable');
}
