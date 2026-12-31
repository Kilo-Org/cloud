/* eslint-disable import/no-nodejs-modules -- the compile check shells out to the Swift toolchain, which only a Node test can do */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const SOURCE = readFileSync(new URL('ios/HomeWidgetUtsPolicy.swift', import.meta.url), 'utf8');
const UTS_SOURCE = readFileSync(new URL('ios/HomeWidgetUts.swift', import.meta.url), 'utf8');
const ANDROID_SOURCE = readFileSync(
  new URL(
    'android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetUtsPolicy.kt',
    import.meta.url
  ),
  'utf8'
);
const ANDROID_UTS_SOURCE = readFileSync(
  new URL('android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetUts.kt', import.meta.url),
  'utf8'
);

// The widget target compiles this file beside the app module, so a decision
// shared by both must not reach for a UI, security or Expo module.
const FORBIDDEN_MODULES = ['UIKit', 'WidgetKit', 'SwiftUI', 'Security', 'ExpoModulesCore'] as const;

const toolchain = swiftToolchain();

it('keeps the policy free of UI, storage and Expo modules', () => {
  for (const forbidden of FORBIDDEN_MODULES) {
    expect(SOURCE, forbidden).not.toContain(forbidden);
  }
});

it('derives the persisted renewal limit from the shared replacement margin predicate', () => {
  const policyStart = SOURCE.indexOf('static func refreshLimited(');
  expect(policyStart).toBeGreaterThanOrEqual(0);
  const policyBody = SOURCE.slice(policyStart, SOURCE.indexOf('\n  }', policyStart));
  // Renewal marks a grant limited only when its remaining refresh lifetime is
  // strictly inside the replacement margin; the exact boundary stays reusable.
  expect(policyBody).toContain('refreshExpiresAt - now < replacementMargin');
  expect(policyBody).not.toContain('refreshExpiresAt - now <= replacementMargin');

  const renewStart = UTS_SOURCE.indexOf('static func renew(');
  expect(renewStart).toBeGreaterThanOrEqual(0);
  const renewBody = UTS_SOURCE.slice(
    renewStart,
    UTS_SOURCE.indexOf('\n  private static func claimsOf', renewStart)
  );
  expect(renewBody).toContain('HomeWidgetUtsPolicy.refreshLimited(');
  expect(renewBody).toContain('replacementMargin: replacementMargin');
  // The renewal path cannot drift by recomputing its own seven-day literal.
  expect(renewBody).not.toMatch(/86_400_000|7 \* day/);
});

it('derives Android renewal limits from the shared replacement margin predicate', () => {
  const policyStart = ANDROID_SOURCE.indexOf('fun refreshLimited(');
  expect(policyStart).toBeGreaterThanOrEqual(0);
  const policyBody = ANDROID_SOURCE.slice(policyStart, ANDROID_SOURCE.indexOf('\n\n', policyStart));
  // Renewal marks a grant limited only when its remaining refresh lifetime is
  // strictly inside the replacement margin; the exact boundary stays reusable.
  expect(policyBody).toContain('refreshExpiresAt - now < replacementMargin');
  expect(policyBody).not.toContain('refreshExpiresAt - now <= replacementMargin');

  const renewStart = ANDROID_UTS_SOURCE.indexOf('fun renew(');
  expect(renewStart).toBeGreaterThanOrEqual(0);
  const renewBody = ANDROID_UTS_SOURCE.slice(renewStart);
  expect(renewBody).toContain('HomeWidgetUtsPolicy.refreshLimited(');
  expect(renewBody).toContain('REPLACEMENT_MARGIN');
  // The renewal path cannot drift by recomputing its own seven-day literal.
  expect(renewBody).not.toMatch(/86_400_000|7 \* day/);
});

function runSwiftPolicyChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'home-widget-uts-policy-'));
  const binary = join(directory, 'policy-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/HomeWidgetUtsPolicy.swift', import.meta.url)),
      fileURLToPath(new URL('tests/HomeWidgetUtsPolicyTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// The skip decision and the compiler the body receives come from the one probe
// result, so a host with no usable toolchain skips instead of throwing.
if (toolchain === undefined) {
  it.skip('executes the native UTS policy checks');
} else {
  it('executes the native UTS policy checks', () => {
    runSwiftPolicyChecks(toolchain);
  });
}
