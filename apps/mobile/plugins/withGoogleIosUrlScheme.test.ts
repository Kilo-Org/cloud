import { describe, expect, it } from 'vitest';

import withGoogleIosUrlScheme, { reverseGoogleIosClientId } from './withGoogleIosUrlScheme';

type InfoPlistMod = (config: {
  modResults: { CFBundleURLTypes?: Array<{ CFBundleURLSchemes: string[] }> };
}) => Promise<{ modResults: { CFBundleURLTypes?: Array<{ CFBundleURLSchemes: string[] }> } }>;

type ExpoConfigWithMods = {
  name: string;
  slug: string;
  mods?: {
    ios?: {
      infoPlist?: InfoPlistMod;
    };
  };
};

describe('withGoogleIosUrlScheme', () => {
  it('reverses a valid Google iOS OAuth client ID into its redirect URL scheme', () => {
    expect(
      reverseGoogleIosClientId(
        '1000529458754-ofunjsefso5g50pp7kifn8kif9mjrqq4.apps.googleusercontent.com'
      )
    ).toBe('com.googleusercontent.apps.1000529458754-ofunjsefso5g50pp7kifn8kif9mjrqq4');
  });

  it('throws when given a malformed Google iOS client ID or invalid URI scheme characters', () => {
    expect(() => reverseGoogleIosClientId('not-a-google-client-id')).toThrow(
      /invalid GOOGLE_IOS_CLIENT_ID/
    );
    expect(() =>
      reverseGoogleIosClientId('1000529458754-bad_underscore.apps.googleusercontent.com')
    ).toThrow(/invalid GOOGLE_IOS_CLIENT_ID/);
  });

  it('skips attaching an Info.plist mod when iosClientId is absent or blank', () => {
    const base: ExpoConfigWithMods = { name: 'Kilo', slug: 'kilo' };
    expect(withGoogleIosUrlScheme(base, { iosClientId: '' })).toBe(base);
    expect(withGoogleIosUrlScheme(base, {})).toBe(base);
  });

  it('appends the reversed Google scheme without removing existing CFBundleURLTypes', async () => {
    const configured = withGoogleIosUrlScheme(
      { name: 'Kilo', slug: 'kilo' },
      { iosClientId: '1000529458754-ofunjsefso5g50pp7kifn8kif9mjrqq4.apps.googleusercontent.com' }
    ) as ExpoConfigWithMods;

    const infoPlist = configured.mods?.ios?.infoPlist;
    expect(infoPlist).toBeDefined();
    const result = await infoPlist!({
      modResults: {
        CFBundleURLTypes: [{ CFBundleURLSchemes: ['kiloapp', 'com.kilocode.kiloapp'] }],
      },
    });

    expect(result.modResults.CFBundleURLTypes).toEqual([
      { CFBundleURLSchemes: ['kiloapp', 'com.kilocode.kiloapp'] },
      {
        CFBundleURLSchemes: [
          'com.googleusercontent.apps.1000529458754-ofunjsefso5g50pp7kifn8kif9mjrqq4',
        ],
      },
    ]);
  });

  it('does not duplicate the scheme when already present in CFBundleURLTypes', async () => {
    const scheme = 'com.googleusercontent.apps.1000529458754-ofunjsefso5g50pp7kifn8kif9mjrqq4';
    const configured = withGoogleIosUrlScheme(
      { name: 'Kilo', slug: 'kilo' },
      { iosClientId: '1000529458754-ofunjsefso5g50pp7kifn8kif9mjrqq4.apps.googleusercontent.com' }
    ) as ExpoConfigWithMods;

    const infoPlist = configured.mods?.ios?.infoPlist;
    expect(infoPlist).toBeDefined();
    const result = await infoPlist!({
      modResults: {
        CFBundleURLTypes: [{ CFBundleURLSchemes: ['kiloapp'] }, { CFBundleURLSchemes: [scheme] }],
      },
    });

    expect(result.modResults.CFBundleURLTypes).toHaveLength(2);
  });
});
