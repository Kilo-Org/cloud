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

  it('normalizes mixed-case widget names consistently across helpers', () => {
    expect(widgetStringResourceName('ActiveAgentsWidget', 'label')).toBe(
      widgetStringResourceName('activeagentswidget', 'label')
    );
    expect(widgetProviderXmlName('ActiveAgentsWidget')).toBe(
      'widgetprovider_activeagentswidget.xml'
    );
  });
});
