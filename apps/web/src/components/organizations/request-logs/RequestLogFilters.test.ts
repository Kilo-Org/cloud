import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { UserFilter as UserFilterComponent } from './RequestLogFilters';

let mockMembers: Array<{
  id: string;
  name: string | null;
  email: string;
  status: 'active' | 'invited' | 'suspended';
}> = [];

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({ data: { members: mockMembers } }),
}));

jest.mock('@/components/ui/select', () => {
  const react = jest.requireActual<typeof React>('react');
  type ChildProps = { children?: React.ReactNode };
  return {
    Select: ({ children }: ChildProps) => react.createElement('div', null, children),
    SelectTrigger: ({ children, id }: ChildProps & { id?: string }) =>
      react.createElement('button', { id, type: 'button' }, children),
    SelectValue: () => null,
    SelectContent: ({ children }: ChildProps) => react.createElement('div', null, children),
    SelectItem: ({ children, value }: ChildProps & { value: string }) =>
      react.createElement('div', { 'data-value': value }, children),
  };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const { parseHTML } = createRequire(__filename)('linkedom') as LinkedomModule;
const previousReact = Reflect.get(globalThis, 'React');
let UserFilter: typeof UserFilterComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ UserFilter } = await import('./RequestLogFilters'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

function installDom() {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const values = {
    window,
    self: window,
    document,
    HTMLElement: window.HTMLElement,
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
  const previous = Object.keys(values).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

const activeAndInactiveMembers = [
  { id: 'user-z', name: 'Zulu', email: 'zulu@example.com', status: 'active' as const },
  { id: 'user-a', name: 'alpha', email: 'alpha@example.com', status: 'active' as const },
  { id: 'user-gone', name: 'Gone', email: 'gone@example.com', status: 'suspended' as const },
  { id: 'user-b', name: '', email: 'beta@example.com', status: 'active' as const },
];

describe('UserFilter', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    jest.restoreAllMocks();
  });

  it('lists active members sorted by label and appends a missing selected user', () => {
    mockMembers = activeAndInactiveMembers;
    const dom = installDom();
    root = createRoot(dom.container);
    cleanup = dom.cleanup;

    act(() => {
      root?.render(
        createElement(UserFilter, {
          id: 'user-filter',
          organizationId: 'org-1',
          userId: 'selected-user',
          onChange: jest.fn(),
        })
      );
    });

    expect(
      Array.from(dom.container.querySelectorAll('[data-value]'), node =>
        node.getAttribute('data-value')
      ).filter(value => value !== '__all__')
    ).toEqual(['user-a', 'user-b', 'user-z', 'selected-user']);
  });

  it('does not re-sort members when re-rendered with the same members and user', () => {
    mockMembers = activeAndInactiveMembers;
    const localeCompare = jest.spyOn(String.prototype, 'localeCompare');
    const dom = installDom();
    root = createRoot(dom.container);
    cleanup = dom.cleanup;
    const filter = (onChange: () => void) =>
      createElement(UserFilter, {
        id: 'user-filter',
        organizationId: 'org-1',
        userId: 'selected-user',
        onChange,
      });

    act(() => {
      root?.render(filter(jest.fn()));
    });
    expect(localeCompare).toHaveBeenCalled();
    localeCompare.mockClear();

    act(() => {
      root?.render(filter(jest.fn()));
    });

    expect(localeCompare).not.toHaveBeenCalled();
  });
});
