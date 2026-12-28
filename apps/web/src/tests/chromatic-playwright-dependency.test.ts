import { createRequire } from 'node:module';

const requireFromHere = createRequire(__filename);

describe('@chromatic-com/playwright dependency', () => {
  it('pins the web devDependency and resolved install to 1.1.1', () => {
    const manifest = requireFromHere('../../package.json') as {
      devDependencies: Record<string, string>;
    };
    const resolvedManifest = requireFromHere('@chromatic-com/playwright/package.json') as {
      version: string;
    };

    expect(manifest.devDependencies['@chromatic-com/playwright']).toBe('1.1.1');
    expect(resolvedManifest.version).toBe('1.1.1');
  });
});
