import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const contract = require('./android-widget-contract.js') as {
  ANDROID_WIDGET_NAME: string;
  widgetStringResourceName: (widgetName: string, suffix: string) => string;
  widgetStringResourceRef: (widgetName: string, suffix: string) => string;
  widgetProviderXmlName: (widgetName: string) => string;
};
const {
  ANDROID_WIDGET_NAME,
  widgetStringResourceName,
  widgetStringResourceRef,
  widgetProviderXmlName,
} = contract;

const widgetConfigPath = fileURLToPath(
  new URL('../src/glanceable-android/widget-config.json', import.meta.url)
);
const moduleBuildScripts = [
  '../modules/home-widget-refresh/android/build.gradle',
  '../modules/active-agents-live-update/android/build.gradle',
].map(path => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
const nativeLookups = [
  '../modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
  '../modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/ActiveAgentsDeadlineReceiver.kt',
].map(path => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
const sharedContract = JSON.parse(
  readFileSync(fileURLToPath(new URL('./home-widget-contract.json', import.meta.url)), 'utf8')
) as { widgetName: string };

describe('android widget contract', () => {
  it('takes the canonical widget name from widget-config.json', () => {
    const config = JSON.parse(readFileSync(widgetConfigPath, 'utf8')) as {
      widgets?: { name?: string }[];
    };

    expect(sharedContract.widgetName).toBe('ActiveAgentsWidget');
    expect(config.widgets?.[0]?.name).toBe(sharedContract.widgetName);
    expect(ANDROID_WIDGET_NAME).toBe(sharedContract.widgetName);
  });

  it('disables periodic widget updates while preserving placement and sizing', () => {
    const config = JSON.parse(readFileSync(widgetConfigPath, 'utf8')) as {
      widgets?: Record<string, unknown>[];
    };
    const widget = config.widgets?.[0];

    expect(widget).toEqual({
      name: 'ActiveAgentsWidget',
      minWidth: '110dp',
      minHeight: '40dp',
      targetCellWidth: 4,
      targetCellHeight: 4,
      maxResizeWidth: '440dp',
      maxResizeHeight: '400dp',
      resizeMode: 'horizontal|vertical',
      updatePeriodMillis: 0,
    });
  });

  it('derives label and description resource names from the canonical name', () => {
    expect(widgetStringResourceName(ANDROID_WIDGET_NAME, 'label')).toBe(
      'widget_activeagentswidget_label'
    );
    expect(widgetStringResourceName(ANDROID_WIDGET_NAME, 'description')).toBe(
      'widget_activeagentswidget_description'
    );
  });

  it('derives receiver label references and provider XML filenames from the canonical name', () => {
    expect(widgetStringResourceRef(ANDROID_WIDGET_NAME, 'label')).toBe(
      '@string/widget_activeagentswidget_label'
    );
    expect(widgetStringResourceRef(ANDROID_WIDGET_NAME, 'description')).toBe(
      '@string/widget_activeagentswidget_description'
    );
    expect(widgetProviderXmlName(ANDROID_WIDGET_NAME)).toBe(
      'widgetprovider_activeagentswidget.xml'
    );
  });

  it('derives the native widget name from widget-config.json in both Android modules', () => {
    for (const buildScript of moduleBuildScripts) {
      expect(buildScript).toContain(
        "new File(projectDir, '../../../src/glanceable-android/widget-config.json')"
      );
      expect(buildScript).toContain("buildConfigField 'String', 'ANDROID_WIDGET_NAME'");
      expect(buildScript).toContain('"\\"${androidWidgetName}\\""');
    }
    for (const lookup of nativeLookups) {
      expect(lookup).toContain('BuildConfig.ANDROID_WIDGET_NAME');
      expect(lookup).not.toContain('widget.ActiveAgentsWidget');
    }
  });

  it('normalizes mixed-case widget names consistently across helpers', () => {
    expect(widgetStringResourceName('ActiveAgentsWidget', 'label')).toBe(
      widgetStringResourceName('activeagentswidget', 'label')
    );
    expect(widgetProviderXmlName('ActiveAgentsWidget')).toBe(
      'widgetprovider_activeagentswidget.xml'
    );
  });
});
