// Pins the iOS Metro resolution exclusions for Android-only widget and Live
// Update modules. Metro statically resolves literal require() specifiers even
// inside runtime `Platform.OS === 'android'` branches, so the resolver must
// replace those modules with empty modules on iOS while keeping the
// cross-platform `live-update.ts` module and all Android resolutions intact.
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { appDir, resolveFrom } from './metro-resolver-harness.mjs';

const androidWidgetPackage = 'react-native-android-widget';
const androidDir = path.join(appDir, 'src/glanceable-android');
const liveUpdatePath = path.join(androidDir, 'live-update.ts');
const notificationsOrigin = path.join(appDir, 'src/lib/notifications.ts');
const androidOrigin = path.join(androidDir, 'active-agents-widget.tsx');

const androidOnlyModules = [
  'register',
  'approve-task',
  'android-sink',
  'session-follow',
  'session-follow-storage',
  'widget-render',
  'widget-props',
  'active-agents-widget',
  'notification-card',
  'ongoing-notification',
];

describe('Metro iOS Android-only module exclusions', () => {
  it('resolves react-native-android-widget to an empty module on iOS only', () => {
    expect(resolveFrom(notificationsOrigin, androidWidgetPackage, 'ios')).toEqual({
      type: 'empty',
    });
    expect(resolveFrom(notificationsOrigin, `${androidWidgetPackage}/jsx-runtime`, 'ios')).toEqual({
      type: 'empty',
    });

    const androidResolution = resolveFrom(notificationsOrigin, androidWidgetPackage, 'android');
    expect(androidResolution.type).toBe('sourceFile');
  });

  it('resolves Android-only glanceable-android modules to empty modules on iOS', () => {
    for (const moduleName of androidOnlyModules) {
      expect(resolveFrom(androidOrigin, `./${moduleName}`, 'ios'), moduleName).toEqual({
        type: 'empty',
      });
    }
    expect(resolveFrom(notificationsOrigin, '../glanceable-android/register', 'ios')).toEqual({
      type: 'empty',
    });
    expect(
      resolveFrom(notificationsOrigin, '../glanceable-android/session-follow-storage', 'ios')
    ).toEqual({ type: 'empty' });
  });

  it('keeps glanceable-android/live-update.ts resolvable on iOS', () => {
    const resolution = resolveFrom(androidOrigin, './live-update', 'ios');
    expect(resolution.type).toBe('sourceFile');
    if (resolution.type === 'sourceFile') {
      expect(path.resolve(resolution.filePath)).toBe(liveUpdatePath);
    }
  });

  it('resolves every Android-only module normally on Android', () => {
    const packageResolution = resolveFrom(notificationsOrigin, androidWidgetPackage, 'android');
    expect(packageResolution.type).toBe('sourceFile');

    for (const moduleName of androidOnlyModules) {
      expect(resolveFrom(androidOrigin, `./${moduleName}`, 'android').type, moduleName).toBe(
        'sourceFile'
      );
    }
    expect(resolveFrom(androidOrigin, './live-update', 'android').type).toBe('sourceFile');
  });
});
