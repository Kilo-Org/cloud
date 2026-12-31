/* eslint-disable import/no-nodejs-modules -- parity check reads native sources at test time, never bundled into the app */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  checkSystemSearchContract,
  CONTRACT_JSON_PATH,
  generateKotlinSource,
  generateSwiftSource,
  generateTypeScriptSource,
  KOTLIN_OUTPUT_PATH,
  SWIFT_OUTPUT_PATH,
  TYPESCRIPT_OUTPUT_PATH,
  validateSystemSearchContract,
} from '../../scripts/generate-system-search-contract.mjs';
import { SYSTEM_SEARCH_CONTRACT } from './src/system-search-contract';

type SystemSearchContract = {
  timeoutSeconds: number;
  errors: {
    timeout: { code: string; message: string };
    unresolved: { code: string; message: string };
  };
};

const rawContract = JSON.parse(readFileSync(CONTRACT_JSON_PATH, 'utf8')) as SystemSearchContract;

describe('system search contract', () => {
  it('defines the canonical timeout and error contract', () => {
    expect(validateSystemSearchContract(rawContract)).toEqual({
      timeoutSeconds: 30,
      errors: {
        timeout: {
          code: 'ERR_SYSTEM_SEARCH_TIMEOUT',
          message: 'The system search index did not respond.',
        },
        unresolved: {
          code: 'ERR_SYSTEM_SEARCH_UNRESOLVED',
          message: 'The system search index could not resolve this result.',
        },
      },
    });
    expect(SYSTEM_SEARCH_CONTRACT).toEqual(rawContract);
  });

  it('rejects malformed contract entries', () => {
    expect(() => validateSystemSearchContract({ ...rawContract, timeoutSeconds: 0 })).toThrow();
    expect(() =>
      validateSystemSearchContract({
        ...rawContract,
        errors: { timeout: rawContract.errors.timeout },
      })
    ).toThrow();
    expect(() =>
      validateSystemSearchContract({
        ...rawContract,
        errors: {
          ...rawContract.errors,
          unresolved: { ...rawContract.errors.unresolved, code: rawContract.errors.timeout.code },
        },
      })
    ).toThrow();
  });

  it('matches the generated Swift, Kotlin, and TypeScript files', () => {
    expect(readFileSync(SWIFT_OUTPUT_PATH, 'utf8')).toBe(generateSwiftSource(rawContract));
    expect(readFileSync(KOTLIN_OUTPUT_PATH, 'utf8')).toBe(generateKotlinSource(rawContract));
    expect(readFileSync(TYPESCRIPT_OUTPUT_PATH, 'utf8')).toBe(
      generateTypeScriptSource(rawContract)
    );
  });

  it('escapes contract messages for each target language', () => {
    const contract: SystemSearchContract = {
      timeoutSeconds: 30,
      errors: {
        timeout: { code: 'ERR_TIMEOUT', message: 'price $\b\f\u0001\n"\\' },
        unresolved: { code: 'ERR_UNRESOLVED', message: "it's \u2028 fine" },
      },
    };

    const swift = generateSwiftSource(contract);
    expect(swift).toContain('"price $\\u{8}\\u{C}\\u{1}\\n\\"\\\\"');
    expect(swift).not.toContain('\\b');
    expect(swift).not.toContain('\\f');
    expect(swift).not.toMatch(/\\u[0-9A-F]{4}/);

    const kotlin = generateKotlinSource(contract);
    expect(kotlin).toContain('"price \\$\\b\\u000C\\u0001\\n\\"\\\\"');
    expect(kotlin).not.toContain('\\f');

    const typescript = generateTypeScriptSource(contract);
    expect(typescript).toContain("'price $\\b\\f\\u0001\\n\"\\\\'");
    expect(typescript).toContain("'it\\'s \\u2028 fine'");
  });

  it('keeps consumers free of hardcoded contract literals', () => {
    expect(checkSystemSearchContract()).toEqual([]);
  });
});
