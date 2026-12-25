import { afterEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useState } from 'react';
import type * as ReactDOMClient from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { RepositoryMultiSelectProps } from '@/components/code-reviews/RepositoryMultiSelect';
import { RepositorySection } from './SecurityConfigSections';
import {
  buildSecurityConfigFormState,
  type SecurityConfigFormState,
  type SecurityRepository,
} from './security-config-types';

const mockCapturedProps: RepositoryMultiSelectProps<number>[] = [];

jest.mock('@/components/code-reviews/RepositoryMultiSelect', () => ({
  RepositoryMultiSelect: (props: RepositoryMultiSelectProps<number>) => {
    mockCapturedProps.push(props);
    return null;
  },
}));

Object.assign(globalThis, { React });

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

type Mounted = { root: Root; cleanup: () => void };
let mounted: Mounted | undefined;

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:' },
      configurable: true,
    });
  }
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function mount(element: React.ReactNode): Mounted {
  const dom = installDom();
  const { createRoot } = jest.requireActual<typeof ReactDOMClient>('react-dom/client');
  const entry: Mounted = {
    root: undefined as unknown as Root,
    cleanup: () => {
      act(() => entry.root.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(element);
  });
  return entry;
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  mockCapturedProps.length = 0;
});

const repositories: SecurityRepository[] = [
  { id: 1, fullName: 'acme/one', name: 'one', private: true, dependabotAlerts: 'enabled' },
  { id: 2, fullName: 'acme/two', name: 'two', private: false, dependabotAlerts: 'disabled' },
  { id: 3, fullName: 'acme/three', name: 'three', private: false, dependabotAlerts: 'enabled' },
];

function StatefulRepositorySection() {
  const [state, setState] = useState<SecurityConfigFormState>(() =>
    buildSecurityConfigFormState({ repositorySelectionMode: 'selected' })
  );
  return createElement(RepositorySection, { state, setState, repositories });
}

describe('RepositorySection', () => {
  it('keeps repository options and accessory callback stable across selection updates', () => {
    mount(createElement(StatefulRepositorySection));
    const initial = mockCapturedProps[0];
    if (!initial) throw new Error('Expected RepositoryMultiSelect to render');

    expect(initial.repositories).toEqual([
      { id: 1, name: 'one', full_name: 'acme/one', private: true },
      { id: 2, name: 'two', full_name: 'acme/two', private: false },
      { id: 3, name: 'three', full_name: 'acme/three', private: false },
    ]);
    expect(initial.renderRepositoryAccessory).toBeDefined();

    act(() => {
      initial.onSelectionChange([1]);
    });

    const updated = mockCapturedProps[mockCapturedProps.length - 1];
    if (!updated) throw new Error('Expected RepositoryMultiSelect to re-render');
    expect(updated.selectedIds).toEqual([1]);
    expect(updated.repositories).toBe(initial.repositories);
    expect(updated.renderRepositoryAccessory).toBe(initial.renderRepositoryAccessory);
  });

  it('renders the accessory only for repositories with Dependabot alerts disabled', () => {
    mount(createElement(StatefulRepositorySection));
    const initial = mockCapturedProps[0];
    if (!initial) throw new Error('Expected RepositoryMultiSelect to render');
    const accessory = initial.renderRepositoryAccessory;
    if (!accessory) throw new Error('Expected a repository accessory renderer');

    expect(accessory({ id: 1, name: 'one', full_name: 'acme/one', private: true })).toBeNull();
    expect(accessory({ id: 2, name: 'two', full_name: 'acme/two', private: false })).not.toBeNull();
  });
});
