import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RadioButtonGroup as RadioButtonGroupComponent } from './RadioGroup';

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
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
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('RadioGroup test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

const options = [
  { value: 'period_end', label: 'At period end' },
  { value: 'immediate', label: 'Immediately' },
];

type RenderGroupProps = {
  value?: string;
  onChange?: (value: string) => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  precedingLabel?: string;
  precedingLabelHtmlFor?: string;
};

let RadioButtonGroup: typeof RadioButtonGroupComponent;
const previousReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  const dom = installDom();
  try {
    ({ RadioButtonGroup } = await import('./RadioGroup'));
  } finally {
    dom.cleanup();
  }
});

afterAll(() => {
  if (previousReact) Object.defineProperty(globalThis, 'React', previousReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

describe('RadioButtonGroup', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  function renderGroup({
    value = 'period_end',
    onChange = jest.fn<(value: string) => void>(),
    ariaLabel,
    ariaLabelledBy,
    precedingLabel,
    precedingLabelHtmlFor,
  }: RenderGroupProps = {}) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    act(() => {
      root?.render(
        createElement(
          React.Fragment,
          null,
          precedingLabel
            ? createElement(
                'label',
                precedingLabelHtmlFor ? { htmlFor: precedingLabelHtmlFor } : null,
                precedingLabel
              )
            : null,
          createElement(RadioButtonGroup, {
            options,
            value,
            onChange,
            ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
            ...(ariaLabelledBy ? { 'aria-labelledby': ariaLabelledBy } : {}),
          })
        )
      );
    });
    return { container: dom.container, onChange };
  }

  function dispatchKeydown(element: Element, key: string) {
    const event = new Event('keydown', { bubbles: true });
    Object.defineProperty(event, 'key', { value: key });
    act(() => {
      element.dispatchEvent(event);
    });
  }

  it('exposes radiogroup and radio semantics with roving tab focus', () => {
    const { container } = renderGroup({ ariaLabel: 'Cancellation timing' });

    const group = container.querySelector('[role="radiogroup"]');
    expect(group).not.toBeNull();
    expect(group?.getAttribute('aria-label')).toBe('Cancellation timing');
    expect(group?.hasAttribute('aria-labelledby')).toBe(false);

    const radios = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
    );
    expect(radios).toHaveLength(2);
    expect(radios.map(radio => radio.getAttribute('type'))).toEqual(['button', 'button']);
    expect(radios.map(radio => radio.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(radios.map(radio => radio.getAttribute('tabindex'))).toEqual(['0', '-1']);
  });

  it('omits naming attributes when there is no caller or adjacent label', () => {
    const { container } = renderGroup();

    const group = container.querySelector('[role="radiogroup"]');
    expect(group).not.toBeNull();
    expect(group?.hasAttribute('aria-label')).toBe(false);
    expect(group?.hasAttribute('aria-labelledby')).toBe(false);
  });

  it('associates with an immediately preceding visible label when unnamed', () => {
    const { container } = renderGroup({ precedingLabel: 'Cancellation timing' });

    const group = container.querySelector('[role="radiogroup"]');
    const label = container.querySelector('label');
    expect(group).not.toBeNull();
    expect(label).not.toBeNull();
    expect(label?.textContent).toBe('Cancellation timing');
    expect(label?.id).toBeTruthy();
    expect(group?.hasAttribute('aria-label')).toBe(false);
    expect(group?.getAttribute('aria-labelledby')).toBe(label?.id);
  });

  it('prefers an explicit name over an adjacent label', () => {
    const { container } = renderGroup({
      precedingLabel: 'Cancellation timing',
      ariaLabel: 'Cancel subscription timing',
    });

    const group = container.querySelector('[role="radiogroup"]');
    const label = container.querySelector('label');
    expect(group?.getAttribute('aria-label')).toBe('Cancel subscription timing');
    expect(group?.hasAttribute('aria-labelledby')).toBe(false);
    expect(label?.hasAttribute('id')).toBe(false);
  });

  it('ignores an adjacent label that is bound to another control', () => {
    const { container } = renderGroup({
      precedingLabel: 'Cancellation timing',
      precedingLabelHtmlFor: 'another-control',
    });

    const group = container.querySelector('[role="radiogroup"]');
    const label = container.querySelector('label');
    expect(group?.hasAttribute('aria-labelledby')).toBe(false);
    expect(label?.hasAttribute('id')).toBe(false);
  });

  it('calls onChange when an option is clicked', () => {
    const onChange = jest.fn<(value: string) => void>();
    const { container } = renderGroup({ onChange });

    const radios = container.querySelectorAll<HTMLButtonElement>('button[role="radio"]');
    act(() => {
      radios[1]?.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith('immediate');
  });

  it('moves selection and focus with arrow keys and wraps around', () => {
    const onChange = jest.fn<(value: string) => void>();
    const { container } = renderGroup({ onChange });

    const radios = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
    );
    const focusFirst = jest.fn();
    const focusSecond = jest.fn();
    Object.defineProperty(radios[0], 'focus', { configurable: true, value: focusFirst });
    Object.defineProperty(radios[1], 'focus', { configurable: true, value: focusSecond });

    dispatchKeydown(radios[0], 'ArrowRight');
    expect(onChange).toHaveBeenLastCalledWith('immediate');
    expect(focusSecond).toHaveBeenCalledTimes(1);

    dispatchKeydown(radios[0], 'ArrowDown');
    expect(onChange).toHaveBeenLastCalledWith('immediate');
    expect(focusSecond).toHaveBeenCalledTimes(2);

    dispatchKeydown(radios[1], 'ArrowRight');
    expect(onChange).toHaveBeenLastCalledWith('period_end');
    expect(focusFirst).toHaveBeenCalledTimes(1);

    dispatchKeydown(radios[0], 'ArrowLeft');
    expect(onChange).toHaveBeenLastCalledWith('immediate');
    expect(focusSecond).toHaveBeenCalledTimes(3);

    dispatchKeydown(radios[1], 'ArrowUp');
    expect(onChange).toHaveBeenLastCalledWith('period_end');
    expect(focusFirst).toHaveBeenCalledTimes(2);
  });
});
