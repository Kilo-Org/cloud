/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkSshErrorCodes,
  generateSwiftSource,
  validateSshErrorCodes,
} from '../../scripts/generate-ssh-error-codes.mjs';
import { SSH_ERROR_CODES } from './src/ReactNativeSsh.types';

const catalog: string[] = JSON.parse(
  readFileSync(new URL('ssh-error-codes.json', import.meta.url), 'utf8')
);
const rustSource = readFileSync(new URL('rust/ssh-core/src/error.rs', import.meta.url), 'utf8');
const kotlinSource = readFileSync(
  new URL('android/src/main/java/ai/kilo/reactnativessh/SshErrors.kt', import.meta.url),
  'utf8'
);
const swiftSource = readFileSync(new URL('ios/SshErrors.swift', import.meta.url), 'utf8');
const swiftModuleSource = readFileSync(
  new URL('ios/ReactNativeSshModule.swift', import.meta.url),
  'utf8'
);

function captureAll(source: string, pattern: RegExp): [string, string][] {
  return [...source.matchAll(pattern)].map(match => [match[1] ?? '', match[2] ?? '']);
}

function captureRustVariants(): string[] {
  const enumStart = rustSource.indexOf('pub enum SshError {');
  expect(enumStart).toBeGreaterThanOrEqual(0);
  const enumEnd = rustSource.indexOf('\n}', enumStart);
  expect(enumEnd).toBeGreaterThan(enumStart);
  const body = rustSource.slice(enumStart, enumEnd);
  return [...body.matchAll(/^ {4}([A-Z]\w*)\s*(?:[{,])/gm)].map(match => match[1] ?? '');
}

function toScreamingSnake(name: string): string {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase();
}

function toLowerCamel(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

function rustCategoryMappings(): [string, string][] {
  const start = rustSource.indexOf('pub fn category(&self)');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = rustSource.indexOf('\n    }', start);
  expect(end).toBeGreaterThan(start);
  return captureAll(rustSource.slice(start, end), /Self::(\w+)[^=]*=>\s*([\w:]+)/g);
}

function kotlinMappings(): [string, string][] {
  return captureAll(kotlinSource, /is SshException\.(\w+)\s*->\s*SshErrorCodes\.(\w+)/g);
}

function swiftMappings(): [string, string][] {
  return captureAll(swiftSource, /case \.(\w+):\n\s*return SshErrorCodes\.`?(\w+)`?/g);
}

describe('SSH error category catalog parity', () => {
  it('keeps the canonical catalog unique and in the expected order', () => {
    expect(new Set(catalog).size).toBe(catalog.length);
    expect(catalog.length).toBe(18);
  });

  it('matches the TypeScript SSH_ERROR_CODES tuple', () => {
    expect([...SSH_ERROR_CODES]).toEqual(catalog);
  });

  it('matches every Rust SshError variant and generated category constant', () => {
    expect(captureRustVariants()).toEqual(catalog);
    expect(rustCategoryMappings()).toEqual(
      catalog.map(name => [name, `crate::error_codes::${toScreamingSnake(name)}`])
    );
  });

  it('matches every Kotlin SshException generated category branch', () => {
    expect(kotlinMappings()).toEqual(catalog.map(name => [name, toScreamingSnake(name)]));
  });

  it('matches every Swift SshError generated category case', () => {
    expect(swiftMappings()).toEqual(catalog.map(name => [name, toLowerCamel(name)]));
  });

  it('derives channelClosed from the generated Swift error constant', () => {
    expect(swiftModuleSource).toMatch(
      /private func channelClosed\([^\n]*\)[^{]*\{\s*SshError\.ChannelClosed\(message:[^\n]*\)\.codedException\s*\}/
    );
    expect(swiftModuleSource).not.toMatch(/code:\s*"ChannelClosed"/);
  });

  it('keeps generated constants and handwritten mappings aligned with ssh-error-codes.json', () => {
    expect(checkSshErrorCodes()).toEqual([]);
  });

  it('escapes every Swift reserved keyword in generated constants', () => {
    const keywords = [
      'Default',
      'Case',
      'Switch',
      'Return',
      'Throws',
      'Try',
      'Catch',
      'Guard',
      'Repeat',
      'Where',
      'Do',
      'In',
      'Is',
      'As',
      'Self',
      'Super',
      'Nil',
      'True',
      'False',
      'Break',
      'Continue',
      'Fallthrough',
      'Else',
      'For',
      'If',
      'While',
      'Any',
      'Async',
      'Await',
      'Some',
    ];
    const swift = generateSwiftSource(validateSshErrorCodes(keywords));
    for (const keyword of keywords) {
      const identifier = keyword.charAt(0).toLowerCase() + keyword.slice(1);
      expect(swift).toContain(`static let \`${identifier}\` = "${keyword}"`);
    }
  });

  it('rejects category names whose generated identifiers collide', () => {
    expect(() => validateSshErrorCodes(['Ab', 'AB'])).toThrow(
      /both derive the Rust identifier "AB"/
    );
    expect(() => validateSshErrorCodes(['LocalIo', 'LocalIO'])).toThrow(
      /both derive the Rust identifier "LOCAL_IO"/
    );
  });
});
