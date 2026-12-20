import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { describe, expect, it } from 'vitest';

import { INSTALL_URLS, SUPPORT_MAILTO_URL } from './support-links';

const FORBIDDEN_DESTINATION = /billing|checkout|subscribe|app-store|apps\.apple|play\.google/i;

describe('support links', () => {
  it('builds the support mailto from the shared support address', () => {
    expect(SUPPORT_MAILTO_URL).toBe(`mailto:${SUPPORT_EMAIL}`);
  });

  it('defines the canonical install destinations', () => {
    expect(INSTALL_URLS).toEqual({
      desktop: 'https://kilo.ai/install#desktop-downloads',
      vscode: 'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code',
      jetbrains: 'https://plugins.jetbrains.com/plugin/28350-kilo-code',
      cli: 'https://kilo.ai/install#cli',
      all: 'https://kilo.ai/install',
    });
  });

  it('keeps install destinations on https with no billing or checkout link', () => {
    for (const url of Object.values(INSTALL_URLS)) {
      expect(url.startsWith('https://')).toBe(true);
      expect(url).not.toMatch(FORBIDDEN_DESTINATION);
    }
  });
});
