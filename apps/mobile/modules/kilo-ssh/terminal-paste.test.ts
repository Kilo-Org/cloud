/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads and compiles Swift sources under Node, never bundled into the app */
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { runSwiftChecks, swiftToolchain } from '../../src/test/swift-toolchain';

const iosViewSource = readFileSync(
  new URL('ios/Terminal/ReactNativeSshTerminalView.swift', import.meta.url),
  'utf8'
);
const androidViewSource = readFileSync(
  new URL(
    'android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalView.kt',
    import.meta.url
  ),
  'utf8'
);
const androidModuleSource = readFileSync(
  new URL(
    'android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalModule.kt',
    import.meta.url
  ),
  'utf8'
);

const toolchain = swiftToolchain();

function iosPasteMethod(): string {
  const start = iosViewSource.indexOf('func paste(text: String)');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = iosViewSource.indexOf('func pasteFromClipboard()', start);
  expect(end).toBeGreaterThan(start);
  return iosViewSource.slice(start, end);
}

describe('terminal paste bridge contract', () => {
  it('encodes iOS paste with TerminalPaste and the terminal bracketed paste mode', () => {
    const paste = iosPasteMethod();
    expect(paste).toContain('TerminalPaste.encode(');
    expect(paste).toContain('terminalView.getTerminal().bracketedPasteMode');
    expect(paste).toContain('guard !encoded.isEmpty');
    expect(paste).toContain('terminalView.send(txt: encoded)');
    expect(paste).not.toContain('terminalView.send(txt: text)');
  });

  it('routes Android paste through the emulator paste instead of raw session writes', () => {
    expect(androidModuleSource).toMatch(
      /AsyncFunction\("paste"\)\s*\{\s*view:\s*ReactNativeSshTerminalView,\s*text:\s*String\s*->\s*view\.paste\(text\)/
    );
    expect(androidViewSource).toContain('fun paste(text: String)');
    expect(androidViewSource).toContain('session.emulator?.paste(text)');
    expect(androidViewSource).not.toContain('fun sendText(');
    expect(androidViewSource).not.toMatch(
      /fun paste\(text: String\)\s*\{[^}]*session\.write\(text\)/
    );
  });

  if (toolchain !== undefined) {
    it('executes the native iOS TerminalPaste checks', () => {
      runSwiftChecks(toolchain, {
        prefix: 'ssh-terminal-paste-',
        binaryName: 'terminal-paste-tests',
        sources: [
          new URL('ios/Terminal/TerminalPaste.swift', import.meta.url),
          new URL('tests/TerminalPasteTests.swift', import.meta.url),
        ],
      });
    });
  }
});
