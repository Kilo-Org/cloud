/* eslint-disable import/no-nodejs-modules -- the compile check shells out to the Swift toolchain, which only a Node test can do */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const SOURCE = readFileSync(new URL('ios/HomeWidgetTimelinePolicy.swift', import.meta.url), 'utf8');
const STORE_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefreshStore.swift', import.meta.url),
  'utf8'
);
const PODSPEC_SOURCE = readFileSync(
  new URL('ios/HomeWidgetRefresh.podspec', import.meta.url),
  'utf8'
);
const PLUGIN_SOURCE = readFileSync(
  new URL('../../plugins/withHomeWidgetRefresh.js', import.meta.url),
  'utf8'
);

// The refresh store compiles this file into both the app pod and the widget
// extension, so it must stay free of UI, storage, security and Expo modules.
const FORBIDDEN_MODULES = ['UIKit', 'WidgetKit', 'SwiftUI', 'Security', 'ExpoModulesCore'] as const;

const toolchain = swiftToolchain();

it('keeps the timeline policy free of UI, storage and Expo modules', () => {
  for (const forbidden of FORBIDDEN_MODULES) {
    expect(SOURCE, forbidden).not.toContain(forbidden);
  }
  expect(PODSPEC_SOURCE).toContain("'HomeWidgetTimelinePolicy.swift'");
  expect(PLUGIN_SOURCE).toContain("'HomeWidgetTimelinePolicy.swift'");
  expect(STORE_SOURCE).toContain('HomeWidgetTimelinePolicy.addingExpiryFrame(');
  expect(STORE_SOURCE).toContain('HomeWidgetTimelinePolicy.isExpired(');
});

function runSwiftTimelineChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'home-widget-timeline-'));
  const binary = join(directory, 'timeline-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/HomeWidgetTimelinePolicy.swift', import.meta.url)),
      fileURLToPath(new URL('tests/HomeWidgetTimelinePolicyTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain(
      'HomeWidgetTimelinePolicy: all checks passed'
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (toolchain !== undefined) {
  it('executes the native timeline policy checks', () => {
    runSwiftTimelineChecks(toolchain);
  });
}
