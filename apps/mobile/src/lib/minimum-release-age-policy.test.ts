// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Dependency-contract guard for the repository release-age policy in
// pnpm-workspace.yaml. The global minimumReleaseAge gate must stay intact, every
// new exemption must name only exact versions of one package (a name-only
// or wildcard entry would un-gate future releases), and every
// pre-existing base exclusion must survive unchanged.
const EXPECTED_MINIMUM_RELEASE_AGE_MINUTES = 6842;

const BASE_EXCLUDE_ENTRIES = [
  'tsx',
  'expo-dev-client',
  'expo-dev-launcher',
  'expo-dev-menu',
  'expo-dev-menu-interface',
  'expo-manifests',
  'expo-updates-interface',
  '@expo/schema-utils',
  '@typescript/native-preview',
  '@typescript/native-preview-darwin-arm64',
  '@typescript/native-preview-darwin-x64',
  '@typescript/native-preview-linux-arm',
  '@typescript/native-preview-linux-arm64',
  '@typescript/native-preview-linux-x64',
  '@typescript/native-preview-win32-arm64',
  '@typescript/native-preview-win32-x64',
  '@ai-sdk/anthropic',
  '@anthropic-ai/sdk',
  '@kilocode/sdk',
  'openclaw',
] as const;

// Two mobile pins must move without waiting out the gate: FlashList 2.3.3
// carries the EngagedIndicesTracker scroll-window fix the agent transcript list
// depends on, and react-native-reanimated 4.7.1 carries the stability fixes the
// app needs. One exact package@version each.
const MOBILE_EXACT_EXCLUDE_ENTRIES = [
  '@shopify/flash-list@2.3.3',
  'react-native-reanimated@4.7.1',
] as const;

// Bun 1.4.4 rejects the compromised eMudhra chains, and the wrapper dev types
// must equal the runtime the image-version contract test pins, so the types
// pair moves with it. Types only: no runtime code and no install scripts.
const BUN_TYPES_EXACT_EXCLUDE_ENTRIES = ['@types/bun@1.4.4', 'bun-types@1.4.4'] as const;
// ws 8.23.2 and 7.5.15 are the first releases outside GHSA-rx28-c24h-x234 and
// GHSA-w7p6-25gg-jppr. pnpm uses the first matching rule, so both exact
// versions share it. Remove once the releases are older than the window.
const WS_SECURITY_EXCLUDE_ENTRIES = ['ws@7.5.15 || 8.23.2'] as const;
// Allow stable major.minor.patch pins, including an explicit list for one package.
const EXACT_PINS_PATTERN = /^(?:@[^@/\s]+\/)?[^@/\s]+@\d+\.\d+\.\d+(?: \|\| \d+\.\d+\.\d+)*$/;

const workspaceYamlPath = fileURLToPath(
  new URL('../../../../pnpm-workspace.yaml', import.meta.url)
);
const workspaceYaml = readFileSync(workspaceYamlPath, 'utf8');

function parseExcludeEntries(source: string): string[] {
  const lines = source.split('\n');
  const sectionStart = lines.indexOf('minimumReleaseAgeExclude:');
  if (sectionStart === -1) {
    throw new Error('minimumReleaseAgeExclude section not found in pnpm-workspace.yaml');
  }
  const entries: string[] = [];
  for (let i = sectionStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    // A line without two-space indentation is the next top-level key and ends
    // the section; comment and blank lines inside the section are skipped.
    if (line === undefined || !line.startsWith('  ')) {
      break;
    }
    const entry = /^ {2}- (.+)$/.exec(line)?.[1];
    if (entry !== undefined) {
      entries.push(entry.trim().replace(/^'(.*)'$/, '$1'));
    }
  }
  return entries;
}

const excludeEntries = parseExcludeEntries(workspaceYaml);
const baseExcludes: readonly string[] = BASE_EXCLUDE_ENTRIES;
const newExclusions = excludeEntries.filter(entry => !baseExcludes.includes(entry));

describe('minimum release age policy contract', () => {
  it('keeps the global release-age gate at 6842 minutes', () => {
    const match = /^minimumReleaseAge: (\d+)$/m.exec(workspaceYaml);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(EXPECTED_MINIMUM_RELEASE_AGE_MINUTES);
  });

  it('excludes exactly the base list plus the mobile, Bun-types and ws exact versions', () => {
    const expected = [
      ...BASE_EXCLUDE_ENTRIES,
      ...MOBILE_EXACT_EXCLUDE_ENTRIES,
      ...BUN_TYPES_EXACT_EXCLUDE_ENTRIES,
      ...WS_SECURITY_EXCLUDE_ENTRIES,
    ];
    expect(excludeEntries).toEqual(expected);
  });

  it('scopes every new exclusion to exact versions of one package', () => {
    expect(newExclusions).toEqual([
      ...MOBILE_EXACT_EXCLUDE_ENTRIES,
      ...BUN_TYPES_EXACT_EXCLUDE_ENTRIES,
      ...WS_SECURITY_EXCLUDE_ENTRIES,
    ]);
    for (const entry of newExclusions) {
      expect(entry).toMatch(EXACT_PINS_PATTERN);
    }
  });

  it.each(['ws@8.x', 'ws@7.5.15 || *', 'ws@7.5.15 || ^8.23.2'])(
    'rejects open-ended exclusion %s',
    entry => {
      expect(entry).not.toMatch(EXACT_PINS_PATTERN);
    }
  );

  it('preserves every base exclusion unchanged', () => {
    for (const base of BASE_EXCLUDE_ENTRIES) {
      expect(excludeEntries).toContain(base);
    }
    // Base entries keep their name-only style: none of them was rewritten to
    // carry a version suffix.
    for (const entry of excludeEntries) {
      if (baseExcludes.includes(entry)) {
        expect(baseExcludes).toContain(entry);
      }
    }
  });
});
