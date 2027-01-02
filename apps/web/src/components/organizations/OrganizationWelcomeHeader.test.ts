import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as OrganizationWelcomeHeaderModule from './OrganizationWelcomeHeader';

Object.assign(globalThis, { React });

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ alt, src }: { alt: string; src: string }) => createElement('img', { alt, src }),
}));

let OrganizationWelcomeHeader: typeof OrganizationWelcomeHeaderModule.OrganizationWelcomeHeader;

beforeAll(async () => {
  // Dynamic import after jest.mock so ESM module mocking applies to next/image.
  ({ OrganizationWelcomeHeader } = await import('./OrganizationWelcomeHeader'));
});

function withDom(run: (container: HTMLElement, root: Root) => Promise<void>) {
  const require = createRequire(import.meta.url);
  const { parseHTML } = require('linkedom') as {
    parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { window: unknown }).window = window;
  (globalThis as { document: unknown }).document = document;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.getElementById('root')!;
  const root = createRoot(container);
  return run(container, root).finally(async () => {
    await act(async () => {
      root.unmount();
    });
    (globalThis as { window: unknown }).window = prevWindow;
    (globalThis as { document: unknown }).document = prevDocument;
  });
}

describe('OrganizationWelcomeHeader', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('uses neutral styling, VS Code casing, direct CTA button, and accessible dismiss button', async () => {
    const onDismiss = jest.fn();
    await withDom(async (container, root) => {
      await act(async () => {
        root.render(
          createElement(OrganizationWelcomeHeader, {
            organizationName: 'Acme Corp',
            onDismiss,
          })
        );
      });

      const html = container.innerHTML;
      expect(html).not.toMatch(/blue-\d+/);
      expect(html).not.toContain('Open in vscode');
      expect(container.textContent).toContain("Click 'Open in VS Code' to get started");

      const openLink = container.querySelector('a[href="/sign-in-to-editor"]');
      expect(openLink).not.toBeNull();
      expect(openLink?.textContent).toContain('Open in VS Code');
      expect(openLink?.parentElement?.tagName.toLowerCase()).toBe('div');
      expect(container.querySelector('img[alt="VS Code Logo"]')).not.toBeNull();

      const dismissButton = container.querySelector(
        'button[aria-label="Dismiss welcome message"]'
      ) as HTMLButtonElement | null;
      expect(dismissButton).not.toBeNull();
      expect(dismissButton?.getAttribute('type')).toBe('button');
      expect(dismissButton?.className).toContain('h-9');
      expect(dismissButton?.className).toContain('w-9');

      await act(async () => {
        dismissButton?.click();
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });
  });
});
