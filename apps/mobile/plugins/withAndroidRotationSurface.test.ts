import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

import { darkColors, lightColors } from '../src/lib/hooks/theme-colors.generated';

type ColorResource = { $: { name: string }; _: string };
type StyleItem = { $: { name: string }; _?: string };
type StyleGroup = { $: { name: string; parent?: string }; item?: StyleItem[] };
type AndroidModResults = { resources: { color?: ColorResource[]; style?: StyleGroup[] } };
type AndroidMod = (config: RotationSurfaceConfig) => Promise<unknown> | unknown;
type RotationSurfaceConfig = {
  modResults: AndroidModResults;
  mods: { android?: Record<string, AndroidMod>; ios?: unknown };
};
type RotationSurfacePlugin = (config: RotationSurfaceConfig) => RotationSurfaceConfig;

const require = createRequire(import.meta.url);
const PLUGIN_PATH = require.resolve('./withAndroidRotationSurface.js');
const SPLASH_PATH = require.resolve('./android-splash-window-background.js');
const THEME_COLORS_PATH = require.resolve('../src/lib/hooks/theme-colors.generated.ts');
const withAndroidRotationSurface = require(PLUGIN_PATH) as RotationSurfacePlugin;
const { APP_BACKGROUND_COLOR_NAME, APP_BACKGROUND_COLOR_REF } = require(SPLASH_PATH) as {
  APP_BACKGROUND_COLOR_NAME: string;
  APP_BACKGROUND_COLOR_REF: string;
};

function loadConfig(plugin: RotationSurfacePlugin = withAndroidRotationSurface) {
  return plugin({ modResults: { resources: {} }, mods: {} });
}

async function runAndroidMod(
  config: RotationSurfaceConfig,
  mod: AndroidMod | undefined,
  modResults: AndroidModResults
): Promise<AndroidModResults> {
  if (!mod) {
    throw new Error('the rotation-surface plugin registers no such Android mod');
  }
  config.modResults = modResults;
  await mod(config);
  return config.modResults;
}

function colorValues(results: AndroidModResults, name: string): string[] {
  return (results.resources.color ?? [])
    .filter(color => color.$.name === name)
    .map(color => color._);
}

function styleValue(results: AndroidModResults, theme: string, name: string): string | undefined {
  return results.resources.style
    ?.find(style => style.$.name === theme)
    ?.item?.find(item => item.$.name === name)?._;
}

function styleItems(results: AndroidModResults, theme: string, name: string) {
  return (
    results.resources.style
      ?.find(style => style.$.name === theme)
      ?.item?.filter(item => item.$.name === name) ?? []
  );
}

/**
 * Replaces the shared theme-token and resource-name exports plugin construction
 * reads, reloads the plugin against those stubs, then restores the real modules.
 */
async function withStubbedSharedInputs(
  stubs: { lightBackground: string; darkBackground: string; colorName: string },
  run: (plugin: RotationSurfacePlugin) => Promise<void>
): Promise<void> {
  const themeColors = require(THEME_COLORS_PATH) as {
    lightColors: { background: string };
    darkColors: { background: string };
  };
  const splash = require(SPLASH_PATH) as { APP_BACKGROUND_COLOR_NAME: string };
  const original = {
    lightBackground: themeColors.lightColors.background,
    darkBackground: themeColors.darkColors.background,
    colorName: splash.APP_BACKGROUND_COLOR_NAME,
  };
  themeColors.lightColors.background = stubs.lightBackground;
  themeColors.darkColors.background = stubs.darkBackground;
  splash.APP_BACKGROUND_COLOR_NAME = stubs.colorName;
  delete require.cache[PLUGIN_PATH];
  try {
    const plugin = require(PLUGIN_PATH) as RotationSurfacePlugin;
    await run(plugin);
  } finally {
    themeColors.lightColors.background = original.lightBackground;
    themeColors.darkColors.background = original.darkBackground;
    splash.APP_BACKGROUND_COLOR_NAME = original.colorName;
    delete require.cache[PLUGIN_PATH];
  }
}

describe('withAndroidRotationSurface', () => {
  it('writes the generated light background token to the day color resource', async () => {
    const config = loadConfig();
    const androidMods = config.mods.android ?? {};

    const day = await runAndroidMod(config, androidMods.colors, { resources: { color: [] } });

    expect(colorValues(day, APP_BACKGROUND_COLOR_NAME)).toEqual([lightColors.background]);
  });

  it('keeps values-night on the generated dark background token', async () => {
    const config = loadConfig();
    const androidMods = config.mods.android ?? {};

    const night = await runAndroidMod(config, androidMods.colorsNight, {
      resources: { color: [] },
    });

    expect(colorValues(night, APP_BACKGROUND_COLOR_NAME)).toEqual([darkColors.background]);
  });

  it('pins AppTheme windowBackground to the shared app_background resource', async () => {
    const config = loadConfig();
    const androidMods = config.mods.android ?? {};

    const styles = await runAndroidMod(config, androidMods.styles, {
      resources: { style: [{ $: { name: 'AppTheme' } }] },
    });

    expect(styleValue(styles, 'AppTheme', 'android:windowBackground')).toBe(
      `@color/${APP_BACKGROUND_COLOR_NAME}`
    );
  });

  it('is idempotent when the mods run twice', async () => {
    const config = loadConfig();
    const androidMods = config.mods.android ?? {};
    const day: AndroidModResults = { resources: { color: [] } };
    const night: AndroidModResults = { resources: { color: [] } };
    const styles: AndroidModResults = { resources: { style: [{ $: { name: 'AppTheme' } }] } };
    const runs: [AndroidMod | undefined, AndroidModResults][] = [
      [androidMods.colors, day],
      [androidMods.colorsNight, night],
      [androidMods.styles, styles],
    ];

    for (const [mod, results] of runs) {
      await runAndroidMod(config, mod, results);
      await runAndroidMod(config, mod, results);
    }

    expect(colorValues(day, APP_BACKGROUND_COLOR_NAME)).toEqual([lightColors.background]);
    expect(colorValues(night, APP_BACKGROUND_COLOR_NAME)).toEqual([darkColors.background]);
    expect(styleItems(styles, 'AppTheme', 'android:windowBackground')).toHaveLength(1);
  });

  it('rejects when AppTheme is absent', async () => {
    const config = loadConfig();
    const androidMods = config.mods.android ?? {};
    const styles: AndroidModResults = {
      resources: {
        style: [
          {
            $: { name: 'OtherTheme' },
            item: [{ $: { name: 'android:windowBackground' }, _: '@android:color/white' }],
          },
        ],
      },
    };

    await expect(runAndroidMod(config, androidMods.styles, styles)).rejects.toThrow(
      /withAndroidRotationSurface.*missing.*AppTheme/
    );
  });

  it('derives emitted colors and references from the shared inputs', async () => {
    await withStubbedSharedInputs(
      { lightBackground: '#112233', darkBackground: '#445566', colorName: 'stub_background' },
      async plugin => {
        const config = loadConfig(plugin);
        const androidMods = config.mods.android ?? {};

        const day = await runAndroidMod(config, androidMods.colors, { resources: { color: [] } });
        expect(colorValues(day, 'stub_background')).toEqual(['#112233']);

        const night = await runAndroidMod(config, androidMods.colorsNight, {
          resources: { color: [] },
        });
        expect(colorValues(night, 'stub_background')).toEqual(['#445566']);

        const styles = await runAndroidMod(config, androidMods.styles, {
          resources: { style: [{ $: { name: 'AppTheme' } }] },
        });
        expect(styleValue(styles, 'AppTheme', 'android:windowBackground')).toBe(
          '@color/stub_background'
        );
      }
    );
  });

  it('shares the app_background resource name with the splash hand-back', () => {
    expect(APP_BACKGROUND_COLOR_REF).toBe(`R.color.${APP_BACKGROUND_COLOR_NAME}`);
  });
});
