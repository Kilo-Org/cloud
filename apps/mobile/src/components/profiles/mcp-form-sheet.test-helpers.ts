import { createElement, useState } from 'react';

import { findAll, findField, findOne, textHandler } from '@/test/mounted-tree.test-helpers';
import { act, type ReactTestInstance } from '@/test/renderer';

/**
 * Shared harness for the MCP server sheet mounted tests. The `vi.mock` calls
 * stay in each test file (they must be hoisted per file); everything that does
 * not depend on the hoisted mock state lives here so no mounted test file grows
 * past the lint line budget.
 */

/**
 * The `FormField` stub models the uncontrolled native input inside the real
 * field: it takes its text from `defaultValue` when it mounts and changes it
 * only through `onChangeText`. A field that React reuses across a prop change
 * therefore keeps the text that was typed into the branch it replaced, which is
 * what the server-type suite checks.
 */
export function McpFormFieldStub(props: {
  label: string;
  defaultValue?: string;
  onChangeText?: (text: string) => void;
}) {
  const [text, setText] = useState(props.defaultValue ?? '');
  return createElement('FormField', {
    ...props,
    text,
    onChangeText: (next: string) => {
      setText(next);
      props.onChangeText?.(next);
    },
  });
}

/** The text the field's input shows: what the person reads on screen. */
export function fieldText(root: ReactTestInstance, label: string): unknown {
  return findField(root, label).props.text;
}

/** A field stub's inline error, read from the renderer's untyped props. */
export function fieldError(root: ReactTestInstance, label: string): unknown {
  return findAll(root, 'FormField').find(node => node.props.label === label)?.props.error;
}

/** Press one side of the server-type control. */
export function chooseType(root: ReactTestInstance, value: 'local' | 'remote'): void {
  const onChange = textHandler(findOne(root, 'SegmentedControl').props.onChange);
  act(() => {
    onChange(value);
  });
}
