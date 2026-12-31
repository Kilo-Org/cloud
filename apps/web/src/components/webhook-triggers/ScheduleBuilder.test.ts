import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ScheduleBuilder as ScheduleBuilderComponent } from './ScheduleBuilder';

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => createElement('input', props),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) =>
    createElement('label', props, children),
}));

type SelectInjectedProps = {
  onValueChange?: (value: string) => void;
};

function withSelectProps(children: React.ReactNode, props: SelectInjectedProps): React.ReactNode {
  return React.Children.map(children, child =>
    React.isValidElement<SelectInjectedProps & { children?: React.ReactNode }>(child)
      ? React.cloneElement(child, props)
      : child
  );
}

jest.mock('@/components/ui/select', () => ({
  Select: ({
    children,
    value,
    onValueChange,
    disabled,
  }: {
    children: React.ReactNode;
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) =>
    createElement(
      'div',
      { 'data-select-value': value, 'data-disabled': String(disabled) },
      withSelectProps(children, { onValueChange })
    ),
  SelectTrigger: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { children?: React.ReactNode }) =>
    createElement('button', { type: 'button', role: 'combobox', ...props }, children),
  SelectValue: () => null,
  SelectContent: ({ children, ...props }: { children: React.ReactNode } & SelectInjectedProps) =>
    createElement(React.Fragment, {}, withSelectProps(children, props)),
  SelectItem: ({
    children,
    value,
    disabled,
    onValueChange,
  }: {
    children: React.ReactNode;
    value: string;
    disabled?: boolean;
    onValueChange?: (value: string) => void;
  }) =>
    createElement(
      'button',
      {
        type: 'button',
        'data-select-item': value,
        disabled,
        onClick: () => onValueChange?.(value),
      },
      children
    ),
}));

jest.mock('./CronExpressionInput', () => ({
  CronExpressionInput: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (value: string) => void;
  }) =>
    createElement('input', {
      'data-cron-input': true,
      value,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChange(event.target.value),
    }),
}));
jest.mock('./CronPreview', () => ({ CronPreview: () => null }));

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

let ScheduleBuilder!: typeof ScheduleBuilderComponent;

beforeAll(async () => {
  ({ ScheduleBuilder } = await import('./ScheduleBuilder'));
});

describe('ScheduleBuilder', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function render(
    initialCron: string,
    onCronExpressionChange = jest.fn<(value: string) => void>()
  ) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const renderProps = (cronExpression: string) =>
      act(() =>
        root?.render(
          createElement(ScheduleBuilder, {
            cronExpression,
            onCronExpressionChange,
            timezone: 'UTC',
          })
        )
      );
    renderProps(initialCron);
    return { container: dom.container, renderProps, onCronExpressionChange };
  }

  function click(container: HTMLElement, selector: string) {
    const element = container.querySelector<HTMLElement>(selector);
    if (!element) throw new Error(`missing element: ${selector}`);
    act(() => element.click());
  }

  it('seeds the default cron once on mount when the expression is empty', () => {
    const { renderProps, onCronExpressionChange } = render('');

    expect(onCronExpressionChange).toHaveBeenCalledTimes(1);
    expect(onCronExpressionChange).toHaveBeenCalledWith('0 9 * * *');

    renderProps('');
    renderProps('0 9 * * *');
    expect(onCronExpressionChange).toHaveBeenCalledTimes(1);
  });

  it('derives simple schedule fields from the controlled prop and merges edits onto it', () => {
    const { container, renderProps, onCronExpressionChange } = render('30 8 * * *');

    expect(container.querySelector('[data-select-value="daily"]')).not.toBeNull();

    // Parent updates the cron expression: the simple editor must reflect it.
    renderProps('0 14 * * *');
    expect(container.querySelector('[data-select-value="daily"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-select-value="14"]').length).toBeGreaterThan(0);

    // Editing the minute merges onto the latest prop (14:00), not the stale 8:30.
    click(container, '[data-select-item="45"]');
    expect(onCronExpressionChange).toHaveBeenLastCalledWith('45 14 * * *');

    // Resetting to empty falls back to DEFAULT_SCHEDULE (9:00), not stale state.
    renderProps('');
    click(container, '[data-select-item="45"]');
    expect(onCronExpressionChange).toHaveBeenLastCalledWith('45 9 * * *');
  });

  it('associates labels with simple-mode controls and names the time selects', () => {
    const { container, renderProps } = render('30 8 * * *');
    const controlForLabel = (text: string) => {
      const label = Array.from(container.querySelectorAll('label')).find(
        element => element.textContent === text
      );
      expect(label).toBeDefined();
      const id = label?.getAttribute('for');
      expect(id).toBeTruthy();
      return Array.from(container.querySelectorAll('[id]')).find(
        element => element.getAttribute('id') === id
      );
    };

    const frequency = controlForLabel('Repeat');
    expect(frequency?.getAttribute('role')).toBe('combobox');

    const hour = controlForLabel('At');
    expect(hour?.getAttribute('role')).toBe('combobox');
    expect(hour?.getAttribute('aria-label')).toBe('Hour');

    const minute = container.querySelector('[aria-label="Minute"]');
    expect(minute?.getAttribute('role')).toBe('combobox');
    expect(minute?.getAttribute('for')).toBeNull();
    expect(hour).not.toBe(minute);

    renderProps('*/15 * * * *');
    const interval = controlForLabel('Every');
    expect(interval?.tagName).toBe('INPUT');
    expect(interval?.getAttribute('type')).toBe('number');

    renderProps('0 9 15 * *');
    const monthDay = controlForLabel('Day of month');
    expect(monthDay?.getAttribute('role')).toBe('combobox');
  });

  it('uses distinct control ids for multiple mounted schedule builders', () => {
    const first = render('30 8 * * *');
    const secondContainer = document.createElement('div');
    document.body.appendChild(secondContainer);
    const secondRoot = createRoot(secondContainer);
    act(() =>
      secondRoot.render(
        createElement(ScheduleBuilder, {
          cronExpression: '30 8 * * *',
          onCronExpressionChange: jest.fn(),
          timezone: 'UTC',
        })
      )
    );

    try {
      const firstIds = Array.from(first.container.querySelectorAll('[id]')).map(element =>
        element.getAttribute('id')
      );
      const secondIds = Array.from(secondContainer.querySelectorAll('[id]')).map(element =>
        element.getAttribute('id')
      );
      expect(firstIds.length).toBeGreaterThan(0);
      expect(secondIds.length).toBeGreaterThan(0);
      expect(firstIds.filter(id => secondIds.includes(id))).toEqual([]);
    } finally {
      act(() => secondRoot.unmount());
      secondContainer.remove();
    }
  });

  it('names weekly day toggles, exposes pressed state, and keeps one selected', () => {
    const { container, renderProps, onCronExpressionChange } = render('0 9 * * 1,3');
    const dayButtons = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'));

    expect(dayButtons().map(button => button.getAttribute('aria-label'))).toEqual([
      'Sun',
      'Mon',
      'Tue',
      'Wed',
      'Thu',
      'Fri',
      'Sat',
    ]);
    expect(dayButtons().map(button => button.getAttribute('aria-pressed'))).toEqual([
      'false',
      'true',
      'false',
      'true',
      'false',
      'false',
      'false',
    ]);

    // Toggling an active day updates aria-pressed and emits a cron update.
    const monday = container.querySelector<HTMLButtonElement>('button[aria-label="Mon"]');
    expect(monday).not.toBeNull();
    act(() => monday?.click());
    expect(onCronExpressionChange).toHaveBeenLastCalledWith('0 9 * * 3');
    renderProps('0 9 * * 3');
    expect(container.querySelector('button[aria-label="Mon"]')?.getAttribute('aria-pressed')).toBe(
      'false'
    );
    expect(container.querySelector('button[aria-label="Wed"]')?.getAttribute('aria-pressed')).toBe(
      'true'
    );

    // Clicking the sole remaining selected day must not deselect it or emit an update.
    const callCount = onCronExpressionChange.mock.calls.length;
    const wednesday = container.querySelector<HTMLButtonElement>('button[aria-label="Wed"]');
    expect(wednesday).not.toBeNull();
    act(() => wednesday?.click());
    expect(onCronExpressionChange).toHaveBeenCalledTimes(callCount);
    expect(container.querySelector('button[aria-label="Wed"]')?.getAttribute('aria-pressed')).toBe(
      'true'
    );
  });

  it('renders advanced mode when an external update cannot be represented simply', () => {
    const { container, renderProps } = render('0 9 * * *');

    expect(container.querySelector('[data-cron-input]')).toBeNull();
    renderProps('not a simple schedule');
    expect(container.querySelector('[data-cron-input]')).not.toBeNull();
    expect(container.querySelector('[data-select-value]')).toBeNull();

    // Restoring a representable expression returns to simple mode.
    renderProps('30 8 * * *');
    expect(container.querySelector('[data-cron-input]')).toBeNull();
    expect(container.querySelector('[data-select-value="daily"]')).not.toBeNull();
  });

  it('allows explicit toggling between advanced and simple modes', () => {
    const { container, renderProps } = render('invalid cron');

    expect(container.querySelector('[data-cron-input]')).not.toBeNull();

    // Once the cron is representable, Simple mode becomes available.
    renderProps('30 8 * * *');
    const simpleButton = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent === 'Simple mode'
    );
    expect(simpleButton).toBeDefined();
    act(() => simpleButton?.click());
    expect(container.querySelector('[data-cron-input]')).toBeNull();
    expect(container.querySelector('[data-select-value="daily"]')).not.toBeNull();

    const advancedButton = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Advanced')
    );
    expect(advancedButton).not.toBeUndefined();
    act(() => advancedButton?.click());
    expect(container.querySelector('[data-cron-input]')).not.toBeNull();
  });
});
