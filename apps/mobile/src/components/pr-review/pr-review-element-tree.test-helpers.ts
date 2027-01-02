import * as React from 'react';

export type FindElementArgs = {
  node: unknown;
  type: string;
  prop: string;
  value: unknown;
};

export function findElement({
  node,
  type,
  prop,
  value,
}: FindElementArgs): React.ReactElement | null {
  if (React.isValidElement(node)) {
    const element = node;
    const props = element.props as Record<string, unknown>;
    if (element.type === type && props[prop] === value) {
      return element;
    }
    const children = props.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const found = findElement({ node: child, type, prop, value });
        if (found) {
          return found;
        }
      }
    } else if (children !== undefined && children !== null) {
      const found = findElement({ node: children, type, prop, value });
      if (found) {
        return found;
      }
    }
    // Also walk into named slot props that carry a React node (e.g.
    // ScreenHeader's `headerRight`), so the reachability test can
    // find a Button mounted as a named slot without knowing the
    // component shape.
    const slotProps: readonly string[] = ['headerRight'];
    for (const slot of slotProps) {
      const slotValue = props[slot];
      if (slotValue !== undefined && slotValue !== null && slotValue !== children) {
        const found = findElement({ node: slotValue, type, prop, value });
        if (found) {
          return found;
        }
      }
    }
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement({ node: child, type, prop, value });
      if (found) {
        return found;
      }
    }
  }
  return null;
}
