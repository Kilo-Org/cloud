export type Node =
  | { props?: Record<string, unknown> }
  | null
  | undefined
  | string
  | number
  | boolean;

function childrenListOf(children: unknown): unknown[] {
  return Array.isArray(children) ? children : [children];
}

export function findTextContent(node: Node, predicate: (text: string) => boolean): boolean {
  if (typeof node === 'string') {
    return predicate(node);
  }
  if (node === null || typeof node !== 'object') {
    return false;
  }
  const props = node.props ?? {};
  if (typeof props.children === 'string' && predicate(props.children)) {
    return true;
  }
  const children = props.children;
  for (const child of childrenListOf(children)) {
    if (findTextContent(child as Node, predicate)) {
      return true;
    }
  }
  return false;
}

export function findElementByType(node: Node, typeName: string): Record<string, unknown> | null {
  if (node === null || typeof node !== 'object') {
    return null;
  }
  const props = node.props ?? {};
  const children = props.children;
  const type = (node as { type?: unknown }).type;
  if (type === typeName) {
    return node.props ?? {};
  }
  for (const child of childrenListOf(children)) {
    const found = findElementByType(child as Node, typeName);
    if (found) {
      return found;
    }
  }
  return null;
}

export function collectElementsByType(node: Node, typeName: string): Record<string, unknown>[] {
  if (node === null || typeof node !== 'object') {
    return [];
  }
  const props = node.props ?? {};
  const children = props.children;
  const type = (node as { type?: unknown }).type;
  const found: Record<string, unknown>[] = type === typeName ? [props] : [];
  for (const child of childrenListOf(children)) {
    found.push(...collectElementsByType(child as Node, typeName));
  }
  return found;
}

export function childTypesOf(node: Node): unknown[] {
  const props = (node as { props?: Record<string, unknown> } | null | undefined)?.props ?? {};
  const children = props.children;
  return childrenListOf(children).map(child =>
    child !== null && typeof child === 'object' ? (child as { type?: unknown }).type : undefined
  );
}

/** The row that directly holds every one of `typeNames`, if there is one. */
export function findRowHolding(node: Node, typeNames: string[]): Record<string, unknown> | null {
  if (node === null || typeof node !== 'object') {
    return null;
  }
  const childTypes = childTypesOf(node);
  if (typeNames.every(typeName => childTypes.includes(typeName))) {
    return node.props ?? {};
  }
  const props = node.props ?? {};
  const children = props.children;
  for (const child of childrenListOf(children)) {
    const found = findRowHolding(child as Node, typeNames);
    if (found) {
      return found;
    }
  }
  return null;
}

/** True when the tree contains an element of this component type (by reference). */
export function containsComponent(node: Node, component: unknown): boolean {
  if (node === null || typeof node !== 'object') {
    return false;
  }
  if ((node as { type?: unknown }).type === component) {
    return true;
  }
  const props = node.props ?? {};
  const children = props.children;
  for (const child of childrenListOf(children)) {
    if (containsComponent(child as Node, component)) {
      return true;
    }
  }
  return false;
}

/** First element of this component type (by reference) in the tree, or null. */
export function findElementByComponent(
  node: Node,
  component: unknown
): Record<string, unknown> | null {
  if (node === null || typeof node !== 'object') {
    return null;
  }
  if ((node as { type?: unknown }).type === component) {
    return node.props ?? {};
  }
  const props = node.props ?? {};
  const children = props.children;
  for (const child of childrenListOf(children)) {
    const found = findElementByComponent(child as Node, component);
    if (found) {
      return found;
    }
  }
  return null;
}

/** Every element of this component type (by reference) in the tree, in render order. */
export function collectElementsByComponent(
  node: Node,
  component: unknown
): Record<string, unknown>[] {
  if (node === null || typeof node !== 'object') {
    return [];
  }
  const found = 'type' in node && node.type === component ? [node.props ?? {}] : [];
  const children = node.props?.children;
  for (const child of childrenListOf(children)) {
    found.push(...collectElementsByComponent(child as Node, component));
  }
  return found;
}

export type ElementNode = { type?: unknown; props?: Record<string, unknown> } | null;

/** The first node of `typeName`, so a test can inspect its position in the tree. */
export function findElement(node: Node, typeName: string): ElementNode {
  if (node === null || typeof node !== 'object') {
    return null;
  }
  const typed = node as { type?: unknown; props?: Record<string, unknown> };
  const children = typed.props?.children;
  if (typed.type === typeName) {
    return typed;
  }
  for (const child of childrenListOf(children)) {
    const found = findElement(child as Node, typeName);
    if (found) {
      return found;
    }
  }
  return null;
}
