import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type ManifestIcon = { src: string; sizes: string; type: string };
type Manifest = {
  name?: string;
  short_name?: string;
  start_url?: string;
  icons?: ManifestIcon[];
  theme_color?: string;
  background_color?: string;
  display?: string;
};

describe('web app manifest', () => {
  const manifestPath = join(__dirname, '../../public/site.webmanifest');
  let manifest: Manifest;

  beforeAll(() => {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  });

  it('declares a start_url that resolves to the application root', () => {
    expect(typeof manifest.start_url).toBe('string');
    expect(manifest.start_url).toBe('/');
    const resolved = new URL(manifest.start_url!, 'https://kilo.example/');
    expect(resolved.origin).toBe('https://kilo.example');
    expect(resolved.pathname).toBe('/');
  });

  it('retains installability metadata required by Chromium', () => {
    expect(manifest.name).toBe('Kilo Code');
    expect(manifest.short_name).toBe('Kilo');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#617A91');
    expect(manifest.background_color).toBe('#ffffff');
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sizes: '192x192', type: 'image/png' }),
        expect.objectContaining({ sizes: '512x512', type: 'image/png' }),
      ])
    );
  });
});

describe('web app manifest Blacksmith dependency tracking', () => {
  it('tracks the manifest so manifest-only changes select this test', async () => {
    const previousSelection = process.env.BLACKSMITH_TEST_SELECTION;
    let dependencies: Record<string, string[]> | undefined;

    process.env.BLACKSMITH_TEST_SELECTION = '1';
    jest.resetModules();
    jest.doMock(
      '@useblacksmith/jest',
      () => ({
        withBlacksmith: (config: unknown, options: { dependencies?: Record<string, string[]> }) => {
          dependencies = options.dependencies;
          return config;
        },
      }),
      { virtual: true }
    );

    try {
      await import('../../jest.config');
    } finally {
      if (previousSelection === undefined) {
        delete process.env.BLACKSMITH_TEST_SELECTION;
      } else {
        process.env.BLACKSMITH_TEST_SELECTION = previousSelection;
      }
      jest.dontMock('@useblacksmith/jest');
      jest.resetModules();
    }

    expect(dependencies).toBeDefined();
    expect(dependencies?.['**']).toContain('apps/web/public/site.webmanifest');
  });
});
