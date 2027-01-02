import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TriggersTable as TriggersTableComponent, TriggerItem } from './TriggersTable';
import { describeCron } from './describe-cron';

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) =>
    createElement('a', { href }, children),
}));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => createElement('span', {}, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
}));
jest.mock('@/components/ui/table', () => ({
  Table: ({ children }: { children: React.ReactNode }) => createElement('table', {}, children),
  TableBody: ({ children }: { children: React.ReactNode }) => createElement('tbody', {}, children),
  TableCell: ({ children }: { children: React.ReactNode }) => createElement('td', {}, children),
  TableHead: ({ children }: { children: React.ReactNode }) => createElement('th', {}, children),
  TableHeader: ({ children }: { children: React.ReactNode }) =>
    createElement('thead', {}, children),
  TableRow: ({ children }: { children: React.ReactNode }) => createElement('tr', {}, children),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const parsed = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    Event: (parsed.window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

const scheduledTrigger: TriggerItem = {
  id: 'trigger-db-id',
  triggerId: 'saved-trigger-id',
  targetType: 'cloud_agent',
  activationMode: 'scheduled',
  cronExpression: '0 9 * * *',
  cronTimezone: 'UTC',
  githubRepo: 'kilo/cloud',
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  canRun: true,
};

let TriggersTable!: typeof TriggersTableComponent;

beforeAll(async () => {
  ({ TriggersTable } = await import('./TriggersTable'));
});

describe('TriggersTable invocation', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function render(props: Partial<React.ComponentProps<typeof TriggersTable>> = {}) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    act(() =>
      root?.render(
        createElement(TriggersTable, {
          triggers: [scheduledTrigger],
          onCopyUrl: jest.fn(),
          copiedTriggerId: null,
          getEditUrl: triggerId => `/webhooks/${triggerId}`,
          showCopy: false,
          showEdit: false,
          showDelete: false,
          ...props,
        })
      )
    );
    return dom.container;
  }

  it('shows an icon-only invoke action only for scheduled triggers and sends the saved trigger identity', () => {
    const onInvoke = jest.fn();
    const container = render({
      onInvoke,
      triggers: [
        { ...scheduledTrigger, id: 'webhook-db-id', activationMode: 'webhook' },
        scheduledTrigger,
      ],
    });
    const buttons = Array.from(container.querySelectorAll('button')).filter(item =>
      item.getAttribute('aria-label')?.startsWith('Invoke ')
    );

    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Invoke saved-trigger-id now');
    expect(buttons[0]?.getAttribute('title')).toBe('Invoke saved-trigger-id now');
    expect(buttons[0]?.textContent).toBe('');
    act(() => buttons[0]?.click());
    expect(onInvoke).toHaveBeenCalledWith('saved-trigger-id');
  });

  it('disables paused and globally pending scheduled invocations', () => {
    const paused = render({
      onInvoke: jest.fn(),
      triggers: [{ ...scheduledTrigger, isActive: false }],
    });
    expect(paused.querySelector('button')?.disabled).toBe(true);

    act(() =>
      root?.render(
        createElement(TriggersTable, {
          triggers: [
            scheduledTrigger,
            { ...scheduledTrigger, id: 'other-db-id', triggerId: 'other' },
          ],
          onCopyUrl: jest.fn(),
          copiedTriggerId: null,
          getEditUrl: triggerId => `/webhooks/${triggerId}`,
          showCopy: false,
          showEdit: false,
          showDelete: false,
          onInvoke: jest.fn(),
          isInvoking: true,
          invokingTriggerId: 'saved-trigger-id',
        })
      )
    );
    expect(Array.from(paused.querySelectorAll('button')).every(button => button.disabled)).toBe(
      true
    );
    expect(
      Array.from(paused.querySelectorAll('button')).filter(button =>
        button.getAttribute('aria-label')?.startsWith('Invoke ')
      )
    ).toHaveLength(2);
  });

  it('does not add an action when no invoke callback is supplied', () => {
    const container = render();
    expect(container.querySelector('button')).toBeNull();
  });

  it.each([
    ['false', false],
    ['null', null],
    ['undefined', undefined],
  ] as const)('disables invocation when canRun is %s', (_label, canRun) => {
    const container = render({
      onInvoke: jest.fn(),
      triggers: [{ ...scheduledTrigger, canRun }],
    });
    const button = container.querySelector('button');
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('aria-label')).toBe(
      'You do not have permission to invoke saved-trigger-id'
    );
  });

  it('reports missing permission rather than resuming when an inactive trigger cannot be run', () => {
    const container = render({
      onInvoke: jest.fn(),
      triggers: [{ ...scheduledTrigger, isActive: false, canRun: false }],
    });
    const button = container.querySelector('button');
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('title')).toBe(
      'You do not have permission to invoke saved-trigger-id'
    );
    expect(button?.getAttribute('aria-label')).toBe(
      'You do not have permission to invoke saved-trigger-id'
    );
  });

  it('renders scheduled metadata without Copy URL and shows the cron description', () => {
    const container = render({
      showCopy: true,
      triggers: [scheduledTrigger],
    });
    expect(container.querySelector('button[title="Copy Webhook URL"]')).toBeNull();
    expect(container.textContent).toContain(describeCron('0 9 * * *'));
  });

  it('renders a webhook trigger with Copy URL', () => {
    const container = render({
      showCopy: true,
      triggers: [
        {
          ...scheduledTrigger,
          activationMode: 'webhook',
          cronExpression: null,
          cronTimezone: null,
        },
      ],
    });
    expect(container.querySelector('button[title="Copy Webhook URL"]')).not.toBeNull();
  });

  it('omits copy action and Actions column when copy is disabled without a handler', () => {
    const container = render({
      showCopy: false,
      onCopyUrl: undefined,
      triggers: [
        {
          ...scheduledTrigger,
          activationMode: 'webhook',
          cronExpression: null,
          cronTimezone: null,
        },
      ],
    });
    expect(container.querySelector('button[title="Copy Webhook URL"]')).toBeNull();
    expect(
      Array.from(container.querySelectorAll('th')).some(cell => cell.textContent === 'Actions')
    ).toBe(false);
  });
});
