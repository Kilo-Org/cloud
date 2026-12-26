/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { SSH_ERROR_CODES } from './src/ReactNativeSsh.types';

const rawCatalog: Record<string, unknown> = JSON.parse(
  readFileSync(new URL('ssh-error-codes.json', import.meta.url), 'utf8')
);
const catalog = Object.keys(rawCatalog);
const rustSource = readFileSync(new URL('rust/ssh-core/src/error.rs', import.meta.url), 'utf8');
const kotlinSource = readFileSync(
  new URL('android/src/main/java/ai/kilo/reactnativessh/SshErrors.kt', import.meta.url),
  'utf8'
);
const kotlinConsumerRules = readFileSync(
  new URL('android/consumer-rules.pro', import.meta.url),
  'utf8'
);
const swiftSource = readFileSync(new URL('ios/SshErrors.swift', import.meta.url), 'utf8');
const swiftModuleSource = readFileSync(
  new URL('ios/ReactNativeSshModule.swift', import.meta.url),
  'utf8'
);

function captureRustVariants(): string[] {
  const macroStart = rustSource.indexOf('define_ssh_error! {');
  expect(macroStart).toBeGreaterThanOrEqual(0);
  const macroEnd = rustSource.indexOf('\n}', macroStart);
  expect(macroEnd).toBeGreaterThan(macroStart);
  const body = rustSource.slice(macroStart, macroEnd);
  return [...body.matchAll(/^ {4}([A-Z]\w*)\s*(?:[{,])/gm)].map(match => match[1] ?? '');
}

function swiftCategoryBody(): string {
  const start = swiftSource.indexOf('var category: String {');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = swiftSource.indexOf('var detail: String {', start);
  expect(end).toBeGreaterThan(start);
  return swiftSource.slice(start, end);
}

describe('SSH error category catalog parity', () => {
  it('keeps the canonical catalog unique, true-valued, and in the expected order', () => {
    expect(Object.values(rawCatalog).every(value => value === true)).toBe(true);
    expect(new Set(catalog).size).toBe(catalog.length);
    expect(catalog.length).toBe(18);
  });

  it('matches the TypeScript SSH_ERROR_CODES tuple', () => {
    expect([...SSH_ERROR_CODES]).toEqual(catalog);
  });

  it('matches every Rust SshError variant and derives its category from the name', () => {
    expect(captureRustVariants()).toEqual(catalog);
    expect(rustSource).toContain("pub fn category(&self) -> &'static str");
    expect(rustSource).toContain('stringify!($variant)');
    expect(rustSource).not.toMatch(/Self::\w+\s*(?:\{[^}]*\})?\s*=>\s*"[A-Z]\w*"/);
  });

  it('derives every Kotlin SshException category from its generated class name', () => {
    expect(kotlinSource).toContain(
      'private fun SshException.code(): String = javaClass.simpleName'
    );
    expect(kotlinSource).not.toMatch(/is SshException\.\w+\s*->/);
    expect(kotlinConsumerRules).toContain('-keep class ai.kilo.reactnativessh.uniffi.** { *; }');
  });

  it('derives every Swift SshError category from its generated case name', () => {
    const categoryBody = swiftCategoryBody();
    expect(categoryBody).toContain(
      'Mirror(reflecting: self).children.first?.label ?? String(describing: self)'
    );
    expect(categoryBody).not.toContain('switch self');
    expect(categoryBody).not.toMatch(/case \./);
  });

  it('builds the Swift channel-closed exception from SshError', () => {
    expect(swiftModuleSource).not.toContain('code: "ChannelClosed"');
    expect(swiftModuleSource).toContain(
      String.raw`SshError.ChannelClosed(message: "session \(sessionId) is not connected").codedException`
    );
  });
});
