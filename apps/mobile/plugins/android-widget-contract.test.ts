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
const activeAgentsContractPath = fileURLToPath(
  new URL('./active-agents-widget-contract.json', import.meta.url)
);
const homeWidgetStorePath = fileURLToPath(
  new URL(
    '../modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh/HomeWidgetStore.kt',
    import.meta.url
  )
);
const deadlineReceiverPath = fileURLToPath(
  new URL(
    '../modules/active-agents-live-update/android/src/main/java/com/kilocode/activeagentsliveupdate/ActiveAgentsDeadlineReceiver.kt',
    import.meta.url
  )
);
const swiftRefreshStorePath = fileURLToPath(
  new URL('../modules/home-widget-refresh/ios/HomeWidgetRefreshStore.swift', import.meta.url)
);

type ActiveAgentsWidgetContract = {
  widgetName: string;
  pressMarker: {
    ttlMs: number;
    actions: string[];
    keys: { action: string; approvalKey: string; at: string };
  };
};

const activeAgentsContract = JSON.parse(
  readFileSync(activeAgentsContractPath, 'utf8')
) as ActiveAgentsWidgetContract;

describe('android widget contract', () => {
  it('takes the canonical widget name from widget-config.json', () => {
    const config = JSON.parse(readFileSync(widgetConfigPath, 'utf8')) as {
      widgets?: { name?: string }[];
    };

    expect(config.widgets?.[0]?.name).toBe('ActiveAgentsWidget');
    expect(ANDROID_WIDGET_NAME).toBe(config.widgets?.[0]?.name);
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

describe('active agents widget contract', () => {
  it('is the single source of the widget name shared with widget-config.json and Android native code', () => {
    const config = JSON.parse(readFileSync(widgetConfigPath, 'utf8')) as {
      widgets?: { name?: string }[];
    };
    expect(activeAgentsContract.widgetName).toBe('ActiveAgentsWidget');
    expect(config.widgets?.[0]?.name).toBe(activeAgentsContract.widgetName);
    expect(ANDROID_WIDGET_NAME).toBe(activeAgentsContract.widgetName);
    for (const path of [homeWidgetStorePath, deadlineReceiverPath]) {
      expect(readFileSync(path, 'utf8')).toContain(`.widget.${activeAgentsContract.widgetName}`);
    }
  });

  it('matches the press-marker keys, actions, TTL, and widget name in Swift refresh', () => {
    const swift = readFileSync(swiftRefreshStorePath, 'utf8');
    expect(swift).toContain(`static let widgetName = "${activeAgentsContract.widgetName}"`);
    const ttlMatch = /static let pendingActionTTL: Double = ([0-9_]+)/.exec(swift);
    expect(ttlMatch?.[1]?.replaceAll('_', '')).toBe(String(activeAgentsContract.pressMarker.ttlMs));
    for (const key of Object.values(activeAgentsContract.pressMarker.keys)) {
      expect(swift).toContain(`"${key}"`);
    }
    for (const action of activeAgentsContract.pressMarker.actions) {
      expect(swift).toContain(`"${action}"`);
    }
  });

  it('keeps the press-marker action and key vocabulary stable', () => {
    expect(activeAgentsContract.pressMarker.actions).toEqual(['approve', 'new-agent']);
    expect(activeAgentsContract.pressMarker.keys).toEqual({
      action: 'pendingAction',
      approvalKey: 'pendingApprovalKey',
      at: 'pendingActionAt',
    });
  });

  it('speaks stale content and empty copy from the native refresh payload unless expired', () => {
    const swift = readFileSync(swiftRefreshStorePath, 'utf8');
    expect(swift).toContain('let staleContent = status == "content" && !expired');
    expect(swift).toContain('let staleEmpty = status == "empty" && !expired');
    expect(swift).toContain('labelInput["statusLine"] = copy["stale"]');
    expect(swift).toContain('let parts = [copy["empty"], copy["stale"]]');
  });
});
