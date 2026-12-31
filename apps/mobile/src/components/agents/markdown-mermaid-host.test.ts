// eslint-disable-next-line import/no-nodejs-modules -- vitest-only drift guard, runs in node, never bundled into the app
import { existsSync, readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only drift guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  DIAGRAM_MESSAGE_KINDS,
  HOST_PAGE,
  MERMAID_VERSION,
  PAGE_FILE_NAME,
  RENDER_STATE_KEYS,
} from './markdown-mermaid-host';

const VENDORED_ASSET_NAME = `mermaid-${MERMAID_VERSION}.min.txt`;
const VENDORED_ASSET_PATH = fileURLToPath(
  new URL(`../../../assets/vendor/${VENDORED_ASSET_NAME}`, import.meta.url)
);
const MERMAID_COMPONENT_SOURCE = fileURLToPath(new URL('markdown-mermaid.tsx', import.meta.url));
const MERMAID_HOST_SOURCE = fileURLToPath(new URL('markdown-mermaid-host.ts', import.meta.url));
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

  it('imports the component page filename from the host module', () => {
    const source = readFileSync(MERMAID_COMPONENT_SOURCE, 'utf8');
    expect(source).toContain('PAGE_FILE_NAME');
    expect(source).toMatch(
      /import\s*\{[^}]*\bPAGE_FILE_NAME\b[^}]*\}\s*from\s*'\.\/markdown-mermaid-host'/
    );
    expect(source).not.toMatch(/\bconst\s+PAGE_FILE_NAME\b/);
  });

  it('generates the host page from the exported message and render-state constants', () => {
    const source = readFileSync(MERMAID_HOST_SOURCE, 'utf8');
    const script = source.slice(source.indexOf('export const HOST_PAGE'));
    for (const kind of Object.values(DIAGRAM_MESSAGE_KINDS)) {
      expect(script).toContain(`\${DIAGRAM_MESSAGE_KINDS.${kind}}`);
      expect(script).not.toContain(`kind: '${kind}'`);
    }
    for (const key of Object.values(RENDER_STATE_KEYS)) {
      expect(script).toContain(`\${RENDER_STATE_KEYS.${key}}`);
    }
    expect(HOST_PAGE).toContain(`kind: '${DIAGRAM_MESSAGE_KINDS.height}'`);
    expect(HOST_PAGE).toContain(`kind: '${DIAGRAM_MESSAGE_KINDS.error}'`);
  });

  it('derives the component schema and render state from the host constants', () => {
    const source = readFileSync(MERMAID_COMPONENT_SOURCE, 'utf8');
    expect(source).toMatch(
      /import\s*\{[^}]*\bDIAGRAM_MESSAGE_KINDS\b[^}]*\bRENDER_STATE_KEYS\b[^}]*\}\s*from\s*'\.\/markdown-mermaid-host'/
    );
    expect(source).not.toMatch(/z\.literal\(['"]height['"]\)/);
    expect(source).not.toMatch(/z\.literal\(['"]error['"]\)/);
    expect(source).not.toMatch(/message\.kind\s*===\s*['"]height['"]/);
    expect(source).toMatch(/z\.literal\(DIAGRAM_MESSAGE_KINDS\.height\)/);
    expect(source).toMatch(/z\.literal\(DIAGRAM_MESSAGE_KINDS\.error\)/);
    for (const key of Object.values(RENDER_STATE_KEYS)) {
      expect(source).toContain(`[RENDER_STATE_KEYS.${key}]`);
    }
  });
});
