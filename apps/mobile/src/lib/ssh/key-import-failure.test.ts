// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { dirname, join } from 'node:path';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { failureMessageKey } from './key-import-failure';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER_SOURCE = readFileSync(join(HERE, 'key-import-failure.ts'), 'utf8')
  .replaceAll(/\/\*[\s\S]*?\*\//g, match => match.replaceAll(/[^\n]/g, ''))
  .replaceAll(/\/\/[^\n]*/g, '');

describe('failureMessageKey', () => {
  it('keeps the passphrase prompt instead of a status message for a wrong passphrase', () => {
    expect(failureMessageKey({ kind: 'wrongPassphrase' })).toBeNull();
  });

  it('has no status message without a failure', () => {
    expect(failureMessageKey(null)).toBeNull();
  });

  it('maps every unreadable failure to its translation key', () => {
    expect(failureMessageKey({ kind: 'unreadable', messageKey: 'ssh.keys.unsupported' })).toBe(
      'ssh.keys.unsupported'
    );
    expect(failureMessageKey({ kind: 'unreadable', messageKey: 'ssh.keys.unreadable' })).toBe(
      'ssh.keys.unreadable'
    );
    expect(failureMessageKey({ kind: 'unreadable', messageKey: 'ssh.import.unreadableFile' })).toBe(
      'ssh.import.unreadableFile'
    );
  });

  it('keeps the translation key type private to this helper module', () => {
    /* eslint-disable @typescript-eslint/consistent-type-imports -- probe whether the type is exported */
    // @ts-expect-error ImportMessageKey is an implementation detail; callers use ImportFailure.
    type InternalKey = import('./key-import-failure').ImportMessageKey;
    /* eslint-enable @typescript-eslint/consistent-type-imports */
    const internalKey: InternalKey | null = null;
    void internalKey;

    // Type exports erase at runtime, so guard the module's public surface too.
    expect(HELPER_SOURCE).toMatch(/(?:^|\n)type ImportMessageKey\s*=/);
    expect(HELPER_SOURCE).not.toMatch(
      /export\s+(?:type|interface|declare|const|let|var|class|enum)\s+ImportMessageKey\b/
    );
    expect(HELPER_SOURCE).not.toMatch(/export\s+(?:type\s+)?\{[^}]*\bImportMessageKey\b[^}]*\}/);
  });
});
