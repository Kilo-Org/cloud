/* eslint-disable @typescript-eslint/no-require-imports -- @swc/jest does not hoist `jest.mock` above imports when `jest` is imported from `@jest/globals`. */
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as OrganizationHooks from '@/app/api/organizations/hooks';
import type * as CreditExpiryNotice from '@/components/payment/CreditExpiryNotice';
import type * as SeatChangeModalModule from './SeatChangeModal';

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationSeatUsage: jest.fn(),
  useUpdateOrganizationSeatCount: jest.fn(),
  useInvalidateAllOrganizationData: jest.fn(),
}));
jest.mock('@/components/payment/CreditExpiryNotice', () => ({
  CreditExpiryNotice: () => null,
  usePaidCreditPolicyReady: jest.fn(),
}));
jest.mock('@/components/organizations/LockableContainer', () => ({
  LockableContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));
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
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
  }) => {
    const context = ReactActual.useContext(DialogContext);
    const contentRef = ReactActual.useRef<HTMLDivElement>(null);
    const openCallbackRef = ReactActual.useRef(onOpenAutoFocus);
    openCallbackRef.current = onOpenAutoFocus;
    const callbackRef = ReactActual.useRef(onCloseAutoFocus);
    callbackRef.current = onCloseAutoFocus;
    const wasOpenRef = ReactActual.useRef(false);
    ReactActual.useEffect(() => {
      const wasOpen = wasOpenRef.current;
      wasOpenRef.current = context.open;
      if (!wasOpen && context.open) {
        openCallbackRef.current?.();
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
      children
    );
  };

  const block =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(tag, null, children);

  return {
    Dialog,
    DialogContent,
    DialogDescription: block('div'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('div'),
  };
});
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

Object.assign(globalThis, { React });

const {
  useInvalidateAllOrganizationData,
  useOrganizationSeatUsage,
  useUpdateOrganizationSeatCount,
} = require('@/app/api/organizations/hooks') as typeof OrganizationHooks;
const { usePaidCreditPolicyReady } =
  require('@/components/payment/CreditExpiryNotice') as typeof CreditExpiryNotice;
const { SeatChangeModal } = require('./SeatChangeModal') as typeof SeatChangeModalModule;

const mockedUseOrganizationSeatUsage = jest.mocked(useOrganizationSeatUsage);
const mockedUseUpdateOrganizationSeatCount = jest.mocked(useUpdateOrganizationSeatCount);
const mockedUseInvalidateAllOrganizationData = jest.mocked(useInvalidateAllOrganizationData);
const mockedUsePaidCreditPolicyReady = jest.mocked(usePaidCreditPolicyReady);

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; document: Document; cleanup: () => void } {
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
    document,
    cleanup: () => {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

function SeatChangeHarness() {
  const [open, setOpen] = React.useState(false);
  return React.createElement(
    React.Fragment,
    null,
    React.createElement('button', { type: 'button', onClick: () => setOpen(true) }, 'Open seats'),
    React.createElement(SeatChangeModal, {
      isOpen: open,
      onClose: () => setOpen(false),
      currentSeatCount: 3,
      organizationId: 'org_123',
      price: 20,
    })
  );
}

function renderModal(isOpen: boolean) {
  return renderToStaticMarkup(
    React.createElement(SeatChangeModal, {
      isOpen,
      onClose: jest.fn(),
      currentSeatCount: 3,
      organizationId: 'org_123',
      price: 20,
    })
  );
}

describe('SeatChangeModal query gating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedUseUpdateOrganizationSeatCount.mockReturnValue({
      isPending: false,
      mutateAsync: jest.fn(),
    } as never);
    mockedUseInvalidateAllOrganizationData.mockReturnValue(jest.fn() as never);
    mockedUseOrganizationSeatUsage.mockReturnValue({
      data: undefined,
      isLoading: false,
    } as never);
    mockedUsePaidCreditPolicyReady.mockReturnValue(false);
  });

  it('disables seat usage and credit policy queries while closed', () => {
    renderModal(false);
    expect(mockedUseOrganizationSeatUsage).toHaveBeenCalledWith('org_123', { enabled: false });
    expect(mockedUsePaidCreditPolicyReady).toHaveBeenCalledWith({ enabled: false });
  });

  it('enables seat usage and credit policy queries when open', () => {
    renderModal(true);
    expect(mockedUseOrganizationSeatUsage).toHaveBeenCalledWith('org_123', { enabled: true });
    expect(mockedUsePaidCreditPolicyReady).toHaveBeenCalledWith({ enabled: true });
  });

  it('restores focus to the opener when the modal closes', () => {
    const dom = installDom();
    const root: Root = createRoot(dom.container);
    try {
      act(() => root.render(React.createElement(SeatChangeHarness)));

      const opener = Array.from(dom.container.querySelectorAll('button')).find(
        candidate => candidate.textContent === 'Open seats'
      );
      if (!opener) throw new Error('Open seats button missing');
      act(() => opener.focus());
      act(() => opener.click());
      expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();

      const cancel = Array.from(dom.container.querySelectorAll('[role="dialog"] button')).find(
        candidate => candidate.textContent === 'Cancel'
      );
      if (!cancel) throw new Error('Cancel button missing');
      act(() => (cancel as HTMLElement).click());

      expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
      expect(dom.document.activeElement).toBe(opener);
    } finally {
      act(() => root.unmount());
      dom.cleanup();
    }
  });

  it('associates the new seat count label and names the stepper buttons', () => {
    const markup = renderModal(true);

    const labelMatch = markup.match(/<label[^>]*for="([^"]+)"[^>]*>New Seat Count<\/label>/);
    expect(labelMatch).not.toBeNull();
    const inputMatch = markup.match(/<input[^>]*id="([^"]+)"/);
    expect(inputMatch).not.toBeNull();
    expect(inputMatch?.[1]).toBe(labelMatch?.[1]);

    expect(markup).toContain('aria-label="Decrease seat count"');
    expect(markup).toContain('aria-label="Increase seat count"');
    expect(markup).toMatch(
      /<button[^>]*aria-label="Decrease seat count"[^>]*>[\s\S]*?<svg[^>]*aria-hidden="true"/
    );
    expect(markup).toMatch(
      /<button[^>]*aria-label="Increase seat count"[^>]*>[\s\S]*?<svg[^>]*aria-hidden="true"/
    );
  });
});
