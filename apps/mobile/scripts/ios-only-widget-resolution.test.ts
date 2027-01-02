// Verifies the Android-only empty-module resolution in metro.config.js keeps
// iOS-only widget and Live Activity modules out of Android bundles while
// leaving iOS resolution and `system-switch.ts` untouched.
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { appDir, config, resolveFrom } from './metro-resolver-harness.mjs';

const originModulePath = path.join(appDir, 'src/app/_layout.tsx');
const resolveSpecifier = (specifier: string, platform: 'android' | 'ios') =>
  resolveFrom(originModulePath, specifier, platform);

const ANDROID_EMPTY_SPECIFIERS = [
  'expo-widgets',
  'expo-widgets/build/Widgets',
  '@expo/ui/swift-ui',
  '@expo/ui/swift-ui/modifiers',
  '../glanceable-ios/register',
  '../glanceable-ios/widget-actions',
  '../glanceable-ios/session-live-activity',
  '../glanceable-ios/widget-logo',
];

const IOS_RESOLVABLE_SPECIFIERS = [
  'expo-widgets',
  '@expo/ui/swift-ui',
  '@expo/ui/swift-ui/modifiers',
  '../glanceable-ios/register',
  '../glanceable-ios/widget-actions',
  '../glanceable-ios/session-live-activity',
  '../glanceable-ios/widget-logo',
  '../glanceable-ios/system-switch',
];

describe('iOS-only widget resolution', () => {
  it('defines resolver.resolveRequest in metro.config.js', () => {
    expect(config.resolver.resolveRequest).toBeTypeOf('function');
  });

  it.each(ANDROID_EMPTY_SPECIFIERS)('resolves %s to an empty module on Android', specifier => {
    expect(resolveSpecifier(specifier, 'android')).toEqual({ type: 'empty' });
  });

  it('keeps system-switch.ts resolvable on Android', () => {
    expect(resolveSpecifier('../glanceable-ios/system-switch', 'android')).toEqual({
      type: 'sourceFile',
      filePath: fs.realpathSync(path.join(appDir, 'src/glanceable-ios/system-switch.ts')),
    });
  });

  it.each(IOS_RESOLVABLE_SPECIFIERS)('keeps %s resolved normally on iOS', specifier => {
    const resolution = resolveSpecifier(specifier, 'ios');
    expect(resolution.type).toBe('sourceFile');
  });
});
