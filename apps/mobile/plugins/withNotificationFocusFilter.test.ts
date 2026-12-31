import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

interface ModConfig {
  name: string;
  slug: string;
  version: string;
  ios: {
    bundleIdentifier: string;
    version: string;
    buildNumber: string;
  };
  modRequest: {
    projectRoot: string;
    platformProjectRoot: string;
  };
  mods?: {
    ios?: {
      dangerous?: (config: ModConfig) => Promise<ModConfig>;
    };
  };
}

const require = createRequire(import.meta.url);
const withNotificationFocusFilter = require('./withNotificationFocusFilter.js') as (
  config: ModConfig,
  props?: { appGroupIdentifier?: string }
) => ModConfig;

const temporaryProjects: string[] = [];

afterEach(() => {
  for (const root of temporaryProjects.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function prebuildExtension(swiftSource: string): Promise<string> {
  const root = mkdtempSync(path.join(tmpdir(), 'notification-focus-filter-'));
  temporaryProjects.push(root);
  const moduleDirectory = path.join(root, 'modules', 'notification-focus-filter', 'ios');
  const extensionDirectory = path.join(moduleDirectory, 'NotificationServiceExtension');
  mkdirSync(extensionDirectory, { recursive: true });
  writeFileSync(path.join(extensionDirectory, 'NotificationService.swift'), swiftSource);
  writeFileSync(
    path.join(moduleDirectory, 'NotificationFocusFilterStorage.swift'),
    'import Foundation\n'
  );

  const platformProjectRoot = path.join(root, 'ios');
  const config: ModConfig = {
    name: 'Kilo',
    slug: 'kilo',
    version: '1.0.0',
    ios: {
      bundleIdentifier: 'com.kilocode.kiloapp',
      version: '1.0.0',
      buildNumber: '1',
    },
    modRequest: {
      projectRoot: root,
      platformProjectRoot,
    },
  };
  const configured = withNotificationFocusFilter(config);
  const dangerous = configured.mods?.ios?.dangerous;
  if (typeof dangerous !== 'function') {
    throw new Error('plugin exposes no ios dangerous mod');
  }
  await dangerous(configured);
  return readFileSync(
    path.join(platformProjectRoot, 'NotificationServiceExtension', 'Info.plist'),
    'utf8'
  );
}

describe('withNotificationFocusFilter', () => {
  it('reads the shared app group Info.plist key from the iOS app contract', async () => {
    const contract = JSON.parse(
      readFileSync(new URL('./ios-app-contract.json', import.meta.url), 'utf8')
    ) as { appGroupIdentifier: string; appGroupInfoPlistKey: string };
    const source = readFileSync(
      new URL('./withNotificationFocusFilter.js', import.meta.url),
      'utf8'
    );
    const plist = await prebuildExtension(
      'final class PluginNotificationExtension: UNNotificationServiceExtension {}\n'
    );
    expect(plist).toContain(`<key>${contract.appGroupInfoPlistKey}</key>`);
    expect(plist).toContain(`<string>${contract.appGroupIdentifier}</string>`);
    expect(source).toContain('IOS_APP_CONTRACT.appGroupInfoPlistKey');
    expect(source).not.toContain('<key>KiloAppGroupIdentifier</key>');
  });

  it('derives the principal class from the Swift extension declaration', async () => {
    const plist = await prebuildExtension(
      'final class PluginNotificationExtension: UNNotificationServiceExtension {}\n'
    );
    expect(plist).toContain('<string>$(PRODUCT_MODULE_NAME).PluginNotificationExtension</string>');
    expect(plist).not.toContain('$(PRODUCT_MODULE_NAME).NotificationService<');
  });

  it('fails prebuild when the Swift source declares no notification service extension', async () => {
    await expect(prebuildExtension('final class SomeOtherClass: NSObject {}\n')).rejects.toThrow(
      /UNNotificationServiceExtension subclass/
    );
  });

  it('ignores declarations inside comments and string literals', async () => {
    for (const source of [
      '// final class Commented: UNNotificationServiceExtension {}\nfinal class Other: NSObject {}\n',
      '/* /* nested */ final class BlockCommented: UNNotificationServiceExtension {} */\n',
      'let source = "final class InString: UNNotificationServiceExtension {}"\n',
      'let source = """\nfinal class InMultilineString: UNNotificationServiceExtension {}\n"""\n',
      'let source = #"final class InRawString: UNNotificationServiceExtension {}"#\n',
      'let source = "before \\" final class InEscapedString: UNNotificationServiceExtension {}"\n',
      'let source = #"before \\#" final class InEscapedRawString: UNNotificationServiceExtension {}"#\n',
      'let source = "\\(foo("final class InInterpolation: UNNotificationServiceExtension {}"))"\n',
      'let source = #"\\(foo("final class InRawInterpolation: UNNotificationServiceExtension {}"))"#\n',
      'let source = #/final class InExtendedRegex: UNNotificationServiceExtension {}/#\n',
      'let source = ##/final class InExtendedRegexDelimiter: UNNotificationServiceExtension {}/##\n',
    ]) {
      await expect(prebuildExtension(source)).rejects.toThrow(
        /UNNotificationServiceExtension subclass/
      );
    }

    const plist = await prebuildExtension(
      '// final class Commented: UNNotificationServiceExtension {}\nfinal class Real: UNNotificationServiceExtension {}\n'
    );
    expect(plist).toContain('<string>$(PRODUCT_MODULE_NAME).Real</string>');
    expect(plist).not.toContain('Commented');

    const interpolated = await prebuildExtension(
      'let source = "\\(foo("class Fake: UNNotificationServiceExtension {}"))"\nfinal class Real: UNNotificationServiceExtension {}\n'
    );
    expect(interpolated).toContain('<string>$(PRODUCT_MODULE_NAME).Real</string>');
    expect(interpolated).not.toContain('Fake');
  });
});
