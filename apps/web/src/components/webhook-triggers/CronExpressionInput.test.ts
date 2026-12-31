import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CronExpressionInput as CronExpressionInputComponent } from './CronExpressionInput';

jest.mock('lucide-react', () => ({
  AlertCircle: (props: React.SVGProps<SVGSVGElement>) =>
    createElement('svg', { ...props, 'data-testid': 'alert-circle' }),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => createElement('input', props),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) =>
    createElement('label', props, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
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

function reactProps<T>(element: Element) {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps'));
  if (!key) throw new Error('react props missing');
  return (element as unknown as Record<string, T>)[key]!;
}

type InputChangeProps = {
  value?: string;
  onChange?: (event: { target: { value: string } }) => void;
};

let CronExpressionInput!: typeof CronExpressionInputComponent;

beforeAll(async () => {
  ({ CronExpressionInput } = await import('./CronExpressionInput'));
});

describe('CronExpressionInput accessibility', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function renderInput(props: { initialValue: string; compact?: boolean }) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    function Harness() {
      const [value, setValue] = useState(props.initialValue);
      return createElement(CronExpressionInput, {
        value,
        onChange: setValue,
        compact: props.compact,
      });
    }
    act(() => root?.render(createElement(Harness)));
    const input = () => {
      const element = dom.container.querySelector('#cronExpression');
      if (!element) throw new Error('cron expression input missing');
      return element;
    };
    const changeInput = (value: string) => {
      const element = input();
      act(() => {
        const inputProps = reactProps<InputChangeProps>(element);
        if (!inputProps.onChange) throw new Error('input change handler missing');
        inputProps.onChange({ target: { value } });
      });
    };
    return { container: dom.container, input, changeInput };
  }

  it('announces and associates the validation error', () => {
    const { container, input } = renderInput({ initialValue: 'not a cron' });

    const inputElement = input();
    expect(inputElement.getAttribute('aria-invalid')).toBe('true');
    expect(inputElement.getAttribute('aria-describedby')).toBe('cronExpressionError');

    const error = container.querySelector('#cronExpressionError');
    expect(error).not.toBeNull();
    expect(error?.getAttribute('role')).toBe('alert');
    expect(error?.textContent).toContain("This doesn't look like a valid schedule");

    const icon = container.querySelector('[data-testid="alert-circle"]');
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
  });

  it('associates the help text when valid in non-compact mode', () => {
    const { container, input } = renderInput({ initialValue: '0 9 * * *' });

    const inputElement = input();
    expect(inputElement.getAttribute('aria-invalid')).toBe('false');
    expect(inputElement.getAttribute('aria-describedby')).toBe('cronExpressionHelp');

    const help = container.querySelector('#cronExpressionHelp');
    expect(help).not.toBeNull();
    expect(help?.textContent).toContain('5 fields:');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('omits the help paragraph and describedby in compact mode when valid', () => {
    const { container, input } = renderInput({ initialValue: '0 9 * * *', compact: true });

    const inputElement = input();
    expect(inputElement.getAttribute('aria-invalid')).toBe('false');
    expect(inputElement.hasAttribute('aria-describedby')).toBe(false);
    expect(container.querySelector('#cronExpressionHelp')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('switches the describedby association when the value becomes invalid and valid again', () => {
    const { container, input, changeInput } = renderInput({ initialValue: '0 9 * * *' });

    expect(input().getAttribute('aria-describedby')).toBe('cronExpressionHelp');
    const initialHelp = container.querySelector('#cronExpressionHelp');
    expect(initialHelp).not.toBeNull();

    changeInput('bad');

    expect(input().getAttribute('aria-invalid')).toBe('true');
    expect(input().getAttribute('aria-describedby')).toBe('cronExpressionError');
    const error = container.querySelector('#cronExpressionError');
    expect(error?.getAttribute('role')).toBe('alert');
    expect(container.querySelector('#cronExpressionHelp')).toBeNull();
    // The alert must be mounted as a fresh live region rather than reusing the
    // help paragraph node, which some screen readers would not announce.
    expect(error).not.toBe(initialHelp);

    changeInput('0 9 * * *');

    expect(input().getAttribute('aria-invalid')).toBe('false');
    expect(input().getAttribute('aria-describedby')).toBe('cronExpressionHelp');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const restoredHelp = container.querySelector('#cronExpressionHelp');
    expect(restoredHelp).not.toBeNull();
    expect(restoredHelp).not.toBe(error);
  });
});
