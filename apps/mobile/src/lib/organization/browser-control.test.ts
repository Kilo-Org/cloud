import { describe, expect, it } from 'vitest';

import {
  type BrowserControlCardValues,
  browserControlCardValues,
  DEFAULT_ORGANIZATION_BROWSER_POLICY,
  inspectOrganizationBrowserPolicy,
  MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS,
  MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH,
  normalizeOrganizationBrowserOrigin,
  type OrganizationBrowserPolicyReport,
  type OrganizationBrowserStoredControl,
  parseBrowserOriginsText,
  parseOrganizationBrowserOrigins,
  parseOrganizationBrowserOriginsText,
  resolveOrganizationBrowserPolicy,
  unreadableBrowserControlMessage,
} from '@/lib/organization/browser-control';

describe('inspectOrganizationBrowserPolicy', () => {
  it('uses the organization default when no policy is stored', () => {
    expect(DEFAULT_ORGANIZATION_BROWSER_POLICY).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
    });
    expect(inspectOrganizationBrowserPolicy({ settings: {} })).toEqual({
      policy: { browserControl: 'allow', browserAllowedOrigins: [] },
      storedControl: 'absent',
    });
    expect(inspectOrganizationBrowserPolicy({})).toEqual({
      policy: { browserControl: 'allow', browserAllowedOrigins: [] },
      storedControl: 'absent',
    });
  });

  it('reports each readable control mode', () => {
    for (const browserControl of ['allow', 'playwright_only', 'off'] as const) {
      expect(inspectOrganizationBrowserPolicy({ settings: { browserControl } })).toEqual({
        policy: { browserControl, browserAllowedOrigins: [] },
        storedControl: 'readable',
      });
    }
  });

  it('fails closed to off and flags an unreadable stored control mode', () => {
    const unreadable: OrganizationBrowserStoredControl = 'unreadable';
    for (const invalid of ['ask', null, '', true, 0, [], {}]) {
      expect(inspectOrganizationBrowserPolicy({ settings: { browserControl: invalid } })).toEqual({
        policy: { browserControl: 'off', browserAllowedOrigins: [] },
        storedControl: unreadable,
      });
    }
  });

  it('keeps a readable control mode when the origins are damaged', () => {
    expect(
      inspectOrganizationBrowserPolicy({
        settings: {
          browserControl: 'playwright_only',
          browserAllowedOrigins: ['https://ok.example', 42, null],
        },
      })
    ).toEqual({
      policy: { browserControl: 'playwright_only', browserAllowedOrigins: ['https://ok.example'] },
      storedControl: 'readable',
    });
  });

  it('keeps only the origins clients accept and canonicalizes duplicates', () => {
    expect(
      inspectOrganizationBrowserPolicy({
        settings: {
          browserControl: 'allow',
          browserAllowedOrigins: [
            ' https://EXAMPLE.com/ ',
            'https://example.com',
            'https://example.com/checkout',
            'https://example.com?q=1',
            'https://example.com#hash',
            'ftp://example.com',
            'http://example.test:3000',
          ],
        },
      }).policy.browserAllowedOrigins
    ).toEqual(['https://example.com', 'http://example.test:3000']);
  });

  it('grants nothing when stored origins are not a list', () => {
    for (const invalid of ['https://example.com', {}, null, 1]) {
      expect(
        inspectOrganizationBrowserPolicy({
          settings: { browserControl: 'allow', browserAllowedOrigins: invalid },
        }).policy.browserAllowedOrigins
      ).toEqual([]);
    }
  });

  it('caps stored origins at the maximum and drops overlong entries', () => {
    const stored = Array.from(
      { length: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS + 3 },
      (_, index) => `https://site-${index}.example`
    );
    const report: OrganizationBrowserPolicyReport = inspectOrganizationBrowserPolicy({
      settings: {
        browserControl: 'allow',
        browserAllowedOrigins: [
          `https://example.com/${'a'.repeat(MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH)}`,
          ...stored,
        ],
      },
    });
    expect(report.policy.browserAllowedOrigins).toHaveLength(
      MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS
    );
    expect(report.policy.browserAllowedOrigins).not.toContain('https://example.com');
  });

  it('resolves the enforced policy for clients', () => {
    expect(resolveOrganizationBrowserPolicy({ settings: { browserControl: 'off' } })).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: [],
    });
  });
});

describe('browserControlCardValues', () => {
  it('exposes the enforced control and unreadable cue', () => {
    const unreadableValues: BrowserControlCardValues = browserControlCardValues({
      browserControl: 'ask',
    });
    expect(unreadableValues).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: [],
      controlUnreadable: true,
    });
    expect(browserControlCardValues({ browserControl: 'playwright_only' })).toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
  });
});

describe('normalizeOrganizationBrowserOrigin', () => {
  it('returns only trimmed bare http and https origins', () => {
    expect(normalizeOrganizationBrowserOrigin('  https://Example.COM/  ')).toBe(
      'https://example.com'
    );
    expect(normalizeOrganizationBrowserOrigin('https://example.com:8443')).toBe(
      'https://example.com:8443'
    );
    expect(normalizeOrganizationBrowserOrigin('http://example.test:3000')).toBe(
      'http://example.test:3000'
    );
    for (const invalid of [
      '',
      'example.com',
      'https://example.com/path',
      'https://example.com?query=1',
      'https://example.com#hash',
      'https://user@example.com',
      'ftp://example.com',
      ['javascript', 'alert(1)'].join(':'),
      `https://example.com/${'a'.repeat(MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH)}`,
    ]) {
      expect(normalizeOrganizationBrowserOrigin(invalid)).toBeNull();
    }
  });
});

describe('parseOrganizationBrowserOriginsText', () => {
  it('trims, drops blank lines and deduplicates canonical origins', () => {
    expect(
      parseOrganizationBrowserOriginsText(
        '\n https://EXAMPLE.com/ \n\nhttps://example.com\nhttp://example.test:3000/ \n'
      )
    ).toEqual({ origins: ['https://example.com', 'http://example.test:3000'] });
    expect(parseBrowserOriginsText('')).toEqual({ origins: [] });
    expect(parseOrganizationBrowserOrigins('https://example.com')).toEqual({
      origins: ['https://example.com'],
    });
  });

  it('reports every invalid entry instead of saving a partial list', () => {
    expect(
      parseOrganizationBrowserOriginsText(
        'https://ok.example\nhttps://bad.example/path\nftp://nope.example'
      )
    ).toEqual({
      error: 'invalid',
      invalid: ['https://bad.example/path', 'ftp://nope.example'],
    });
  });

  it('rejects more than the maximum number of unique origins', () => {
    const entries = Array.from(
      { length: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS + 1 },
      (_, index) => `https://site-${index}.example`
    );
    expect(parseOrganizationBrowserOriginsText(entries.join('\n'))).toEqual({
      error: 'too-many',
      max: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS,
    });
    expect(
      parseOrganizationBrowserOriginsText(
        entries.slice(0, MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS).join('\n')
      )
    ).toEqual({ origins: entries.slice(0, MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS) });
  });
});

describe('unreadableBrowserControlMessage', () => {
  it('invites editable admins to repair the setting', () => {
    expect(unreadableBrowserControlMessage({ readonly: false, isTrialReadOnly: false })).toContain(
      'Choose a setting below'
    );
  });

  it('does not point readonly members at hidden repair controls', () => {
    const message = unreadableBrowserControlMessage({ readonly: true, isTrialReadOnly: false });
    expect(message).toContain('owner or admin');
    expect(message).not.toContain('below');
  });

  it('does not point trial-locked admins at hidden repair controls', () => {
    const message = unreadableBrowserControlMessage({ readonly: false, isTrialReadOnly: true });
    expect(message).toContain('active trial or subscription');
    expect(message).not.toContain('below');
  });
});
