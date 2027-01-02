import { describe, expect, it } from 'vitest';

import {
  SUPPORT_CLI_INSTALL_URL,
  SUPPORT_DESKTOP_INSTALL_URL,
  SUPPORT_INSTALL_URL,
  SUPPORT_JETBRAINS_INSTALL_URL,
  SUPPORT_VSCODE_INSTALL_URL,
} from './support';

describe('support install URLs', () => {
  it('exports the canonical install destinations', () => {
    expect(SUPPORT_INSTALL_URL).toBe('https://kilo.ai/install');
    expect(SUPPORT_DESKTOP_INSTALL_URL).toBe('https://kilo.ai/install#desktop-downloads');
    expect(SUPPORT_VSCODE_INSTALL_URL).toBe(
      'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code'
    );
    expect(SUPPORT_JETBRAINS_INSTALL_URL).toBe(
      'https://plugins.jetbrains.com/plugin/28350-kilo-code'
    );
    expect(SUPPORT_CLI_INSTALL_URL).toBe('https://kilo.ai/install#cli');
  });
});
