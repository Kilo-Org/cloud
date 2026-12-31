/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkSshEvents,
  generateSwiftSource,
  validateSshEvents,
} from '../../scripts/generate-ssh-events.mjs';
import { SSH_EVENTS } from './src/ReactNativeSsh.types';

const catalog: string[] = JSON.parse(
  readFileSync(new URL('ssh-events.json', import.meta.url), 'utf8')
);
const typesSource = readFileSync(new URL('src/ReactNativeSsh.types.ts', import.meta.url), 'utf8');

function typesEventKeys(): string[] {
  const start = typesSource.indexOf('export type SshEvents = {');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = typesSource.indexOf('\n};', start);
  expect(end).toBeGreaterThan(start);
  const body = typesSource.slice(start, end);
  return [...body.matchAll(/^ {2}(\w+):/gm)].map(match => match[1] ?? '');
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

  it('matches the TypeScript SSH_EVENTS tuple and SshEvents keys', () => {
    expect([...SSH_EVENTS]).toEqual(catalog);
    expect(typesEventKeys()).toEqual(catalog);
  });

  it('keeps generated constants and native consumers aligned with ssh-events.json', () => {
    expect(checkSshEvents()).toEqual([]);
  });

  it('escapes the generated Swift properties from the catalog', () => {
    const swift = generateSwiftSource(
      validateSshEvents(['onHostKey', 'onForwardError', 'onDefault', 'onSelf', 'onInit'])
    );
    expect(swift).toContain(`static let hostKey = "onHostKey"`);
    expect(swift).toContain(`static let forwardError = "onForwardError"`);
    expect(swift).toContain('static let `default` = "onDefault"');
    expect(swift).toContain('static let `self` = "onSelf"');
    expect(swift).toContain('static let `init` = "onInit"');
  });

  it('rejects duplicate, malformed, and identifier-colliding event names', () => {
    expect(() => validateSshEvents(['onHostKey', 'onHostKey'])).toThrow(/duplicate event name/);
    expect(() => validateSshEvents(['HostKey'])).toThrow(/on<PascalCase>/);
    expect(() => validateSshEvents(['onHostKey', 'onHOSTKey'])).toThrow(/both derive/);
  });
});
