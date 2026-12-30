import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WEBHOOK_BODY_SCHEMA_MAX_BYTES } from '@kilocode/worker-utils/webhook-body-validation';
import type {
  BodyValidationField as BodyValidationFieldComponent,
  BodyValidationFieldHandle,
} from './BodyValidationField';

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

type TextareaChangeProps = {
  value?: string;
  onChange?: (event: { target: { value: string } }) => void;
  onBlur?: () => void;
};
type CheckboxChangeProps = {
  onChange?: (event: { target: { checked: boolean } }) => void;
};

function changeTextarea(textarea: Element, value: string) {
  act(() => {
    const props = reactProps<TextareaChangeProps>(textarea);
    if (!props.onChange) throw new Error('textarea change handler missing');
    props.onChange({ target: { value } });
  });
}

function blurTextarea(textarea: Element) {
  act(() => {
    const props = reactProps<TextareaChangeProps>(textarea);
    if (!props.onBlur) throw new Error('textarea blur handler missing');
    props.onBlur();
  });
}

function toggleCheckbox(checkbox: Element, checked: boolean) {
  act(() => {
    const props = reactProps<CheckboxChangeProps>(checkbox);
    if (!props.onChange) throw new Error('checkbox change handler missing');
    props.onChange({ target: { checked } });
  });
}

const validSchemaA = { type: 'object', properties: { a: { type: 'string' } } };
const validSchemaB = { type: 'object', properties: { b: { type: 'number' } } };

let BodyValidationField!: typeof BodyValidationFieldComponent;
let BODY_VALIDATION_DEBOUNCE_MS!: number;

beforeAll(async () => {
  ({ BodyValidationField, BODY_VALIDATION_DEBOUNCE_MS } = await import('./BodyValidationField'));
});

describe('BodyValidationField', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function renderProps(
    props: {
      initialSchema?: Record<string, unknown> | null;
      resetKey?: number;
      disabled?: boolean;
      onChange?: (schema: Record<string, unknown> | null, valid: boolean) => void;
      ref?: React.Ref<BodyValidationFieldHandle>;
    } = {}
  ) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const onChange =
      props.onChange ?? jest.fn<(schema: Record<string, unknown> | null, valid: boolean) => void>();
    let currentProps = props;
    const render = (nextProps?: Partial<typeof props>) => {
      if (nextProps) currentProps = { ...currentProps, ...nextProps };
      act(() =>
        root?.render(
          createElement(BodyValidationField, {
            initialSchema: currentProps.initialSchema,
            resetKey: currentProps.resetKey,
            disabled: currentProps.disabled,
            onChange,
            ref: currentProps.ref,
          })
        )
      );
    };
    render();
    const textarea = () => {
      const element = dom.container.querySelector('#bodySchema');
      if (!element) throw new Error('body schema textarea missing');
      return element;
    };
    const checkbox = () => {
      const element = dom.container.querySelector('#bodyValidationEnabled');
      if (!element) throw new Error('body validation checkbox missing');
      return element;
    };
    return { container: dom.container, onChange, render, textarea, checkbox };
  }

  it('debounces parsing and notifies once after a burst of keystrokes', () => {
    jest.useFakeTimers();
    const parseSpy = jest.spyOn(JSON, 'parse');
    const { textarea, onChange } = renderProps({ initialSchema: validSchemaA });
    parseSpy.mockClear();

    const textareaElement = textarea();
    for (let index = 0; index < 20; index++) {
      changeTextarea(textareaElement, JSON.stringify({ type: 'object', title: `draft-${index}` }));
    }

    expect(parseSpy).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(reactProps<TextareaChangeProps>(textareaElement).value).toBe(
      JSON.stringify({ type: 'object', title: 'draft-19' })
    );

    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS - 1);
    });
    expect(parseSpy).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ type: 'object', title: 'draft-19' }, true);
  });

  it('flushes pending validation immediately on blur', () => {
    jest.useFakeTimers();
    const parseSpy = jest.spyOn(JSON, 'parse');
    const { textarea, onChange } = renderProps({ initialSchema: validSchemaA });
    parseSpy.mockClear();

    const textareaElement = textarea();
    changeTextarea(textareaElement, JSON.stringify(validSchemaB));
    expect(parseSpy).not.toHaveBeenCalled();

    blurTextarea(textareaElement);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(validSchemaB, true);

    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS * 2);
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('toggling off cancels pending validation and clears without parsing', () => {
    jest.useFakeTimers();
    const parseSpy = jest.spyOn(JSON, 'parse');
    const { textarea, checkbox, onChange } = renderProps({ initialSchema: validSchemaA });
    parseSpy.mockClear();

    changeTextarea(textarea(), JSON.stringify(validSchemaB));
    toggleCheckbox(checkbox(), false);

    expect(parseSpy).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(null, true);

    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS * 2);
    });
    expect(parseSpy).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('validates immediately when enabling the checkbox', () => {
    jest.useFakeTimers();
    const { checkbox, onChange } = renderProps({ initialSchema: null });

    toggleCheckbox(checkbox(), true);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.any(Object), true);
  });

  it('reports invalid then valid schemas after debounce', () => {
    jest.useFakeTimers();
    const { container, textarea, onChange } = renderProps({ initialSchema: validSchemaA });

    changeTextarea(textarea(), '{ invalid');
    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Enter a valid JSON schema object.'
    );
    expect(onChange).toHaveBeenLastCalledWith(null, false);

    changeTextarea(textarea(), JSON.stringify(validSchemaB));
    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS);
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(validSchemaB, true);
  });

  it('cancels pending validation when initialSchema changes', () => {
    jest.useFakeTimers();
    const parseSpy = jest.spyOn(JSON, 'parse');
    const onChange = jest.fn();
    const { textarea, render } = renderProps({
      initialSchema: validSchemaA,
      onChange,
    });
    parseSpy.mockClear();

    changeTextarea(textarea(), JSON.stringify(validSchemaB));
    render({ initialSchema: validSchemaB });

    expect(reactProps<TextareaChangeProps>(textarea()).value).toBe(
      JSON.stringify(validSchemaB, null, 2)
    );

    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS * 2);
    });
    expect(parseSpy).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('resets state and pending validation when resetKey changes on a null-to-null schema update', () => {
    jest.useFakeTimers();
    const parseSpy = jest.spyOn(JSON, 'parse');
    const ref = createRef<BodyValidationFieldHandle>();
    const onChange = jest.fn();
    const { container, checkbox, textarea, render } = renderProps({
      initialSchema: null,
      resetKey: 0,
      onChange,
      ref,
    });
    parseSpy.mockClear();

    toggleCheckbox(checkbox(), true);
    parseSpy.mockClear();
    onChange.mockClear();

    changeTextarea(textarea(), '{ invalid');
    blurTextarea(textarea());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    render({ initialSchema: null, resetKey: 1 });

    expect(container.querySelector('#bodySchema')).toBeNull();
    expect(parseSpy).toHaveBeenCalledTimes(1);
    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS * 2);
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    let result: ReturnType<BodyValidationFieldHandle['flush']> | undefined;
    act(() => {
      result = ref.current?.flush();
    });
    expect(result).toEqual({ schema: null, valid: true });
  });

  it('ignores recreated initialSchema references while resetKey is unchanged', () => {
    jest.useFakeTimers();
    const parseSpy = jest.spyOn(JSON, 'parse');
    const onChange = jest.fn();
    const { textarea, render } = renderProps({
      initialSchema: validSchemaA,
      resetKey: 0,
      onChange,
    });
    parseSpy.mockClear();

    changeTextarea(textarea(), JSON.stringify(validSchemaB));
    render({ initialSchema: { ...validSchemaA }, resetKey: 0 });

    expect(reactProps<TextareaChangeProps>(textarea()).value).toBe(JSON.stringify(validSchemaB));
    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS);
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(validSchemaB, true);
  });

  it('cancels pending validation on unmount', () => {
    jest.useFakeTimers();
    const parseSpy = jest.spyOn(JSON, 'parse');
    const { textarea, onChange } = renderProps({ initialSchema: validSchemaA });
    parseSpy.mockClear();

    changeTextarea(textarea(), JSON.stringify(validSchemaB));
    act(() => root?.unmount());
    root = undefined;

    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS * 2);
    });
    expect(parseSpy).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('flushes synchronously through the imperative handle', () => {
    jest.useFakeTimers();
    const parseSpy = jest.spyOn(JSON, 'parse');
    const ref = createRef<BodyValidationFieldHandle>();
    const { textarea, onChange } = renderProps({ initialSchema: validSchemaA, ref });
    parseSpy.mockClear();

    changeTextarea(textarea(), JSON.stringify(validSchemaB));
    let result: ReturnType<BodyValidationFieldHandle['flush']> | undefined;
    act(() => {
      result = ref.current?.flush();
    });

    expect(result).toEqual({ schema: validSchemaB, valid: true });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);

    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS * 2);
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('validates pretty-printed schemas by compact UTF-8 bytes', () => {
    jest.useFakeTimers();
    const { container, textarea, onChange } = renderProps({ initialSchema: validSchemaA });
    expect(textarea().getAttribute('maxlength')).toBeNull();

    let values: unknown = Array.from({ length: 490 }, () => 0);
    for (let depth = 1; depth < 14; depth++) values = [values];
    const schema = { const: { text: 'a'.repeat(20000), values } };
    const pretty = JSON.stringify(schema, null, 2);
    const compactBytes = new TextEncoder().encode(JSON.stringify(schema)).length;
    expect(pretty.length).toBeGreaterThan(WEBHOOK_BODY_SCHEMA_MAX_BYTES);
    expect(compactBytes).toBeLessThanOrEqual(WEBHOOK_BODY_SCHEMA_MAX_BYTES);

    changeTextarea(textarea(), pretty);
    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS);
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(schema, true);
  });

  it('rejects multi-byte UTF-8 schemas over the byte limit', () => {
    jest.useFakeTimers();
    const { container, textarea, onChange } = renderProps({ initialSchema: validSchemaA });
    const schema = { const: '€'.repeat(11000) };
    const text = JSON.stringify(schema);
    expect(text.length).toBeLessThan(WEBHOOK_BODY_SCHEMA_MAX_BYTES);
    expect(new TextEncoder().encode(text).length).toBeGreaterThan(WEBHOOK_BODY_SCHEMA_MAX_BYTES);

    changeTextarea(textarea(), text);
    act(() => {
      jest.advanceTimersByTime(BODY_VALIDATION_DEBOUNCE_MS);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Schema: Schema must be at most 32 KiB'
    );
    expect(onChange).toHaveBeenLastCalledWith(null, false);
  });

  it('serializes the initial schema only once across re-renders', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const { render } = renderProps({ initialSchema: validSchemaA });
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    render();
    render();

    expect(stringifySpy).toHaveBeenCalledTimes(1);
  });
});
