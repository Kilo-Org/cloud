import { describe, expect, it } from 'vitest';

import { INSTALL_URLS } from './support';

describe('INSTALL_URLS', () => {
  it('pins the public install destinations', () => {
    expect(INSTALL_URLS).toEqual({
      all: 'https://kilo.ai/install',
      desktop: 'https://kilo.ai/install#desktop-downloads',
      vscode: 'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code',
      jetbrains: 'https://plugins.jetbrains.com/plugin/28350-kilo-code',
      cli: 'https://kilo.ai/install#cli',
    });
  });
});
