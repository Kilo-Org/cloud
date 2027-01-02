// eslint-disable-next-line import/no-nodejs-modules -- vitest-only drift guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only drift guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const contract = JSON.parse(read('../../plugins/launcher-surfaces-contract.json')) as {
  payloadKeys: Record<string, string>;
  nullablePayloadKeys: Record<string, string>;
};

const expectedKeys = [
  'newAgentUrl',
  'newAgentLabel',
  'needsInputUrl',
  'needsInputLabel',
  'openLastSessionUrl',
  'openLastSessionLabel',
];
const expectedNullableKeys = ['needsInputUrl', 'openLastSessionUrl'];

const tsSource = read('./native-launcher-surfaces.ts');
const androidSource = read(
  '../../modules/kilo-launcher-surfaces/android/src/main/java/com/kilocode/kilaunchersurfaces/LauncherSurfacesStore.kt'
);
const swiftSource = read(
  '../../modules/kilo-launcher-surfaces/ios/KiloLauncherSurfacesPayload.swift'
);

describe('launcher surfaces payload contract', () => {
  it('defines the canonical payload keys and their nullability', () => {
    expect(Object.keys(contract.payloadKeys)).toEqual(expectedKeys);
    expect(Object.values(contract.payloadKeys)).toEqual(expectedKeys);
    expect(Object.keys(contract.nullablePayloadKeys)).toEqual(expectedNullableKeys);
    expect(Object.values(contract.nullablePayloadKeys)).toEqual(expectedNullableKeys);
  });

  it('derives the TypeScript payload type from the contract', () => {
    expect(tsSource).toContain("from '../../plugins/launcher-surfaces-contract.json'");
    expect(tsSource).toMatch(
      /type LauncherSurfacesPayloadKey\s*=\s*keyof typeof LAUNCHER_SURFACES_CONTRACT\.payloadKeys;/
    );
    expect(tsSource).toMatch(
      /type LauncherSurfacesNullablePayloadKey\s*=\s*keyof typeof LAUNCHER_SURFACES_CONTRACT\.nullablePayloadKeys;/
    );
    expect(tsSource).toContain(
      '[K in LauncherSurfacesPayloadKey]: K extends LauncherSurfacesNullablePayloadKey'
    );
    for (const key of expectedKeys) {
      expect(tsSource).not.toMatch(new RegExp(`\\b${key}:\\s*(string|null)`));
    }
  });

  it('keeps Android SharedPreferences keys aligned with the contract', () => {
    const constants = Object.fromEntries(
      [...androidSource.matchAll(/const val (KEY_[A-Z0-9_]+) = "([^"]+)"/g)].map(match => [
        match[1],
        match[2],
      ])
    ) as Record<string, string>;
    const expectedConstants = {
      KEY_NEW_AGENT_URL: 'newAgentUrl',
      KEY_NEW_AGENT_LABEL: 'newAgentLabel',
      KEY_NEEDS_INPUT_URL: 'needsInputUrl',
      KEY_NEEDS_INPUT_LABEL: 'needsInputLabel',
      KEY_OPEN_LAST_SESSION_URL: 'openLastSessionUrl',
      KEY_OPEN_LAST_SESSION_LABEL: 'openLastSessionLabel',
    };
    expect(constants).toEqual(expectedConstants);
    expect(Object.values(constants).sort()).toEqual([...expectedKeys].sort());
  });

  it('uses the Swift payload key constants without inline key literals', () => {
    const enumMatch = /enum KiloLauncherSurfacesPayloadKey \{([\s\S]*?)\n\}/.exec(swiftSource);
    expect(enumMatch).not.toBeNull();
    const enumBody = enumMatch?.[1];
    if (!enumMatch || !enumBody) {
      throw new Error('KiloLauncherSurfacesPayloadKey enum not found');
    }
    const constants = Object.fromEntries(
      [...enumBody.matchAll(/static let (\w+) = "([^"]+)"/g)].map(match => [match[1], match[2]])
    ) as Record<string, string>;
    expect(Object.keys(constants)).toEqual(expectedKeys);
    for (const key of expectedKeys) {
      expect(constants[key]).toBe(key);
    }

    const outsideEnum = swiftSource.replace(enumMatch[0], '');
    for (const key of expectedKeys) {
      expect(outsideEnum).not.toContain(`"${key}"`);
      expect(outsideEnum).toContain(`KiloLauncherSurfacesPayloadKey.${key}`);
    }
    const referenceCount = (key: string) =>
      (outsideEnum.match(new RegExp(`KiloLauncherSurfacesPayloadKey\\.${key}\\b`, 'g')) ?? [])
        .length;
    expect(referenceCount('newAgentUrl')).toBe(2);
    expect(referenceCount('newAgentLabel')).toBe(2);
    for (const key of expectedKeys.filter(
      candidate => !['newAgentUrl', 'newAgentLabel'].includes(candidate)
    )) {
      expect(referenceCount(key)).toBe(1);
    }
  });
});
