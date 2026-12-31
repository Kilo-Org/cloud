export type Rendered = { kind: string; props: Record<string, unknown> };

/**
 * The Babel `'widget'`-directive layout sources whose inline placeholder
 * literals the guard tests verify. `usesGlyph` marks layouts that also carry
 * the glyph-only logo token.
 */
export const GLANCEABLE_WIDGET_LAYOUTS = [
  { file: 'active-agents-live-activity.tsx', usesGlyph: false },
  { file: 'active-agents-widget.tsx', usesGlyph: true },
  { file: 'session-live-activity.tsx', usesGlyph: false },
] as const;

/** A swift-ui primitive stand-in: the kind tag rides on the function itself. */
export function mockComponent(kind: string) {
  return Object.assign((props: Record<string, unknown>) => ({ kind, props }), { kind });
}

/** A recording swift-ui modifier stub. */
export function mockModifier(name: string) {
  return (args?: unknown) => ({ $type: name, args });
}

export function element(node: unknown): Rendered | null {
  if (node === null || typeof node !== 'object' || !('type' in node) || !('props' in node)) {
    return null;
  }
  const { type, props } = node;
  if (
    typeof type !== 'function' ||
    !('kind' in type) ||
    typeof type.kind !== 'string' ||
    props === null ||
    typeof props !== 'object'
  ) {
    return null;
  }
  return { kind: type.kind, props: props as Record<string, unknown> };
}

function rendered(node: unknown): Rendered | null {
  const asElement = element(node);
  if (asElement !== null) {
    return asElement;
  }
  if (node === null || typeof node !== 'object' || !('kind' in node) || !('props' in node)) {
    return null;
  }
  const { kind, props } = node;
  if (typeof kind !== 'string' || props === null || typeof props !== 'object') {
    return null;
  }
  return { kind, props: props as Record<string, unknown> };
}

export function children(node: Rendered | undefined): Rendered[] {
  const raw = node?.props.children;
  return (Array.isArray(raw) ? raw.flat(Infinity) : [raw])
    .map(child => rendered(child))
    .filter((child): child is Rendered => child !== null);
}

export function collect(node: unknown): Rendered[] {
  const root = rendered(node);
  if (root === null) {
    return Array.isArray(node) ? node.flatMap(item => collect(item)) : [];
  }
  return [root, ...children(root).flatMap(child => collect(child))];
}

export function texts(node: unknown): string[] {
  return collect(node)
    .filter(item => item.kind === 'Text' && typeof item.props.children === 'string')
    .map(item => item.props.children as string);
}
