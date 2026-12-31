/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads native sources under Node, never bundled into the app */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { LAUNCHER_SURFACES_PAYLOAD_KEYS } from '../../src/lib/launcher-surfaces';

const moduleDir = fileURLToPath(new URL('.', import.meta.url));
const androidSourceDir = join(moduleDir, 'android/src/main/java/com/kilocode/kilaunchersurfaces');
const tsContractPath = join(moduleDir, '../../src/lib/launcher-surfaces.ts');
const nativeTsPath = join(moduleDir, '../../src/lib/native-launcher-surfaces.ts');
const swiftPayloadPath = join(moduleDir, 'ios/KiloLauncherSurfacesPayload.swift');

const KEY_PATTERN =
  /"(newAgentUrl|newAgentLabel|needsInputUrl|needsInputLabel|openLastSessionUrl|openLastSessionLabel)"/g;

function keyLiteralCounts(source: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of source.matchAll(KEY_PATTERN)) {
    const key = match[1];
    if (key) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

describe('launcher surfaces payload key contract', () => {
  const canonicalKeys = sorted(LAUNCHER_SURFACES_PAYLOAD_KEYS);

  it('keeps the canonical contract at the six expected keys', () => {
    expect(canonicalKeys).toEqual(
      sorted([
        'newAgentUrl',
        'newAgentLabel',
        'needsInputUrl',
        'needsInputLabel',
        'openLastSessionUrl',
        'openLastSessionLabel',
      ])
    );
  });

  it('gives the TypeScript payload type exactly the canonical keys', () => {
    const source = readFileSync(tsContractPath, 'utf8');
    const match = /export type LauncherSurfacesPayload = \{([\s\S]*?)\};/.exec(source);
    expect(match, 'LauncherSurfacesPayload is declared in launcher-surfaces.ts').not.toBeNull();
    const body = match?.[1] ?? '';
    const typeKeys = sorted(
      [...body.matchAll(/^\s*(\w+):/gm)].flatMap(field => (field[1] ? [field[1]] : []))
    );

    expect(typeKeys).toEqual(canonicalKeys);
    expect(readFileSync(nativeTsPath, 'utf8')).not.toMatch(/type LauncherSurfacesPayload =/);
  });

  it('declares each Android payload key literal once, in LauncherSurfacesStore.kt', () => {
    const storeFile = 'LauncherSurfacesStore.kt';
    const kotlinFiles = readdirSync(androidSourceDir).filter(name => name.endsWith('.kt'));
    expect(kotlinFiles).toContain(storeFile);

    const declared = new Map<string, number>();
    for (const file of kotlinFiles) {
      const counts = keyLiteralCounts(readFileSync(join(androidSourceDir, file), 'utf8'));
      for (const [key, count] of counts) {
        if (file === storeFile) {
          declared.set(key, (declared.get(key) ?? 0) + count);
        } else {
          throw new Error(`${file} must reference LauncherSurfacesStore constants, not "${key}"`);
        }
      }
    }

    expect(sorted(declared.keys())).toEqual(canonicalKeys);
    for (const key of canonicalKeys) {
      expect(declared.get(key), `Android literal count for ${key}`).toBe(1);
    }
  });

  it('declares each Swift payload key literal once and uses constants', () => {
    const source = readFileSync(swiftPayloadPath, 'utf8');
    const counts = keyLiteralCounts(source);

    expect(sorted(counts.keys())).toEqual(canonicalKeys);
    for (const key of canonicalKeys) {
      expect(counts.get(key), `Swift literal count for ${key}`).toBe(1);
    }

    expect(source).toContain('private enum LauncherPayloadKey');
    for (const [enumCase, key] of [
      ['newAgentUrl', 'newAgentUrl'],
      ['newAgentLabel', 'newAgentLabel'],
      ['needsInputUrl', 'needsInputUrl'],
      ['needsInputLabel', 'needsInputLabel'],
      ['openLastSessionUrl', 'openLastSessionUrl'],
      ['openLastSessionLabel', 'openLastSessionLabel'],
    ] as const) {
      expect(source).toContain(`static let ${enumCase} = "${key}"`);
      expect(source).toContain(`LauncherPayloadKey.${enumCase}`);
    }
  });
});
