import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AdminOmniboxContent as AdminOmniboxContentComponent } from './AdminOmniboxContent';

Object.assign(globalThis, { React });

let mockOpenShortcut: (() => void) | null = null;

jest.mock('next/navigation', () => ({
  usePathname: () => '/admin/users',
}));

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({
      href,
      children,
      ...props
    }: {
      href: string;
      children?: React.ReactNode;
      onClick?: () => void;
    }) => ReactActual.createElement('a', { href, ...props }, children),
  };
});

jest.mock('@/hooks/useUser', () => ({
  useUser: () => ({
    data: {
      id: 'user-1',
      google_user_email: 'admin@example.com',
      google_user_name: 'Admin',
      is_admin: true,
    },
  }),
}));

jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTesting: () => ({
    setAssumedRole: jest.fn(),
    assumedRole: null,
    originalRole: 'owner',
  }),
}));

jest.mock('./useKilospeedShortcut', () => ({
  useKilospeedShortcut: (onOpen: () => void) => {
    mockOpenShortcut = onOpen;
  },
}));

jest.mock('./action-registry', () => ({
  createActionRegistry: () => ({ adminLinks: [], groups: [] }),
  filterRegistry: (registry: unknown) => registry,
}));

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/components/ui/command', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const content = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    Command: content,
    CommandEmpty: content,
    CommandGroup: content,
    CommandInput: () => ReactActual.createElement('input'),
    CommandItem: content,
    CommandList: content,
    CommandSeparator: () => ReactActual.createElement('hr'),
  };
});

jest.mock('@/components/ui/dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const DialogContext = ReactActual.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }>({ open: false, onOpenChange: () => {} });

  const Dialog = ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children?: React.ReactNode;
  }) =>
    ReactActual.createElement(DialogContext.Provider, { value: { open, onOpenChange } }, children);

  const DialogContent = ({
    children,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
  }) => {
    const context = ReactActual.useContext(DialogContext);
    const contentRef = ReactActual.useRef<HTMLDivElement>(null);
    const callbackRef = ReactActual.useRef(onCloseAutoFocus);
    callbackRef.current = onCloseAutoFocus;
    const wasOpenRef = ReactActual.useRef(false);
    ReactActual.useEffect(() => {
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = context.open;
      if (!wasOpen && context.open) {
        contentRef.current?.focus();
      } else if (wasOpen && !context.open) {
        const event = {
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
        };
        callbackRef.current?.(event);
      }
    });
    if (!context.open) return null;
    return ReactActual.createElement(
      'div',
      { role: 'dialog', tabIndex: -1, ref: contentRef },
      children,
      ReactActual.createElement(
        'button',
        { type: 'button', onClick: () => context.onOpenChange(false) },
        'Close dialog'
      )
    );
  };

  return {
    Dialog,
    DialogContent,
    DialogTitle: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('span', null, children),
  };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const linkedom = createRequire(__filename)('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const focused: Element[] = [];
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => focused.at(-1) ?? document.body,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      focused.push(this);
    },
  });
  const globals = globalThis as Record<string, unknown>;
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Text',
    'Comment',
    'DocumentFragment',
    'Document',
    'SVGElement',
    'Event',
    'CustomEvent',
    'navigator',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  const previous = new Map(names.map(name => [name, globals[name]]));
  Object.assign(globals, {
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
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Test root missing');
  return {
    container: container as unknown as HTMLElement,
    cleanup: () => {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

let AdminOmniboxContent!: typeof AdminOmniboxContentComponent;
let mounted: { root: Root; cleanup: () => void } | undefined;

beforeAll(async () => {
  ({ AdminOmniboxContent } = await import('./AdminOmniboxContent'));
});

beforeEach(() => {
  mockOpenShortcut = null;
  jest.clearAllMocks();
});

afterEach(() => {
  if (mounted) {
    act(() => mounted!.root.unmount());
    mounted!.cleanup();
    mounted = undefined;
  }
});

function closeButton(container: ParentNode): HTMLButtonElement {
  const close = Array.from(container.querySelectorAll('[role="dialog"] button')).find(
    candidate => candidate.textContent === 'Close dialog'
  );
  if (!close) throw new Error('Close dialog button missing');
  return close as HTMLButtonElement;
}

describe('AdminOmniboxContent focus return', () => {
  it('restores focus to the previously focused element when the dialog closes', () => {
    const dom = installDom();
    const root = createRoot(dom.container);
    mounted = { root, cleanup: dom.cleanup };
    act(() => root.render(React.createElement(AdminOmniboxContent)));

    const opener = dom.container.ownerDocument.createElement('button');
    opener.textContent = 'Background control';
    dom.container.ownerDocument.body.appendChild(opener);
    act(() => opener.focus());
    act(() => mockOpenShortcut?.());

    expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();
    act(() => closeButton(dom.container).click());

    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.container.ownerDocument.activeElement).toBe(opener);
  });

  it('keeps the original opener when the shortcut re-triggers while open', () => {
    const dom = installDom();
    const root = createRoot(dom.container);
    mounted = { root, cleanup: dom.cleanup };
    act(() => root.render(React.createElement(AdminOmniboxContent)));

    const opener = dom.container.ownerDocument.createElement('button');
    opener.textContent = 'Background control';
    dom.container.ownerDocument.body.appendChild(opener);
    act(() => opener.focus());
    act(() => mockOpenShortcut?.());

    const inside = closeButton(dom.container);
    act(() => inside.focus());
    act(() => mockOpenShortcut?.());
    act(() => closeButton(dom.container).click());

    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(dom.container.ownerDocument.activeElement).toBe(opener);
  });

  it('does not focus a captured opener that has been removed from the document', () => {
    const dom = installDom();
    const root = createRoot(dom.container);
    mounted = { root, cleanup: dom.cleanup };
    act(() => root.render(React.createElement(AdminOmniboxContent)));

    const opener = dom.container.ownerDocument.createElement('button');
    dom.container.ownerDocument.body.appendChild(opener);
    act(() => opener.focus());
    const openerFocus = jest.fn();
    Object.defineProperty(opener, 'focus', { configurable: true, value: openerFocus });
    act(() => mockOpenShortcut?.());

    opener.remove();
    act(() => closeButton(dom.container).click());

    expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
    expect(openerFocus).not.toHaveBeenCalled();
  });
});
