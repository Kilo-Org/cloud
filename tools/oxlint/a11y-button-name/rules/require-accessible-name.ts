import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

type AnyNode = {
  readonly type: string;
  readonly [key: string]: unknown;
};

type AttributeValue =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'dynamic' }
  | { readonly kind: 'other' };

const BUTTON_ELEMENT_NAMES = new Set(['button', 'Button']);
const NAME_ATTRIBUTE_NAMES = new Set(['aria-label', 'aria-labelledby']);

function isNode(value: unknown): value is AnyNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

function unwrap(expression: AnyNode): AnyNode {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
        if (!isNode(current.expression)) return current;
        current = current.expression;
        continue;
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        if (!isNode(current.expression)) return current;
        current = current.expression;
        continue;
      default:
        return current;
    }
  }
}

function staticTemplateLiteralValue(expression: AnyNode): string | null {
  const expressions = expression.expressions;
  if (!Array.isArray(expressions) || expressions.length > 0) return null;
  const quasis = expression.quasis;
  if (!Array.isArray(quasis)) return null;
  let value = '';
  for (const quasi of quasis) {
    if (!isNode(quasi)) return null;
    const quasiValue = quasi.value;
    if (typeof quasiValue !== 'object' || quasiValue === null) return null;
    const { cooked, raw } = quasiValue as { readonly cooked?: unknown; readonly raw?: unknown };
    if (typeof cooked === 'string') value += cooked;
    else if (typeof raw === 'string') value += raw;
    else return null;
  }
  return value;
}

function isUndefinedExpression(expression: AnyNode): boolean {
  if (expression.type === 'Identifier') return expression.name === 'undefined';
  return expression.type === 'UnaryExpression' && expression.operator === 'void';
}

function attributeName(attribute: AnyNode): string | null {
  const name = attribute.name;
  if (!isNode(name)) return null;
  if (name.type === 'JSXIdentifier' && typeof name.name === 'string') return name.name;
  if (name.type === 'JSXNamespacedName') {
    const namespace = name.namespace;
    const local = name.name;
    if (
      isNode(namespace) &&
      typeof namespace.name === 'string' &&
      isNode(local) &&
      typeof local.name === 'string'
    ) {
      return `${namespace.name}:${local.name}`;
    }
  }
  return null;
}

function attributeValue(attribute: AnyNode): AttributeValue {
  const value = attribute.value;
  if (value === null || value === undefined) return { kind: 'other' };
  if (!isNode(value)) return { kind: 'other' };
  if (value.type === 'Literal') {
    return typeof value.value === 'string'
      ? { kind: 'string', value: value.value }
      : { kind: 'other' };
  }
  if (value.type !== 'JSXExpressionContainer') return { kind: 'dynamic' };
  const rawExpression = value.expression;
  if (!isNode(rawExpression) || rawExpression.type === 'JSXEmptyExpression') {
    return { kind: 'other' };
  }
  const expression = unwrap(rawExpression);
  if (expression.type === 'Literal') {
    return typeof expression.value === 'string'
      ? { kind: 'string', value: expression.value }
      : { kind: 'other' };
  }
  if (expression.type === 'TemplateLiteral') {
    const value = staticTemplateLiteralValue(expression);
    return value === null ? { kind: 'dynamic' } : { kind: 'string', value };
  }
  if (isUndefinedExpression(expression)) return { kind: 'other' };
  return { kind: 'dynamic' };
}

function isAriaHiddenTrue(attribute: AnyNode): boolean {
  if (attribute.type !== 'JSXAttribute' || attributeName(attribute) !== 'aria-hidden') return false;
  const rawValue = attribute.value;
  if (rawValue === null || rawValue === undefined) return true;
  if (!isNode(rawValue)) return false;
  if (rawValue.type === 'Literal') return rawValue.value === 'true' || rawValue.value === true;
  if (rawValue.type !== 'JSXExpressionContainer') return false;
  const rawExpression = rawValue.expression;
  if (!isNode(rawExpression)) return false;
  const expression = unwrap(rawExpression);
  if (expression.type === 'TemplateLiteral') {
    return staticTemplateLiteralValue(expression) === 'true';
  }
  if (expression.type !== 'Literal') return false;
  return expression.value === 'true' || expression.value === true;
}

function openingElement(element: AnyNode): AnyNode | null {
  const opening = element.openingElement;
  return isNode(opening) ? opening : null;
}

function openingAttributes(element: AnyNode): AnyNode[] {
  const opening = openingElement(element);
  if (opening === null) return [];
  const attributes = opening.attributes;
  return Array.isArray(attributes) ? attributes.filter(isNode) : [];
}

function hasAttributeValue(attributes: readonly AnyNode[], names: ReadonlySet<string>): boolean {
  return attributes.some(attribute => {
    if (attribute.type !== 'JSXAttribute') return false;
    const name = attributeName(attribute);
    if (name === null || !names.has(name)) return false;
    const value = attributeValue(attribute);
    if (value.kind === 'dynamic') return true;
    return value.kind === 'string' && value.value.trim().length > 0;
  });
}

function hasNamedAttribute(attributes: readonly AnyNode[], names: ReadonlySet<string>): boolean {
  return attributes.some(attribute => {
    if (attribute.type !== 'JSXAttribute') return false;
    const name = attributeName(attribute);
    return name !== null && names.has(name);
  });
}

function elementTagName(element: AnyNode): string | null {
  const opening = openingElement(element);
  if (opening === null) return null;
  const name = opening.name;
  if (!isNode(name) || name.type !== 'JSXIdentifier' || typeof name.name !== 'string') {
    return null;
  }
  return name.name;
}

function childrenProvideName(children: unknown): boolean {
  if (!Array.isArray(children)) return false;
  return children.some(childProvidesName);
}

function childProvidesName(child: unknown): boolean {
  if (!isNode(child)) return false;
  switch (child.type) {
    case 'JSXText':
      return typeof child.value === 'string' && child.value.trim().length > 0;
    case 'JSXExpressionContainer': {
      const rawExpression = child.expression;
      if (!isNode(rawExpression) || rawExpression.type === 'JSXEmptyExpression') return false;
      const expression = unwrap(rawExpression);
      if (isUndefinedExpression(expression)) return false;
      if (expression.type === 'TemplateLiteral') {
        const value = staticTemplateLiteralValue(expression);
        return value === null || value.trim().length > 0;
      }
      if (expression.type === 'Literal') {
        if (typeof expression.value === 'string') {
          return expression.value.trim().length > 0;
        }
        if (expression.value === null || typeof expression.value === 'boolean') return false;
        return true;
      }
      return true;
    }
    case 'JSXSpreadChild':
      return true;
    case 'JSXElement':
      return elementProvidesName(child);
    case 'JSXFragment':
      return childrenProvideName(child.children);
    default:
      return false;
  }
}

function elementProvidesName(element: AnyNode): boolean {
  const attributes = openingAttributes(element);
  if (attributes.some(isAriaHiddenTrue)) return false;
  if (hasAttributeValue(attributes, NAME_ATTRIBUTE_NAMES)) return true;
  if (attributes.some(attribute => attribute.type === 'JSXSpreadAttribute')) return true;

  const tagName = elementTagName(element)?.toLowerCase() ?? null;
  if (tagName === 'img') {
    const alt = attributes.find(
      attribute => attribute.type === 'JSXAttribute' && attributeName(attribute) === 'alt'
    );
    if (alt === undefined) return false;
    const value = attributeValue(alt);
    if (value.kind === 'dynamic') return true;
    return value.kind === 'string' && value.value.trim().length > 0;
  }

  return childrenProvideName(element.children);
}

/**
 * Require `<button>` and `<Button>` JSX elements that render only icon or
 * visual children to expose an accessible name through `aria-label`,
 * `aria-labelledby`, visible or `sr-only` text, a dynamic child, or a
 * non-empty image `alt`. A `title` attribute alone is not an accessible name.
 */
export const requireAccessibleNameRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require icon-only <button> and <Button> elements to provide an accessible name (aria-label, aria-labelledby, text, sr-only text, or non-empty img alt).',
    },
    messages: {
      requireAccessibleName:
        'Icon-only buttons must provide an accessible name via aria-label, aria-labelledby, visible text, sr-only text, or a non-empty img alt; a title attribute alone is insufficient.',
    },
  },
  createOnce(context) {
    return {
      JSXElement(node) {
        const element = node as unknown as AnyNode;
        const opening = openingElement(element);
        if (opening === null) return;
        const tagName = elementTagName(element);
        if (tagName === null || !BUTTON_ELEMENT_NAMES.has(tagName)) return;

        const attributes = openingAttributes(element);
        if (attributes.some(attribute => attribute.type === 'JSXSpreadAttribute')) return;
        if (hasNamedAttribute(attributes, new Set(['asChild', 'dangerouslySetInnerHTML']))) {
          return;
        }
        if (attributes.some(isAriaHiddenTrue)) return;
        if (hasAttributeValue(attributes, NAME_ATTRIBUTE_NAMES)) return;
        if (childrenProvideName(element.children)) return;

        context.report({
          node: opening as unknown as ESTree.Node,
          messageId: 'requireAccessibleName',
        });
      },
    };
  },
});
