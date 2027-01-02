import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DeleteTriggerDialog as DeleteTriggerDialogComponent } from './DeleteTriggerDialog';

type DialogContentMockProps = {
  children?: ReactNode;
  onOpenAutoFocus?: (event: unknown) => void;
  onCloseAutoFocus?: (event: unknown) => void;
};

let mockDialogContentProps: DialogContentMockProps | null = null;

jest.mock('lucide-react', () => ({
  Loader2: () => null,
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) =>
    createElement('button', props, children),
}));

jest.mock('@/components/ui/dialog', () => {
  const container = ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children);
  return {
    Dialog: container,
    DialogContent: (props: DialogContentMockProps) => {
      mockDialogContentProps = props;
      return createElement('div', null, props.children);
    },
    DialogDescription: container,
    DialogFooter: container,
    DialogHeader: container,
    DialogTitle: container,
  };
});

let DeleteTriggerDialog: typeof DeleteTriggerDialogComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ DeleteTriggerDialog } = await import('./DeleteTriggerDialog'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

function renderDialog(
  onCloseAutoFocus?: React.ComponentProps<typeof DeleteTriggerDialog>['onCloseAutoFocus']
) {
  return renderToStaticMarkup(
    createElement(DeleteTriggerDialog, {
      open: true,
      trigger: { triggerId: 'trigger-1', githubRepo: 'org/repo' },
      onClose: () => undefined,
      onCloseAutoFocus,
      onConfirm: () => undefined,
      isDeleting: false,
    })
  );
}

type FakeFocusableElement = {
  isConnected: boolean;
  focus: jest.Mock;
};

function createCloseEvent() {
  const event = {
    defaultPrevented: false,
    preventDefault: jest.fn(),
  };
  event.preventDefault.mockImplementation(() => {
    event.defaultPrevented = true;
  });
  return event;
}

function withFocusEnvironment(run: (trigger: FakeFocusableElement) => void) {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const previousHTMLElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  class FakeHTMLElement implements FakeFocusableElement {
    isConnected = true;
    focus = jest.fn();
  }
  const trigger = new FakeHTMLElement();
  const documentStub = { activeElement: null as unknown };
  Object.defineProperty(globalThis, 'HTMLElement', {
    configurable: true,
    writable: true,
    value: FakeHTMLElement,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: documentStub,
  });
  try {
    documentStub.activeElement = trigger;
    run(trigger);
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (previousHTMLElement) Object.defineProperty(globalThis, 'HTMLElement', previousHTMLElement);
    else Reflect.deleteProperty(globalThis, 'HTMLElement');
  }
}

describe('DeleteTriggerDialog focus restoration', () => {
  beforeEach(() => {
    mockDialogContentProps = null;
  });

  it('restores focus to the invoking element when closed', () => {
    withFocusEnvironment(trigger => {
      renderDialog();
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(trigger.focus).toHaveBeenCalledTimes(1);
    });
  });

  it('skips focusing when the invoking element is disconnected', () => {
    withFocusEnvironment(trigger => {
      renderDialog();
      mockDialogContentProps?.onOpenAutoFocus?.({});
      trigger.isConnected = false;
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(trigger.focus).not.toHaveBeenCalled();
    });
  });

  it('forwards a caller-provided onCloseAutoFocus handler', () => {
    withFocusEnvironment(trigger => {
      const onCloseAutoFocus = jest.fn();
      renderDialog(onCloseAutoFocus);
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(onCloseAutoFocus).toHaveBeenCalledWith(event);
      expect(trigger.focus).toHaveBeenCalledTimes(1);
    });
  });

  it('does not override focus when the caller prevents default', () => {
    withFocusEnvironment(trigger => {
      const onCloseAutoFocus = (event: { preventDefault: () => void }) => {
        event.preventDefault();
      };
      renderDialog(onCloseAutoFocus);
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(trigger.focus).not.toHaveBeenCalled();
    });
  });
});
