import { afterEach, describe, expect, test, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import { MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS } from '@kilocode/app-shared/organizations';
import {
  getSpendingAlertRecipientCount,
  isSpendingAlertsEnabled,
  isValidEmail,
  resolveNotificationEmails,
} from './spending-alerts-form';
type SpendingAlertsModalProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string;
  settings: OrganizationSettings | undefined;
};

let SpendingAlertsModal: React.ComponentType<SpendingAlertsModalProps>;

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/components/ui/button', () => {
  const ReactLocal = jest.requireActual<typeof React>('react');
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string }) =>
      ReactLocal.createElement('button', props),
  };
});

jest.mock('@/components/ui/checkbox', () => {
  const ReactLocal = jest.requireActual<typeof React>('react');
  return {
    Checkbox: ({
      checked,
      onCheckedChange,
    }: {
      checked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
    }) =>
      ReactLocal.createElement('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': checked,
        onClick: () => onCheckedChange?.(!checked),
      }),
  };
});

jest.mock('@/components/ui/dialog', () => {
  const ReactLocal = jest.requireActual<typeof React>('react');
  const Container = ({ children }: { children?: React.ReactNode }) =>
    ReactLocal.createElement('div', null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
      open ? ReactLocal.createElement('div', null, children) : null,
    DialogContent: Container,
    DialogDescription: Container,
    DialogFooter: Container,
    DialogHeader: Container,
    DialogTitle: Container,
  };
});

jest.mock('@/components/ui/input', () => {
  const ReactLocal = jest.requireActual<typeof React>('react');
  return {
    Input: ({ onChange, ...props }: React.ComponentProps<'input'>) =>
      ReactLocal.createElement('input', { ...props, onInput: onChange }),
  };
});

jest.mock('@/components/ui/label', () => {
  const ReactLocal = jest.requireActual<typeof React>('react');
  return {
    Label: (props: React.ComponentProps<'label'>) => ReactLocal.createElement('label', props),
  };
});

jest.mock('lucide-react', () => ({
  Loader2: () => null,
  Plus: () => null,
  X: () => null,
}));

jest.mock('sonner', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

const mockMutate = jest.fn();
jest.mock('@/app/api/organizations/hooks', () => ({
  useUpdateMinimumBalanceAlert: () => ({ isPending: false, mutate: mockMutate }),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
      HTMLElement: typeof HTMLElement;
      HTMLInputElement: typeof HTMLInputElement;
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
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('SpendingAlertsModal test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function makeSettings({
  minimumBalance,
  emails,
}: {
  minimumBalance?: number;
  emails?: string[];
}): OrganizationSettings {
  return {
    minimum_balance: minimumBalance,
    minimum_balance_alert_email: emails,
  } as OrganizationSettings;
}

function addressOfLength(length: number): string {
  const domain = 'b'.repeat(63) + '.' + 'c'.repeat(63) + '.' + 'd'.repeat(63) + '.com';
  const padding = 'f'.repeat(length - 'a@'.length - domain.length);
  return `a@${padding}${domain}`;
}

describe('resolveNotificationEmails', () => {
  test('uses a valid pending email as the first recipient', () => {
    expect(resolveNotificationEmails([], ' billing@example.com ')).toEqual(['billing@example.com']);
  });

  test('adds a valid pending email to existing recipients', () => {
    expect(resolveNotificationEmails(['owner@example.com'], 'billing@example.com')).toEqual([
      'owner@example.com',
      'billing@example.com',
    ]);
  });

  test('does not add a duplicate pending email', () => {
    expect(resolveNotificationEmails(['billing@example.com'], ' billing@example.com ')).toEqual([
      'billing@example.com',
    ]);
  });

  test('rejects a non-empty invalid pending email', () => {
    expect(resolveNotificationEmails(['owner@example.com'], 'not-an-email')).toBeNull();
  });

  test('keeps existing recipients when the input is empty', () => {
    expect(resolveNotificationEmails(['owner@example.com'], '  ')).toEqual(['owner@example.com']);
  });

  test('rejects an over-length pending email', () => {
    expect(isValidEmail(addressOfLength(255))).toBe(false);
    expect(resolveNotificationEmails([], addressOfLength(255))).toBeNull();
  });

  test('rejects an addition beyond the recipient limit', () => {
    const atLimit = Array.from(
      { length: MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS },
      (_, i) => `owner${i}@example.com`
    );
    expect(resolveNotificationEmails(atLimit, 'extra@example.com')).toBeNull();
    expect(resolveNotificationEmails(atLimit.slice(1), 'extra@example.com')).toHaveLength(
      MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS
    );
  });
});

describe('spending alert enablement', () => {
  test('is enabled only when a threshold and at least one recipient are present', () => {
    expect(isSpendingAlertsEnabled(undefined)).toBe(false);
    expect(isSpendingAlertsEnabled(makeSettings({ emails: ['owner@example.com'] }))).toBe(false);
    expect(isSpendingAlertsEnabled(makeSettings({ minimumBalance: 100 }))).toBe(false);
    expect(isSpendingAlertsEnabled(makeSettings({ minimumBalance: 100, emails: [] }))).toBe(false);
    expect(
      isSpendingAlertsEnabled(makeSettings({ minimumBalance: 100, emails: ['owner@example.com'] }))
    ).toBe(true);
  });

  test('counts recipients only when a threshold is configured', () => {
    expect(getSpendingAlertRecipientCount(undefined)).toBe(0);
    expect(getSpendingAlertRecipientCount(makeSettings({ emails: ['owner@example.com'] }))).toBe(0);
    expect(
      getSpendingAlertRecipientCount(
        makeSettings({ minimumBalance: 100, emails: ['owner@example.com', 'billing@example.com'] })
      )
    ).toBe(2);
  });
});

describe('SpendingAlertsModal draft sync', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    mockMutate.mockReset();
  });

  async function mountModal(settings: OrganizationSettings, open = true) {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    const { createRoot } = await import('react-dom/client');
    ({ SpendingAlertsModal } = await import('./SpendingAlertsModal'));
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(SpendingAlertsModal, {
          open,
          onOpenChange: jest.fn(),
          organizationId: 'org_123',
          settings,
        })
      );
    });
  }

  async function rerenderModal(settings: OrganizationSettings, open = true) {
    await act(async () => {
      root?.render(
        createElement(SpendingAlertsModal, {
          open,
          onOpenChange: jest.fn(),
          organizationId: 'org_123',
          settings,
        })
      );
    });
  }

  function thresholdInput(): HTMLInputElement {
    const input = container.querySelector<HTMLInputElement>('#minimumBalance');
    if (!input) throw new Error('Minimum balance input missing');
    return input;
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  test('keeps open draft edits when settings refresh in the background', async () => {
    await mountModal(makeSettings({ minimumBalance: 100, emails: ['owner@example.com'] }));
    expect(thresholdInput().value).toBe('100');

    await act(async () => {
      setInputValue(thresholdInput(), '250');
    });
    expect(thresholdInput().value).toBe('250');

    await rerenderModal(makeSettings({ minimumBalance: 500, emails: ['owner@example.com'] }));
    expect(thresholdInput().value).toBe('250');
  });

  test('reloads persisted settings when reopened and when the form is untouched', async () => {
    await mountModal(makeSettings({ minimumBalance: 100, emails: ['owner@example.com'] }));
    expect(thresholdInput().value).toBe('100');

    await rerenderModal(makeSettings({ minimumBalance: 200, emails: ['owner@example.com'] }));
    expect(thresholdInput().value).toBe('200');

    await rerenderModal(
      makeSettings({ minimumBalance: 200, emails: ['owner@example.com'] }),
      false
    );
    await rerenderModal(makeSettings({ minimumBalance: 300, emails: ['owner@example.com'] }));
    expect(thresholdInput().value).toBe('300');
  });

  test('discards a dirty draft when the dialog is closed and reopened', async () => {
    await mountModal(makeSettings({ minimumBalance: 100, emails: ['owner@example.com'] }));
    await act(async () => {
      setInputValue(thresholdInput(), '250');
    });
    expect(thresholdInput().value).toBe('250');

    await rerenderModal(
      makeSettings({ minimumBalance: 100, emails: ['owner@example.com'] }),
      false
    );
    await rerenderModal(makeSettings({ minimumBalance: 400, emails: ['owner@example.com'] }));
    expect(thresholdInput().value).toBe('400');
  });

  function emailInput(): HTMLInputElement {
    const input = container.querySelector<HTMLInputElement>('input[type="email"]');
    if (!input) throw new Error('Email input missing');
    return input;
  }

  async function addEmail(value: string) {
    await act(async () => {
      setInputValue(emailInput(), value);
    });
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add another notification email"]'
    );
    if (!button) throw new Error('Add email button missing');
    await act(async () => {
      button.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  function saveButtonDisabled(): boolean {
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const save = buttons.find(button => button.textContent === 'Save');
    if (!save) throw new Error('Save button missing');
    return save.disabled;
  }

  test('rejects an over-length email address', async () => {
    await mountModal(makeSettings({ minimumBalance: 100, emails: ['owner@example.com'] }));
    await addEmail(addressOfLength(255));

    expect(container.textContent).toContain('Please enter a valid email address');
    expect(container.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(1);
  });

  test('rejects a 51st recipient and disables Save', async () => {
    const emails = Array.from(
      { length: MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS },
      (_, i) => `owner${i}@example.com`
    );
    await mountModal(makeSettings({ minimumBalance: 100, emails }));
    await act(async () => {
      setInputValue(emailInput(), 'extra@example.com');
    });
    expect(saveButtonDisabled()).toBe(true);

    await act(async () => {
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Add another notification email"]'
      );
      if (!button) throw new Error('Add email button missing');
      button.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(container.textContent).toContain(
      `You can add up to ${MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS} notification emails`
    );
    expect(container.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(
      MINIMUM_BALANCE_ALERT_MAX_RECIPIENTS
    );
    expect(saveButtonDisabled()).toBe(true);
  });
});
