/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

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

function rustCategoryMappings(): [string, string][] {
  const start = rustSource.indexOf('pub fn category(&self)');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = rustSource.indexOf('\n    }', start);
  expect(end).toBeGreaterThan(start);
  return captureAll(rustSource.slice(start, end), /Self::(\w+)[^=]*=>\s*"(\w+)"/g);
}

function kotlinMappings(): [string, string][] {
  return captureAll(kotlinSource, /is SshException\.(\w+)\s*->\s*"(\w+)"/g);
}

function swiftMappings(): [string, string][] {
  return captureAll(swiftSource, /case \.(\w+):\n\s*return "(\w+)"/g);
}

describe('SSH error category catalog parity', () => {
  it('keeps the canonical catalog unique and in the expected order', () => {
    expect(new Set(catalog).size).toBe(catalog.length);
    expect(catalog.length).toBe(18);
  });

  it('matches the TypeScript SSH_ERROR_CODES tuple', () => {
    expect([...SSH_ERROR_CODES]).toEqual(catalog);
  });

  it('matches every Rust SshError variant and category arm', () => {
    expect(captureRustVariants()).toEqual(catalog);
    expect(rustCategoryMappings()).toEqual(catalog.map(name => [name, name]));
  });

  it('matches every Kotlin SshException category branch', () => {
    expect(kotlinMappings()).toEqual(catalog.map(name => [name, name]));
  });

  it('matches every Swift SshError category case', () => {
    expect(swiftMappings()).toEqual(catalog.map(name => [name, name]));
  });
});
