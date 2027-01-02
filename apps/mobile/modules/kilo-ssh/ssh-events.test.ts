/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkSshEvents,
  checkTerminalEvents,
  generateKotlinSource,
  generateSwiftSource,
  generateTypeScriptSource,
  validateSshEvents,
} from '../../scripts/generate-ssh-events.mjs';
import { SSH_EVENTS } from './src/ssh-events';

const catalog: string[] = JSON.parse(
  readFileSync(new URL('ssh-events.json', import.meta.url), 'utf8')
);
const swiftSource = readFileSync(new URL('ios/SshEvents.swift', import.meta.url), 'utf8');
const kotlinSource = readFileSync(
  new URL('android/src/main/java/ai/kilo/reactnativessh/SshEvents.kt', import.meta.url),
  'utf8'
);
const typescriptSource = readFileSync(new URL('src/ssh-events.ts', import.meta.url), 'utf8');
const swiftModuleSource = readFileSync(
  new URL('ios/ReactNativeSshModule.swift', import.meta.url),
  'utf8'
);
const swiftSinksSource = readFileSync(new URL('ios/SshEventSinks.swift', import.meta.url), 'utf8');
const kotlinModuleSource = readFileSync(
  new URL('android/src/main/java/ai/kilo/reactnativessh/ReactNativeSshModule.kt', import.meta.url),
  'utf8'
);
const kotlinRegistrySource = readFileSync(
  new URL('android/src/main/java/ai/kilo/reactnativessh/SshRegistry.kt', import.meta.url),
  'utf8'
);
const typesSource = readFileSync(new URL('src/ReactNativeSsh.types.ts', import.meta.url), 'utf8');
const sftpSource = readFileSync(new URL('src/sftp.ts', import.meta.url), 'utf8');

const terminalFixtureSources = {
  swiftModule: readFileSync(
    new URL('ios/Terminal/ReactNativeSshTerminalModule.swift', import.meta.url),
    'utf8'
  ),
  swiftView: readFileSync(
    new URL('ios/Terminal/ReactNativeSshTerminalView.swift', import.meta.url),
    'utf8'
  ),
  swiftFeedSource: readFileSync(new URL('ios/Terminal/FeedSource.swift', import.meta.url), 'utf8'),
  kotlinModule: readFileSync(
    new URL(
      'android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalModule.kt',
      import.meta.url
    ),
    'utf8'
  ),
  kotlinView: readFileSync(
    new URL(
      'android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalView.kt',
      import.meta.url
    ),
    'utf8'
  ),
  kotlinFeedSource: readFileSync(
    new URL('android/src/main/java/ai/kilo/reactnativessh/terminal/FeedSource.kt', import.meta.url),
    'utf8'
  ),
  typescriptModule: readFileSync(
    new URL('src/terminal/ReactNativeSshTerminalModule.ts', import.meta.url),
    'utf8'
  ),
  typescriptFeedSource: readFileSync(
    new URL('src/terminal/feedSource.ts', import.meta.url),
    'utf8'
  ),
  typescriptTypes: readFileSync(new URL('src/terminal/terminal.types.ts', import.meta.url), 'utf8'),
};

function toLowerCamel(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

function toKotlinConstant(name: string): string {
  const stripped = name.slice(2);
  return `EVENT_${stripped
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase()}`;
}

describe('SSH bridge event catalog parity', () => {
  it('keeps the canonical catalog unique and in the expected order', () => {
    expect(new Set(catalog).size).toBe(catalog.length);
    expect(catalog).toEqual([
      'onHostKey',
      'onKeyboardInteractive',
      'onDisconnect',
      'onSessionsChanged',
      'onCommandFinished',
      'onDisconnectAll',
      'onTransferProgress',
      'onForwardError',
    ]);
  });

  it('matches the generated TypeScript SSH_EVENTS map', () => {
    expect(Object.keys(SSH_EVENTS)).toEqual(catalog);
    expect(Object.values(SSH_EVENTS)).toEqual(catalog);
  });

  it('matches the generated Swift and Kotlin constants', () => {
    expect(swiftSource).toBe(generateSwiftSource(catalog));
    expect(kotlinSource).toBe(generateKotlinSource(catalog));
    expect(typescriptSource).toBe(generateTypeScriptSource(catalog));
    for (const name of catalog) {
      expect(swiftSource).toContain(`static let ${toLowerCamel(name)} = "${name}"`);
      expect(kotlinSource).toContain(`internal const val ${toKotlinConstant(name)} = "${name}"`);
    }
  });

  it('keeps Swift consumers on generated constants with no raw event literals', () => {
    for (const name of catalog) {
      expect(swiftModuleSource).not.toContain(`"${name}"`);
      expect(swiftSinksSource).not.toContain(`"${name}"`);
    }
    expect(swiftModuleSource).not.toMatch(/\bsendEvent\(\s*"/);
    expect(swiftSinksSource).not.toMatch(/\bemit\(\s*"/);
    expect(swiftModuleSource).toContain('sendEvent(SshEvents.onHostKey');
    expect(swiftModuleSource).toContain('sendEvent(SshEvents.onKeyboardInteractive');
    expect(swiftModuleSource).toContain('sendEvent(SshEvents.onDisconnect');
    expect(swiftSinksSource).toContain('emit(SshEvents.onTransferProgress');
    expect(swiftSinksSource).toContain('emit(SshEvents.onForwardError');
  });

  it('keeps Android on generated constants without redeclaring them in the module', () => {
    for (const name of catalog) {
      expect(kotlinModuleSource).not.toContain(`"${name}"`);
      expect(kotlinRegistrySource).not.toContain(`"${name}"`);
    }
    for (const name of catalog) {
      const constant = toKotlinConstant(name);
      expect(kotlinModuleSource).toMatch(new RegExp(`\\b${constant}\\b`));
      expect(kotlinModuleSource).not.toMatch(
        new RegExp(`\\b(?:internal\\s+)?const\\s+val\\s+${constant}\\b`)
      );
      expect(kotlinRegistrySource).not.toMatch(
        new RegExp(`\\b(?:internal\\s+)?const\\s+val\\s+${constant}\\b`)
      );
    }
    expect(kotlinRegistrySource).not.toMatch(/\bemit\(\s*"/);
    expect(kotlinRegistrySource).toMatch(/\bEVENT_COMMAND_FINISHED\b/);
    expect(kotlinRegistrySource).toMatch(/\bEVENT_DISCONNECT_ALL\b/);
    expect(kotlinRegistrySource).toMatch(/\bEVENT_SESSIONS_CHANGED\b/);
  });

  it('keeps the TypeScript SshEvents type keys aligned with the catalog order', () => {
    const start = typesSource.indexOf('export type SshEvents = {');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = typesSource.indexOf('\n};', start);
    expect(end).toBeGreaterThan(start);
    const keys = [...typesSource.slice(start, end).matchAll(/^\s{2}(\w+):/gm)].map(
      match => match[1] ?? ''
    );
    expect(keys).toEqual(catalog);
  });

  it('keeps sftp.ts on SSH_EVENTS instead of a raw transfer progress literal', () => {
    expect(sftpSource).toContain('SSH_EVENTS.onTransferProgress');
    expect(sftpSource).not.toContain("'onTransferProgress'");
    expect(sftpSource).not.toContain('"onTransferProgress"');
  });

  it('keeps generated constants and handwritten consumers aligned with ssh-events.json', () => {
    expect(checkSshEvents()).toEqual([]);
  });

  it('rejects malformed, duplicate, and identifier-colliding event names', () => {
    expect(() => validateSshEvents(['onHostKey', 'onHostKey'])).toThrow(/duplicate event name/);
    expect(() => validateSshEvents(['hostKey'])).toThrow(/lowercase-camel event name/);
    expect(() => validateSshEvents(['onFoo', 'onFOO'])).toThrow(
      /both derive the Kotlin identifier "EVENT_FOO"/
    );
  });
});

describe('ReactNativeSshTerminal event contract parity', () => {
  it('keeps FeedSource and terminal view event contracts aligned across Swift, Kotlin, and TypeScript', () => {
    expect(checkTerminalEvents()).toEqual([]);
    expect(checkTerminalEvents(terminalFixtureSources)).toEqual([]);
  });

  it('accepts multiple FeedSource emit call sites for the same event', () => {
    const swiftFeedSource = terminalFixtureSources.swiftFeedSource.replace(
      '    emit(event: "onInput", payload: bytes)',
      '    emit(event: "onInput", payload: bytes)\n    emit(event: "onInput", payload: bytes)'
    );
    expect(swiftFeedSource).not.toBe(terminalFixtureSources.swiftFeedSource);
    expect(checkTerminalEvents({ swiftFeedSource })).toEqual([]);
  });

  it('does not require a Swift FeedSource Events declaration and validates Swift emitters against Kotlin', () => {
    const swiftModule = terminalFixtureSources.swiftModule.replace(
      /\n\s*Events\("onInput", "onResize"\)\n/,
      '\n'
    );
    expect(checkTerminalEvents({ swiftModule })).toEqual([]);

    const swiftFeedSource = terminalFixtureSources.swiftFeedSource.replace(
      'emit(event: "onInput", payload: bytes)',
      'emit(event: "onInput", payload: bytes)\n    emit(event: "onUnexpected", payload: bytes)'
    );
    expect(swiftFeedSource).not.toBe(terminalFixtureSources.swiftFeedSource);
    const errors = checkTerminalEvents({ swiftModule, swiftFeedSource });
    expect(
      errors.some(error => error.includes('undeclared') && error.includes('onUnexpected'))
    ).toBe(true);
  });

  it('still rejects duplicate declared FeedSource events', () => {
    const kotlinModule = terminalFixtureSources.kotlinModule.replace(
      'Events("onInput", "onResize")',
      'Events("onInput", "onResize", "onResize")'
    );
    expect(kotlinModule).not.toBe(terminalFixtureSources.kotlinModule);
    const errors = checkTerminalEvents({ kotlinModule });
    expect(
      errors.some(
        error => error.includes('FeedSource Events') && error.includes('duplicate event name')
      )
    ).toBe(true);
  });

  it('ignores braces inside comments and strings when parsing view props', () => {
    const commentBeforeBrace = terminalFixtureSources.typescriptTypes.replace(
      'export type NativeTerminalViewProps = Omit<',
      'export type NativeTerminalViewProps = /* { */ Omit<'
    );
    expect(commentBeforeBrace).not.toBe(terminalFixtureSources.typescriptTypes);
    expect(checkTerminalEvents({ typescriptTypes: commentBeforeBrace })).toEqual([]);

    const closingBraceInComment = terminalFixtureSources.typescriptTypes.replace(
      '  theme?: NativeTerminalTheme;',
      '  // unbalanced } in comment\n  theme?: NativeTerminalTheme;'
    );
    expect(closingBraceInComment).not.toBe(terminalFixtureSources.typescriptTypes);
    expect(checkTerminalEvents({ typescriptTypes: closingBraceInComment })).toEqual([]);

    const openingBraceInString = terminalFixtureSources.typescriptTypes.replace(
      '  onClosed?: (event: { nativeEvent: TerminalCloseNotice }) => void;',
      "  onClosed?: (event: { nativeEvent: TerminalCloseNotice }) => void;\n  placeholder?: '{';"
    );
    expect(openingBraceInString).not.toBe(terminalFixtureSources.typescriptTypes);
    expect(checkTerminalEvents({ typescriptTypes: openingBraceInString })).toEqual([]);
  });

  it('rejects a missing Kotlin FeedSource Events declaration', () => {
    const kotlinModule = terminalFixtureSources.kotlinModule.replace(
      /\n\s*Events\("onInput", "onResize"\)\n/,
      '\n'
    );
    expect(kotlinModule).not.toBe(terminalFixtureSources.kotlinModule);
    const errors = checkTerminalEvents({ kotlinModule });
    expect(
      errors.some(error =>
        error.includes('Class(FeedSource::class) is missing an Events declaration')
      )
    ).toBe(true);
  });

  it('rejects a drifted terminal View Events declaration', () => {
    const kotlinModule = terminalFixtureSources.kotlinModule.replace('        "onBell",\n', '');
    expect(kotlinModule).not.toBe(terminalFixtureSources.kotlinModule);
    const errors = checkTerminalEvents({ kotlinModule });
    expect(errors.some(error => error.includes('View Events') && error.includes('onBell'))).toBe(
      true
    );
  });

  it('rejects an undeclared FeedSource emitter', () => {
    const swiftFeedSource = terminalFixtureSources.swiftFeedSource.replace(
      'emit(event: "onInput", payload: bytes)',
      'emit(event: "onInput", payload: bytes)\n    emit(event: "onUnexpected", payload: bytes)'
    );
    expect(swiftFeedSource).not.toBe(terminalFixtureSources.swiftFeedSource);
    const errors = checkTerminalEvents({ swiftFeedSource });
    expect(
      errors.some(error => error.includes('undeclared') && error.includes('onUnexpected'))
    ).toBe(true);
  });

  it('rejects TypeScript terminal view and feed listener contract drift', () => {
    const typescriptTypes = terminalFixtureSources.typescriptTypes.replace(
      '  onLinkPress?: (event: { nativeEvent: { url: string } }) => void;\n  onBell?: () => void;\n',
      '  onLinkPress?: (event: { nativeEvent: { url: string } }) => void;\n'
    );
    expect(typescriptTypes).not.toBe(terminalFixtureSources.typescriptTypes);
    const viewErrors = checkTerminalEvents({ typescriptTypes });
    expect(
      viewErrors.some(
        error => error.includes('NativeTerminalViewProps') && error.includes('onBell')
      )
    ).toBe(true);

    const typescriptFeedSource = terminalFixtureSources.typescriptFeedSource.replace(
      "native.addListener('onResize', listener)",
      "native.addListener('onResizeChanged', listener)"
    );
    expect(typescriptFeedSource).not.toBe(terminalFixtureSources.typescriptFeedSource);
    const feedErrors = checkTerminalEvents({ typescriptFeedSource });
    expect(
      feedErrors.some(error => error.includes('feedSource.ts') && error.includes('onResize'))
    ).toBe(true);
  });
});
