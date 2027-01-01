/* eslint-disable import/no-nodejs-modules -- Exercises the build-time resource plugin in Node, not the mobile runtime. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ExportedConfig } from 'expo/config-plugins';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const withAndroidManifestFix: (
  config: ExportedConfig
) => ExportedConfig = require('../../plugins/withAndroidManifestFix.js');
const projectRoot = fileURLToPath(new URL('../..', import.meta.url));
const { name: shrinkSentinelName } = JSON.parse(
  readFileSync(new URL('../../plugins/android-shrink-sentinel.json', import.meta.url), 'utf8')
) as { name: string };

describe('Android native alert title', () => {
  let platformProjectRoot = '';
  let resDir = '';

  beforeEach(() => {
    platformProjectRoot = mkdtempSync(join(tmpdir(), 'kilo-alert-title-'));
    resDir = join(platformProjectRoot, 'app/src/main/res');
  });

  afterEach(() => {
    rmSync(platformProjectRoot, { recursive: true, force: true });
  });

  async function generateResources() {
    const config = withAndroidManifestFix({ name: 'Kilo', slug: 'kilo-app' });
    const resourceMod = config.mods?.android?.dangerous;
    if (!resourceMod) {
      throw new Error('Android resource mod is not registered');
    }
    await resourceMod({
      ...config,
      modResults: {},
      modRawConfig: config,
      modRequest: {
        projectRoot,
        platformProjectRoot,
        platform: 'android',
        modName: 'dangerous',
        introspect: false,
      },
    });
  }

  function effectiveTitleLayout() {
    const override = join(resDir, 'layout/alert_title_layout.xml');
    if (!existsSync(override)) {
      throw new Error('the alert title layout override was not generated');
    }
    return readFileSync(override, 'utf8');
  }

  it('aligns Arabic and English titles to the text start, not the device view direction', async () => {
    await generateResources();

    expect(/android:textAlignment="([^"]+)"/.exec(effectiveTitleLayout())?.[1]).toBe('textStart');
  });

  it('preserves the native title class, ID, and theme attributes', async () => {
    await generateResources();
    const layout = effectiveTitleLayout();

    expect(layout).toContain('com.facebook.react.modules.dialog.DialogTitle');
    expect(layout).toContain('android:id="@+id/alert_title"');
    expect(layout).toContain('style="?android:attr/windowTitleStyle"');
    expect(layout).not.toContain('android:textAlignment="viewStart"');
  });

  it('is repeatable and retains the existing backup and resource-shrinking resources', async () => {
    await generateResources();
    const first = effectiveTitleLayout();
    const firstBackup = readFileSync(join(resDir, 'xml/kilo_backup_rules.xml'), 'utf8');
    const firstExtraction = readFileSync(
      join(resDir, 'xml/kilo_data_extraction_rules.xml'),
      'utf8'
    );
    await generateResources();

    expect(effectiveTitleLayout()).toBe(first);
    expect(readFileSync(join(resDir, 'xml/kilo_backup_rules.xml'), 'utf8')).toBe(firstBackup);
    expect(readFileSync(join(resDir, 'xml/kilo_data_extraction_rules.xml'), 'utf8')).toBe(
      firstExtraction
    );
    expect(readFileSync(join(resDir, `raw/${shrinkSentinelName}`), 'utf8')).toBe(
      'resource shrink sentinel'
    );
  });

  it('excludes the SecureStore preference file and its interrupted-write copy from all backup modes', async () => {
    await generateResources();
    const full = readFileSync(join(resDir, 'xml/kilo_backup_rules.xml'), 'utf8');
    const extraction = readFileSync(join(resDir, 'xml/kilo_data_extraction_rules.xml'), 'utf8');
    const expectedExcludes = [
      '<exclude domain="sharedpref" path="SecureStore.xml"/>',
      '<exclude domain="sharedpref" path="SecureStore.xml.bak"/>',
      '<exclude domain="sharedpref" path="home-widget-refresh.xml"/>',
      '<exclude domain="sharedpref" path="home-widget-refresh.xml.bak"/>',
      '<exclude domain="sharedpref" path="kilo-system-search.xml"/>',
      '<exclude domain="sharedpref" path="kilo-system-search.xml.bak"/>',
      '<exclude domain="sharedpref" path="appsflyer-data.xml"/>',
      '<exclude domain="sharedpref" path="appsflyer-data.xml.bak"/>',
      '<exclude domain="sharedpref" path="appsflyer-purchase-data.xml"/>',
      '<exclude domain="sharedpref" path="appsflyer-purchase-data.xml.bak"/>',
    ];
    const expectedPaths = expectedExcludes.map(rule => /path="([^"]+)"/.exec(rule)?.[1] ?? '');
    const assertSharedPrefRulesHaveXmlSuffix = (xml: string) => {
      const paths = [...xml.matchAll(/<exclude\s+domain="sharedpref"\s+path="([^"]+)"\/>/g)].map(
        match => match[1]
      );
      expect(paths).toEqual(expectedPaths);
      for (const path of paths) {
        expect(path).toMatch(/\.xml(?:\.bak)?$/);
      }
      for (const rule of expectedExcludes) {
        expect(xml).toContain(rule);
      }
      expect(xml.match(/<include\s+domain="sharedpref"\s+path="\."\/>/g)).toHaveLength(1);
    };
    assertSharedPrefRulesHaveXmlSuffix(full);
    for (const mode of ['cloud-backup', 'device-transfer']) {
      const [, settings] = extraction.split(`<${mode}>`);
      const section = settings?.split(`</${mode}>`)[0] ?? '';
      assertSharedPrefRulesHaveXmlSuffix(section);
    }
  });

  it('keeps the override Android-only, where the bundled title layout lacks the capability', () => {
    // No iOS prebuild calls the plugin: iOS bundles no title layout to pin an edge.
    expect(withAndroidManifestFix({ name: 'Kilo', slug: 'kilo-app' }).mods?.ios).toBeUndefined();
  });
});
