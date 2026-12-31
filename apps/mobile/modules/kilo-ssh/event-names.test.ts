/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { checkSshEvents, validateSshEvents } from '../../scripts/generate-ssh-events.mjs';
import { SSH_EVENT_NAMES, type SshEventName } from './src/ReactNativeSsh.types';
import { SSH_EVENT_NAMES as CANONICAL_SSH_EVENT_NAMES } from './src/ssh-event-names';

const catalog: string[] = JSON.parse(
  readFileSync(new URL('ssh-events.json', import.meta.url), 'utf8')
);
const typesSource = readFileSync(new URL('src/ReactNativeSsh.types.ts', import.meta.url), 'utf8');
const swiftModuleSource = readFileSync(
  new URL('ios/ReactNativeSshModule.swift', import.meta.url),
  'utf8'
);
const swiftSinksSource = readFileSync(new URL('ios/SshEventSinks.swift', import.meta.url), 'utf8');
const kotlinModuleSource = readFileSync(
  new URL('android/src/main/java/ai/kilo/reactnativessh/ReactNativeSshModule.kt', import.meta.url),
  'utf8'
);

function sshEventKeys(): string[] {
  const start = typesSource.indexOf('export type SshEvents = {');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = typesSource.indexOf('\n};', start);
  expect(end).toBeGreaterThan(start);
  return [...typesSource.slice(start, end).matchAll(/^ {2}(\w+):/gm)].map(match => match[1] ?? '');
}

describe('SSH bridge event name catalog parity', () => {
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

  it('matches the generated TypeScript tuple and re-export', () => {
    expect([...CANONICAL_SSH_EVENT_NAMES]).toEqual(catalog);
    expect([...SSH_EVENT_NAMES]).toEqual(catalog);
    const name: SshEventName = 'onHostKey';
    expect(catalog).toContain(name);
  });

  it('keeps SshEvents keys aligned with the catalog in order', () => {
    expect(sshEventKeys()).toEqual(catalog);
  });

  it('keeps Swift and Kotlin consumers on generated constants', () => {
    expect(checkSshEvents()).toEqual([]);
    expect(kotlinModuleSource).not.toMatch(/const\s+val\s+EVENT_[A-Z0-9_]+\s*=/);
    const eventsStart = swiftModuleSource.indexOf('Events(');
    const eventsEnd = swiftModuleSource.indexOf('\n    )', eventsStart);
    const eventsBody = swiftModuleSource.slice(eventsStart, eventsEnd);
    expect([...eventsBody.matchAll(/SshEventNames\.(\w+)/g)].map(match => match[1])).toEqual(
      catalog
    );
    for (const name of catalog) {
      expect(swiftModuleSource).not.toContain(`"${name}"`);
      expect(swiftSinksSource).not.toContain(`"${name}"`);
      expect(kotlinModuleSource).not.toContain(`"${name}"`);
      expect(typesSource).not.toContain(`'${name}'`);
      expect(typesSource).not.toContain(`"${name}"`);
    }
  });

  it('rejects malformed, duplicate, or identifier-colliding event names', () => {
    expect(() => validateSshEvents(['OnHostKey'])).toThrow(/on-prefixed lowerCamelCase event name/);
    expect(() => validateSshEvents(['onHostKey', 'onHostKey'])).toThrow(/duplicate event name/);
    expect(() => validateSshEvents(['onFooBar', 'onFooBAR'])).toThrow(
      /both derive the Kotlin identifier "EVENT_FOO_BAR"/
    );
  });
});
