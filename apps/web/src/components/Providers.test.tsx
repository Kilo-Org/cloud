import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import { AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY } from '@/lib/byoc/aws-access-portal';
import type { Providers as ProvidersComponent } from './Providers';

jest.mock('@/components/ui/sonner', () => ({ Toaster: () => null }));
jest.mock('@/components/ui/confirm', () => ({
  ConfirmProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/lib/trpc/client', () => ({
  TRPCContext: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  UtsSessionProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/auth/SignInHintEmailSyncer', () => ({ SignInHintEmailSyncer: () => null }));
jest.mock('@/components/admin/step-up/step-up-error', () => ({
  stepUpRequirementFromError: () => null,
}));
jest.mock('@/components/admin/step-up/AdminStepUpRoot', () => ({
  AdminStepUpRoot: ({ children }: { children: React.ReactNode }) => children,
}));

type LinkedomParseHtml = (html: string) => { window: typeof globalThis; document: Document };

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
domDocument.oninput = null;

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string): string | null => storage.get(key) ?? null,
  setItem: (key: string, value: string): void => {
    storage.set(key, String(value));
  },
  removeItem: (key: string): void => {
    storage.delete(key);
  },
  clear: (): void => {
    storage.clear();
  },
};

Object.assign(domWindow, { localStorage: localStorageStub });
Object.assign(globalThis, {
  React,
  window: domWindow,
  document: domDocument,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  localStorage: localStorageStub,
  getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
  IS_REACT_ACT_ENVIRONMENT: true,
});

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { Providers } = require('./Providers') as { Providers: typeof ProvidersComponent };

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  storage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

describe('Providers', () => {
  it('clears the legacy AWS access portal key on client bootstrap', () => {
    const scopedKey = `${AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY}:user-a:personal`;
    storage.set(AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY, '{"portalUrl":"https://old.example/start"}');
    storage.set(scopedKey, '{"roleName":"Role"}');

    container = domDocument.createElement('div');
    domDocument.body.appendChild(container);
    act(() => {
      root = createRoot(container as Element);
    });
    act(() => {
      root?.render(createElement(Providers, null, createElement('div', null, 'child')));
    });

    expect(storage.has(AWS_ACCESS_PORTAL_LEGACY_STORAGE_KEY)).toBe(false);
    expect(storage.get(scopedKey)).toBe('{"roleName":"Role"}');
  });
});
