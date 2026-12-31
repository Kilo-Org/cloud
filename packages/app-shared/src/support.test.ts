import { describe, expect, it } from 'vitest';
import {
  INSTALL_ALL_OPTIONS_URL,
  INSTALL_CLI_URL,
  INSTALL_DESKTOP_URL,
  INSTALL_JETBRAINS_URL,
  INSTALL_VSCODE_URL,
} from './support';

describe('support constants', () => {
  it('exposes the canonical install URLs shared across platforms', () => {
    expect(INSTALL_DESKTOP_URL).toBe('https://kilo.ai/install#desktop-downloads');
    expect(INSTALL_VSCODE_URL).toBe(
      'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code'
    );
    expect(INSTALL_JETBRAINS_URL).toBe('https://plugins.jetbrains.com/plugin/28350-kilo-code');
    expect(INSTALL_CLI_URL).toBe('https://kilo.ai/install#cli');
    expect(INSTALL_ALL_OPTIONS_URL).toBe('https://kilo.ai/install');
  });
});
