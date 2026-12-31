// eslint-disable-next-line import/no-nodejs-modules -- vitest-only drift guard, runs in node, never bundled into the app
import { existsSync, readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only drift guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { MERMAID_VERSION, PAGE_FILE_NAME } from './markdown-mermaid-host';

const VENDORED_ASSET_NAME = `mermaid-${MERMAID_VERSION}.min.txt`;
const VENDORED_ASSET_PATH = fileURLToPath(
  new URL(`../../../assets/vendor/${VENDORED_ASSET_NAME}`, import.meta.url)
);
const MERMAID_COMPONENT_SOURCE = fileURLToPath(new URL('markdown-mermaid.tsx', import.meta.url));
const HOST_FIXTURE_SOURCE = fileURLToPath(
  new URL('../../../../web/tests/mobile-mermaid-host/diagram.spec.ts', import.meta.url)
);

function referencedVendoredAssets(source: string): string[] {
  return [...source.matchAll(/assets\/vendor\/(mermaid-[^/'"]+\.min\.txt)/g)].map(
    match => match[1] ?? ''
  );
}

function assertSourceUsesCanonicalVendoredAsset(path: string): void {
  const references = referencedVendoredAssets(readFileSync(path, 'utf8'));
  expect(references).toContain(VENDORED_ASSET_NAME);
  expect(new Set(references)).toEqual(new Set([VENDORED_ASSET_NAME]));
}

describe('markdown-mermaid-host', () => {
  it('derives its page filename from MERMAID_VERSION', () => {
    expect(PAGE_FILE_NAME).toBe(`diagram-${MERMAID_VERSION}.html`);
  });

  it('keeps every referenced vendored asset on MERMAID_VERSION', () => {
    expect(existsSync(VENDORED_ASSET_PATH)).toBe(true);
    assertSourceUsesCanonicalVendoredAsset(MERMAID_COMPONENT_SOURCE);
    assertSourceUsesCanonicalVendoredAsset(HOST_FIXTURE_SOURCE);
  });

  it('interpolates the shared protocol constants into the host page script', async () => {
    vi.resetModules();
    vi.doMock('./markdown-mermaid-protocol', () => ({
      DIAGRAM_MESSAGE_KIND: { HEIGHT: 'mock-height', ERROR: 'mock-error' },
      RENDER_STATE_KEY: {
        SOURCE: 'mockSource',
        DARK: 'mockDark',
        BACKGROUND: 'mockBackground',
        THEME_VARIABLES: 'mockThemeVariables',
      },
    }));
    try {
      const { HOST_PAGE: hostedPage } = await import('./markdown-mermaid-host');
      expect(hostedPage).toContain("kind: 'mock-height'");
      expect(hostedPage).toContain("kind: 'mock-error'");
      expect(hostedPage).toContain(
        'const { mockSource: source, mockDark: dark, mockBackground: background, mockThemeVariables: themeVariables } = wanted;'
      );
      expect(hostedPage).not.toContain("kind: 'height'");
      expect(hostedPage).not.toContain("kind: 'error'");
      expect(hostedPage).not.toContain(
        'const { mockSource, mockDark, mockBackground, mockThemeVariables } = wanted;'
      );
    } finally {
      vi.doUnmock('./markdown-mermaid-protocol');
      vi.resetModules();
    }
  });

  it('imports the component page filename from the host module', () => {
    const source = readFileSync(MERMAID_COMPONENT_SOURCE, 'utf8');
    expect(source).toContain('PAGE_FILE_NAME');
    expect(source).toMatch(
      /import\s*\{[^}]*\bPAGE_FILE_NAME\b[^}]*\}\s*from\s*'\.\/markdown-mermaid-host'/
    );
    expect(source).not.toMatch(/\bconst\s+PAGE_FILE_NAME\b/);
  });
});
