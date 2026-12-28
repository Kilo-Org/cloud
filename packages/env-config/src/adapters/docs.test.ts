import { describe, expect, it } from 'vitest';
import type { LoadedManifest } from '../load';
import { renderEnvironmentCatalogMarkdown } from './docs';

function manifestWithProduction(production: string): LoadedManifest {
  return {
    rootPath: '.',
    visibility: 'public',
    targets: new Map(),
    catalog: [
      {
        canonicalKey: 'VALUE',
        sourceFile: 'env.yaml',
        description: 'Example value.',
        production,
        bindings: [{ target: 'github:repo', key: 'VALUE' }],
      },
    ],
  };
}

describe('renderEnvironmentCatalogMarkdown', () => {
  it('renders multiline PEM blocks as _multiline_ and keeps single-line values inline', () => {
    const header = ['-----', 'BEGIN SAMPLE-----'].join('');
    const footer = ['-----', 'END SAMPLE-----'].join('');
    const pem = `${header}\nalpha\n${footer}`;
    expect(renderEnvironmentCatalogMarkdown(manifestWithProduction(pem))).toContain(
      '| `VALUE` | `github:repo` | — | _multiline_ | Example value. |'
    );

    const singleLine = `${header} CERT`;
    expect(renderEnvironmentCatalogMarkdown(manifestWithProduction(singleLine))).toContain(
      `\`${singleLine}\``
    );
  });
});
