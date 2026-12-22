import { describe, expect, it } from 'vitest';
import {
  RUNTIME_ARTIFACT_HANDOFF_PREFIX,
  RUNTIME_ARTIFACT_STORAGE_PREFIX,
  assertRuntimeArtifactKey,
  isValidRuntimeArtifactKey,
  runtimeArtifactHandoffKey,
} from './runtime-artifact-keys.js';

const VALID_SHA = 'a'.repeat(40);
const VALID_KEY = `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/${'b'.repeat(64)}`;

describe('isValidRuntimeArtifactKey', () => {
  it.each([
    VALID_KEY,
    `${RUNTIME_ARTIFACT_STORAGE_PREFIX}a`,
    `${RUNTIME_ARTIFACT_STORAGE_PREFIX}releases/${VALID_SHA}.json`,
    `${RUNTIME_ARTIFACT_STORAGE_PREFIX}bases/input-1.json`,
    `${RUNTIME_ARTIFACT_STORAGE_PREFIX}handoffs/${VALID_SHA}.json`,
    `${RUNTIME_ARTIFACT_STORAGE_PREFIX}sources/cli-linux-x64-baseline-1.2.3-${VALID_SHA}.tgz`,
    `${RUNTIME_ARTIFACT_STORAGE_PREFIX}abcdefghijklmnopqrstuvwxyz0123456789/._-`,
  ])('accepts valid key %s', key => {
    expect(isValidRuntimeArtifactKey(key)).toBe(true);
  });

  it.each([
    ['empty string', ''],
    ['prefix without trailing slash', 'runtime-artifacts/v1'],
    ['bare prefix with empty suffix', RUNTIME_ARTIFACT_STORAGE_PREFIX],
    ['prefix missing version', 'runtime-artifacts/'],
    ['leading prefix', `prefix${VALID_KEY}`],
    ['leading slash', `/${VALID_KEY}`],
    ['leading newline', `\n${VALID_KEY}`],
    ['trailing newline', `${VALID_KEY}\n`],
    ['trailing space', `${VALID_KEY} `],
    ['trailing query', `${VALID_KEY}?version=1`],
    ['trailing fragment', `${VALID_KEY}#section`],
  ])('rejects boundary/anchor violation: %s', (_label, key) => {
    expect(isValidRuntimeArtifactKey(key)).toBe(false);
  });

  it.each([
    ['uppercase letter', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}Objects/${VALID_SHA}`],
    ['space inside', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/a b`],
    ['tab inside', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/a\tb`],
    ['backslash', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects\\a`],
    ['percent encoding', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/%2e%2e`],
    ['colon', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/a:b`],
    ['null byte', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/a\0b`],
    ['non-ascii', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/caf\u00e9`],
  ])('rejects disallowed character: %s', (_label, key) => {
    expect(isValidRuntimeArtifactKey(key)).toBe(false);
  });

  it.each([
    ['parent traversal', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}../escape`],
    ['path traversal segment', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/..`],
    ['embedded double dot', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/a..b`],
    ['double dot at start of suffix', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}..`],
  ])('rejects double-dot traversal: %s', (_label, key) => {
    expect(isValidRuntimeArtifactKey(key)).toBe(false);
  });
});

describe('assertRuntimeArtifactKey', () => {
  it('does not throw for valid keys', () => {
    expect(() => assertRuntimeArtifactKey(VALID_KEY)).not.toThrow();
    expect(() => assertRuntimeArtifactKey(`${RUNTIME_ARTIFACT_STORAGE_PREFIX}a`)).not.toThrow();
  });

  it.each([
    ['empty', ''],
    ['bare prefix', RUNTIME_ARTIFACT_STORAGE_PREFIX],
    ['missing trailing slash', 'runtime-artifacts/v1'],
    ['leading prefix', `x${VALID_KEY}`],
    ['trailing newline', `${VALID_KEY}\n`],
    ['uppercase', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}OBJECTS`],
    ['traversal', `${RUNTIME_ARTIFACT_STORAGE_PREFIX}../escape`],
  ])('throws invalid runtime artifact key for %s', (_label, key) => {
    expect(() => assertRuntimeArtifactKey(key)).toThrow('invalid runtime artifact key');
  });
});

describe('runtimeArtifactHandoffKey', () => {
  it('accepts an exact 40-character lowercase hex sha', () => {
    expect(runtimeArtifactHandoffKey(VALID_SHA)).toBe(
      `${RUNTIME_ARTIFACT_HANDOFF_PREFIX}${VALID_SHA}.json`
    );
    expect(runtimeArtifactHandoffKey('0123456789abcdef0123456789abcdef01234567')).toBe(
      `${RUNTIME_ARTIFACT_HANDOFF_PREFIX}0123456789abcdef0123456789abcdef01234567.json`
    );
  });

  it.each([
    ['empty sha', ''],
    ['39 characters', 'a'.repeat(39)],
    ['41 characters', 'a'.repeat(41)],
    ['leading whitespace', ` ${VALID_SHA}`],
    ['trailing whitespace', `${VALID_SHA} `],
    ['leading newline', `\n${VALID_SHA}`],
    ['trailing newline', `${VALID_SHA}\n`],
    ['uppercase hex', 'A'.repeat(40)],
    ['non-hex characters', 'g'.repeat(40)],
    ['mixed valid and invalid', `${'a'.repeat(39)}z`],
  ])('throws invalid runtime source sha for %s', (_label, sha) => {
    expect(() => runtimeArtifactHandoffKey(sha)).toThrow('invalid runtime source sha');
  });
});
