import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

type StringItem = { $: { name: string; translatable?: string }; _?: string };

interface ExpoConfigPlugin {
  mods?: {
    android?: {
      strings?: (config: ModConfig) => Promise<ModConfig>;
      dangerous?: (config: ModConfig) => Promise<ModConfig>;
    };
  };
}

interface ModConfig {
  modRequest: { platformProjectRoot: string };
  modResults: { resources: { string: StringItem[] } };
}

const require = createRequire(import.meta.url);
const withAndroidWidgetLocalizations = require('./withAndroidWidgetLocalizations.js') as (
  config: ModConfig,
  options: {
    widgetName: string;
    languages: string[];
    copy: Record<string, { displayName: string; description: string }>;
  }
) => ExpoConfigPlugin;

const WIDGET_NAME = 'ActiveAgents';
const COPY = {
  en: { displayName: 'Active agents', description: 'See active agents' },
  fr: { displayName: 'Agents actifs', description: 'Voir les agents actifs' },
  de: { displayName: 'Aktive Agenten', description: 'Aktive Agenten ansehen' },
};

const temporaryProjects: string[] = [];

afterEach(() => {
  for (const root of temporaryProjects.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function runMod(
  languages: string[] = ['en', 'fr'],
  copy: typeof COPY = COPY
): Promise<{ resPath: string; config: ModConfig }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-widget-localizations-'));
  temporaryProjects.push(root);
  const projectRoot = path.join(root, 'android');
  const resPath = path.join(projectRoot, 'app', 'src', 'main', 'res');
  fs.mkdirSync(path.join(resPath, 'values'), { recursive: true });
  const config: ModConfig = {
    modRequest: { platformProjectRoot: projectRoot },
    modResults: {
      resources: {
        string: [
          { $: { name: 'widget_activeagents_label', translatable: 'false' } },
          { $: { name: 'widget_activeagents_description', translatable: 'false' } },
        ],
      },
    },
  };
  const plugin = withAndroidWidgetLocalizations(config, {
    widgetName: WIDGET_NAME,
    languages,
    copy,
  });
  const mods = plugin.mods?.android;
  if (typeof mods?.strings !== 'function' || typeof mods?.dangerous !== 'function') {
    throw new Error('plugin exposes no android strings/dangerous mod');
  }
  await mods.strings(config);
  await mods.dangerous(config);
  return { resPath, config };
}

describe('withAndroidWidgetLocalizations', () => {
  it('writes locale resources only for configured languages', async () => {
    const { resPath, config } = await runMod();
    const folders = fs.readdirSync(resPath).filter(dir => dir.startsWith('values-b+'));
    expect(folders).toEqual(['values-b+fr']);
    expect(
      fs.readFileSync(path.join(resPath, 'values-b+fr', 'kilo_widget_strings.xml'), 'utf8')
    ).toContain('Agents actifs');
    const label = config.modResults.resources.string.find(
      entry => entry.$.name === 'widget_activeagents_label'
    );
    expect(label?._).toBe('Active agents');
    const description = config.modResults.resources.string.find(
      entry => entry.$.name === 'widget_activeagents_description'
    );
    expect(description?.$.translatable).toBeUndefined();
  });

  it('throws when a configured language has no gallery copy', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-widget-localizations-'));
    temporaryProjects.push(root);
    const config: ModConfig = {
      modRequest: { platformProjectRoot: path.join(root, 'android') },
      modResults: { resources: { string: [] } },
    };
    expect(() =>
      withAndroidWidgetLocalizations(config, {
        widgetName: WIDGET_NAME,
        languages: ['en', 'fr', 'zz'],
        copy: COPY,
      })
    ).toThrow(/zz/);
  });

  it('throws when a configured language has incomplete gallery copy', () => {
    const config: ModConfig = {
      modRequest: { platformProjectRoot: '' },
      modResults: { resources: { string: [] } },
    };
    expect(() =>
      withAndroidWidgetLocalizations(config, {
        widgetName: WIDGET_NAME,
        languages: ['en', 'fr'],
        copy: { ...COPY, fr: { displayName: '', description: 'Voir les agents actifs' } },
      })
    ).toThrow(/fr/);
  });

  it('rejects a non-array languages option', () => {
    const config: ModConfig = {
      modRequest: { platformProjectRoot: '' },
      modResults: { resources: { string: [] } },
    };
    expect(() =>
      withAndroidWidgetLocalizations(config, {
        widgetName: WIDGET_NAME,
        languages: 'fr' as unknown as string[],
        copy: COPY,
      })
    ).toThrow(/languages/);
  });
});
