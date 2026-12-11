import { describe, expect, test } from '@jest/globals';

import {
  RENAMED_FEATURES,
  UNKNOWN_FEATURE,
  canonicalFeatureName,
  rawFeatureNamesFor,
} from './canonical-features';

describe('canonicalFeatureName', () => {
  test.each([
    ['vscode-extension', 'vscode'],
    ['jetbrains-extension', 'jetbrains'],
    ['slack', 'kilo_bot'],
    ['bot', 'kilo_bot'],
    ['discord', 'kilo_bot'],
    ['kilo-claw', 'kilo_claw'],
    ['kiloclaw', 'kilo_claw'],
    ['cloud-agent', 'cloud_agents'],
    ['cloud-agent-web', 'cloud_agents'],
    ['direct-gateway', 'kilo_gateway'],
    ['openclaw', 'kilo_gateway'],
    ['gas-town', 'gas_town'],
    ['gastown', 'gas_town'],
  ])('maps raw %s to %s', (raw, canonical) => {
    expect(canonicalFeatureName(raw)).toBe(canonical);
  });

  test('keeps raw values that are already canonical or have no mapping', () => {
    expect(canonicalFeatureName('cli')).toBe('cli');
    expect(canonicalFeatureName('autocomplete')).toBe('autocomplete');
    expect(canonicalFeatureName('some-new-feature')).toBe('some-new-feature');
    expect(canonicalFeatureName('vscode')).toBe('vscode');
  });

  test('labels a missing feature as unknown', () => {
    expect(UNKNOWN_FEATURE).toBe('unknown');
    expect(canonicalFeatureName(null)).toBe('unknown');
  });
});

describe('rawFeatureNamesFor', () => {
  test('covers the canonical name itself and every raw alias of it', () => {
    expect(rawFeatureNamesFor('kilo_bot').sort()).toEqual(['bot', 'discord', 'kilo_bot', 'slack']);
    expect(rawFeatureNamesFor('cloud_agents').sort()).toEqual([
      'cloud-agent',
      'cloud-agent-web',
      'cloud_agents',
    ]);
    expect(rawFeatureNamesFor('kilo_gateway').sort()).toEqual([
      'direct-gateway',
      'kilo_gateway',
      'openclaw',
    ]);
    expect(rawFeatureNamesFor('gas_town').sort()).toEqual(['gas-town', 'gas_town', 'gastown']);
    expect(rawFeatureNamesFor('kilo_claw').sort()).toEqual(['kilo-claw', 'kilo_claw', 'kiloclaw']);
  });

  test('a canonical name also covers a raw value stored under it', () => {
    expect(rawFeatureNamesFor('vscode')).toEqual(['vscode', 'vscode-extension']);
  });

  test('an unmapped value covers only itself', () => {
    expect(rawFeatureNamesFor('cli')).toEqual(['cli']);
    expect(rawFeatureNamesFor('some-new-feature')).toEqual(['some-new-feature']);
  });

  test('an alias name covers nothing, because the API only knows canonical names', () => {
    expect(rawFeatureNamesFor('slack')).toEqual([]);
    expect(rawFeatureNamesFor('openclaw')).toEqual([]);
  });
});

describe('RENAMED_FEATURES', () => {
  test('lists only aliases whose canonical name differs', () => {
    expect(RENAMED_FEATURES).toContainEqual(['slack', 'kilo_bot']);
    expect(RENAMED_FEATURES).not.toContainEqual(['cli', 'cli']);
    expect(RENAMED_FEATURES.every(([raw, canonical]) => raw !== canonical)).toBe(true);
  });
});
