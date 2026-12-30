/* eslint-disable import/no-nodejs-modules -- the compile check shells out to the Swift toolchain, which only a Node test can do */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const SOURCE = readFileSync(
  new URL('ios/HomeWidgetPushRegistration.swift', import.meta.url),
  'utf8'
);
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

// The coordinator is compiled into both the app pod and the widget extension, so
// it must stay free of UI, storage, security and Expo module dependencies.
const FORBIDDEN_MODULES = ['UIKit', 'WidgetKit', 'SwiftUI', 'Security', 'ExpoModulesCore'] as const;

const toolchain = swiftToolchain();

it('keeps the push registration coordinator platform-independent', () => {
  for (const forbidden of FORBIDDEN_MODULES) {
    expect(SOURCE, forbidden).not.toContain(`import ${forbidden}`);
  }
  expect(SOURCE).toContain('static let confirmationTTL: Double =');
  expect(SOURCE).toContain('func isFresh(at now: Double) -> Bool');
  expect(SOURCE).toContain('now >= confirmedAt, now < expiresAt');
  expect(SOURCE).toContain('record.isFresh(at: currentNow)');
  expect(SOURCE).toContain('tx.sequence() == record.sequence');
  expect(SOURCE).toContain('"grantKey": identity.basis.grantKey');
  expect(SOURCE).toContain('"grantId": identity.basis.grantId');
  expect(SOURCE).not.toMatch(/"(?:accessToken|refreshToken|access_token|refresh_token)"/);
});

it('invalidates confirmed push registrations on conflicting transitions', () => {
  expect(STORE_SOURCE).toContain('HomeWidgetPushRegistration.recordKey');
  expect(STORE_SOURCE).toContain('HomeWidgetPushRegistration.Basis(config: previous)');
  expect(STORE_SOURCE).toContain('previousRegistration != nextRegistration');
  expect(STORE_SOURCE).toContain('makePushRegistrationCoordinator().registerStoredPushToken()');
  expect(STORE_SOURCE).toContain('(200...299).contains(http.statusCode)');
  // Clear, retirement, background disable and fixture transitions all remove the record.
  const clearData = STORE_SOURCE.slice(
    STORE_SOURCE.indexOf('private static func clearWidgetDataLocked('),
    STORE_SOURCE.indexOf('static func disableBackground()')
  );
  expect(clearData).toContain('removeObject(forKey: HomeWidgetPushRegistration.recordKey)');
  const disable = STORE_SOURCE.slice(
    STORE_SOURCE.indexOf('static func disableBackground()'),
    STORE_SOURCE.indexOf('static func clearUtsRefusal(')
  );
  expect(disable).toContain('removeObject(forKey: HomeWidgetPushRegistration.recordKey)');
  const fixture = STORE_SOURCE.slice(
    STORE_SOURCE.indexOf('static func fixture('),
    STORE_SOURCE.indexOf('static func fixtureLocale(')
  );
  expect(fixture).toContain('removeObject(forKey: HomeWidgetPushRegistration.recordKey)');
});

it('compiles the coordinator into both the app pod and widget extension', () => {
  expect(PODSPEC_SOURCE).toContain("'HomeWidgetPushRegistration.swift'");
  expect(PLUGIN_SOURCE).toContain("'HomeWidgetPushRegistration.swift'");
});

function runSwiftRegistrationChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'home-widget-push-registration-'));
  const binary = join(directory, 'push-registration-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/HomeWidgetPushRegistration.swift', import.meta.url)),
      fileURLToPath(new URL('tests/HomeWidgetPushRegistrationTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (toolchain !== undefined) {
  it('executes the native push registration checks', () => {
    runSwiftRegistrationChecks(toolchain);
  });
}
