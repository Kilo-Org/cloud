import * as React from 'react';
import { createRequire } from 'node:module';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkspaceSelector } from './WorkspaceSelector';

// @swc/jest compiles JSX with the classic runtime, and WorkspaceSelector imports
// no React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

jest.mock('@kilocode/organization-entitlement', () => ({
  ORGANIZATION_TRIAL_DURATION_DAYS: 21,
}));

jest.mock('@/components/ui/card', () => {
  const element =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      React.createElement(tag, null, children);
  return {
    Card: ({
      children,
      onClick,
    }: {
      children?: React.ReactNode;
      onClick?: React.MouseEventHandler<HTMLDivElement>;
    }) => React.createElement('div', { onClick }, children),
    CardContent: element('div'),
    CardDescription: element('p'),
    CardTitle: element('h3'),
  };
});

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', null, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    React.createElement('input', props),
}));

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children ?? null,
  motion: new Proxy(
    {},
    {
      get:
        () =>
        ({
          children,
          initial: _initial,
          animate: _animate,
          exit: _exit,
          whileHover: _whileHover,
          whileTap: _whileTap,
          ...rest
        }: React.HTMLAttributes<HTMLDivElement> & {
          initial?: unknown;
          animate?: unknown;
          exit?: unknown;
          whileHover?: unknown;
          whileTap?: unknown;
        }) =>
          React.createElement('div', rest, children),
    }
  ),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useCreateOrganization: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      list: { queryOptions: () => ({ queryKey: ['organizations'] }) },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [], isLoading: false }),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('WorkspaceSelector test root missing');
  return {
    window,
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

describe('WorkspaceSelector organization trial copy', () => {
  it('renders the trial length from the shared entitlement constant', () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkspaceSelector, { onSelect: () => {} })
    ).replace(/<!--.*?-->/g, '');

    expect(html).toContain('Share Kilo for Slack with your team. Starts with a 21-day free trial');
    expect(html).not.toContain('14-day');
  });

  it('announces creation errors and associates them with the workspace name input', async () => {
    const dom = installDom();
    const root = createRoot(dom.container);

    try {
      await act(async () => {
        root.render(React.createElement(WorkspaceSelector, { onSelect: () => {} }));
      });

      const trigger = Array.from(dom.container.querySelectorAll('h3')).find(element =>
        element.textContent?.includes('Create New Organization')
      );
      expect(trigger).toBeTruthy();

      await act(async () => {
        (trigger as HTMLElement | undefined)?.click();
      });

      const form = dom.container.querySelector('form');
      const input = dom.container.querySelector('#org-name');
      expect(form).toBeTruthy();
      expect(input?.getAttribute('aria-invalid')).toBeNull();
      expect(input?.getAttribute('aria-describedby')).toBeNull();

      await act(async () => {
        form!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });

      const alert = dom.container.querySelector('[role="alert"]');
      expect(alert?.id).toBe('org-name-error');
      expect(alert?.textContent).toContain('Please enter a workspace name');
      const errorInput = dom.container.querySelector('#org-name');
      expect(errorInput?.getAttribute('aria-invalid')).toBe('true');
      expect(errorInput?.getAttribute('aria-describedby')).toBe('org-name-error');
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });
});
