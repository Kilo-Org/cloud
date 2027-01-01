/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkSshEvents,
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
