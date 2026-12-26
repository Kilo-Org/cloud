import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const BUTTON_NAMES = new Set(['button', 'Button']);
const ACCESSIBLE_NAME_ATTRIBUTES = new Set(['aria-label', 'aria-labelledby', 'title']);

function isIconPackage(source: string): boolean {
  return (
    source === 'lucide-react' ||
    source.startsWith('@heroicons/') ||
    source.startsWith('react-icons/')
  );
}

function attributeName(attribute: ESTree.JSXAttribute): string | null {
  return attribute.name.type === 'JSXIdentifier' ? attribute.name.name : null;
}

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
        current = current.expression;
        continue;
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = (current as { readonly expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function isTrueExpression(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  return target.type === 'Literal' && (target.value === true || target.value === 'true');
}

function attributeIsTrue(attribute: ESTree.JSXAttribute): boolean {
  const value = attribute.value;
  if (value === null) return true;
  if (value.type === 'Literal') return value.value === true || value.value === 'true';
  if (value.type !== 'JSXExpressionContainer') return false;
  const expression = value.expression;
  if (expression.type === 'JSXEmptyExpression') return false;
  return isTrueExpression(expression);
}

function isStaticallyNullish(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  return (
    (target.type === 'Literal' && target.value === null) ||
    (target.type === 'Identifier' && target.name === 'undefined')
  );
}

function isStaticallyFalsy(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type === 'Identifier') return target.name === 'undefined';
  if (target.type !== 'Literal') return false;
  return !target.value;
}

function isStaticallyTruthy(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type !== 'Literal') return false;
  return Boolean(target.value);
}

function isRenderedFalsyNumber(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type === 'Identifier') return target.name === 'NaN';
  return target.type === 'Literal' && typeof target.value === 'number' && target.value === 0;
}

function isStaticallyNonNullish(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type === 'Literal') return target.value !== null;
  return target.type === 'TemplateLiteral' || target.type === 'JSXElement';
}

function expressionHasName(expression: ESTree.Expression): boolean {
  const target = unwrapExpression(expression);
  switch (target.type) {
    case 'Literal':
      if (typeof target.value === 'string') return target.value.trim().length > 0;
      return target.value !== null && target.value !== false;
    case 'Identifier':
      return target.name !== 'undefined';
    case 'TemplateLiteral': {
      if (target.expressions.length === 0) {
        const quasi = target.quasis[0];
        return quasi !== undefined && (quasi.value.cooked ?? quasi.value.raw).trim().length > 0;
      }
      if (target.quasis.some(quasi => (quasi.value.cooked ?? quasi.value.raw).trim().length > 0)) {
        return true;
      }
      return target.expressions.every(expression => expressionHasName(expression));
    }
    case 'ConditionalExpression':
      return expressionHasName(target.consequent) && expressionHasName(target.alternate);
    case 'LogicalExpression': {
      const { left, right, operator } = target;
      if (operator === '&&') {
        if (!isStaticallyTruthy(left)) return false;
        return expressionHasName(right);
      }
      if (operator === '||') {
        if (isStaticallyTruthy(left)) return expressionHasName(left);
        if (isStaticallyFalsy(left)) return expressionHasName(right);
        return expressionHasName(left) && expressionHasName(right);
      }
      if (isStaticallyNullish(left)) return expressionHasName(right);
      return expressionHasName(left) && expressionHasName(right);
    }
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last === undefined ? false : expressionHasName(last);
    }
    default:
      // A dynamic value may resolve to a name; do not flag it.
      return true;
  }
}

function attributeHasName(attribute: ESTree.JSXAttribute): boolean {
  const value = attribute.value;
  if (value === null) return false;
  if (value.type === 'Literal') {
    return typeof value.value === 'string' && value.value.trim().length > 0;
  }
  if (value.type !== 'JSXExpressionContainer') return true;
  const expression = value.expression;
  if (expression.type === 'JSXEmptyExpression') return false;
  return expressionHasName(expression);
}

function isIconBindingName(name: ESTree.JSXIdentifier, iconBindings: ReadonlySet<string>): boolean {
  return name.name === 'svg' || iconBindings.has(name.name);
}

function rootObjectName(member: ESTree.JSXMemberExpression): string | null {
  let object: ESTree.JSXMemberExpression['object'] = member.object;
  while (object.type === 'JSXMemberExpression') {
    object = object.object;
  }
  return object.type === 'JSXIdentifier' ? object.name : null;
}

function isIconElementName(
  name: ESTree.JSXElementName,
  iconBindings: ReadonlySet<string>,
  namespaceBindings: ReadonlySet<string>
): boolean {
  if (name.type === 'JSXIdentifier') return isIconBindingName(name, iconBindings);
  if (name.type !== 'JSXMemberExpression') return false;
  const root = rootObjectName(name);
  return root !== null && namespaceBindings.has(root);
}

/**
 * Resolve an expression child that may render text. Returns the number of
 * icons rendered when every possible branch is statically text-free, or null
 * when the expression may render visible text or cannot be resolved.
 */
function classifyChildExpression(
  expression: ESTree.Expression | ESTree.JSXElement,
  iconBindings: ReadonlySet<string>,
  namespaceBindings: ReadonlySet<string>
): number | null {
  if (expression.type === 'JSXElement') {
    return isIconElementName(expression.openingElement.name, iconBindings, namespaceBindings)
      ? 1
      : null;
  }
  const target = unwrapExpression(expression);
  switch (target.type) {
    case 'JSXElement':
      return isIconElementName(target.openingElement.name, iconBindings, namespaceBindings)
        ? 1
        : null;
    case 'Literal':
      if (typeof target.value === 'string') {
        return target.value.trim().length > 0 ? null : 0;
      }
      if (typeof target.value === 'number') return null;
      return 0;
    case 'Identifier':
      return target.name === 'undefined' ? 0 : null;
    case 'TemplateLiteral': {
      if (target.expressions.length > 0) return null;
      const quasi = target.quasis[0];
      return quasi !== undefined && (quasi.value.cooked ?? quasi.value.raw).trim().length > 0
        ? null
        : 0;
    }
    case 'ConditionalExpression': {
      const consequent = classifyChildExpression(
        target.consequent,
        iconBindings,
        namespaceBindings
      );
      const alternate = classifyChildExpression(target.alternate, iconBindings, namespaceBindings);
      if (consequent === null || alternate === null) return null;
      return Math.max(consequent, alternate);
    }
    case 'LogicalExpression': {
      if (target.operator === '&&') {
        if (isRenderedFalsyNumber(target.left)) return null;
        if (isStaticallyFalsy(target.left)) return 0;
        return classifyChildExpression(target.right, iconBindings, namespaceBindings);
      }
      const left = classifyChildExpression(target.left, iconBindings, namespaceBindings);
      if (left === null) return null;
      if (target.operator === '||') {
        if (isStaticallyFalsy(target.left)) {
          return classifyChildExpression(target.right, iconBindings, namespaceBindings);
        }
        if (
          isStaticallyTruthy(target.left) ||
          unwrapExpression(target.left).type === 'JSXElement'
        ) {
          return left;
        }
        const right = classifyChildExpression(target.right, iconBindings, namespaceBindings);
        if (right === null) return null;
        return Math.max(left, right);
      }
      if (isStaticallyNullish(target.left)) {
        return classifyChildExpression(target.right, iconBindings, namespaceBindings);
      }
      if (isStaticallyNonNullish(target.left)) return left;
      const right = classifyChildExpression(target.right, iconBindings, namespaceBindings);
      if (right === null) return null;
      return Math.max(left, right);
    }
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last === undefined
        ? 0
        : classifyChildExpression(last, iconBindings, namespaceBindings);
    }
    default:
      return null;
  }
}

function isIconOnly(
  node: ESTree.JSXElement,
  iconBindings: ReadonlySet<string>,
  namespaceBindings: ReadonlySet<string>
): boolean {
  let iconCount = 0;
  for (const child of node.children) {
    if (child.type === 'JSXText') {
      if (child.value.trim().length > 0) return false;
      continue;
    }
    if (child.type === 'JSXExpressionContainer') {
      if (child.expression.type === 'JSXEmptyExpression') continue;
      const classified = classifyChildExpression(child.expression, iconBindings, namespaceBindings);
      if (classified === null) return false;
      iconCount += classified;
      continue;
    }
    if (child.type === 'JSXElement') {
      if (!isIconElementName(child.openingElement.name, iconBindings, namespaceBindings)) {
        return false;
      }
      iconCount += 1;
      continue;
    }
    // Fragments, spread children, and anything else are not statically known
    // to be icon-only.
    return false;
  }
  return iconCount > 0;
}

function hasEscapingAttribute(
  attributes: readonly (ESTree.JSXAttribute | ESTree.JSXSpreadAttribute)[]
): boolean {
  for (const attribute of attributes) {
    if (attribute.type === 'JSXSpreadAttribute') return true;
    const name = attributeName(attribute);
    if (name === 'asChild' && attributeIsTrue(attribute)) return true;
    if (name === 'aria-hidden' && attributeIsTrue(attribute)) return true;
    if (name !== null && ACCESSIBLE_NAME_ATTRIBUTES.has(name) && attributeHasName(attribute)) {
      return true;
    }
  }
  return false;
}

/**
 * Require icon-only <button> and <Button> elements to carry a non-empty
 * accessible name via aria-label, aria-labelledby, or title.
 */
export const requireAccessibleNameRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow icon-only button elements without a non-empty aria-label, aria-labelledby, or title attribute.',
    },
    messages: {
      requireAccessibleName:
        'Icon-only button has no accessible name. Add a non-empty aria-label, aria-labelledby, or title attribute.',
    },
  },
  createOnce(context) {
    const iconBindings = new Set<string>();
    const namespaceBindings = new Set<string>();

    return {
      Program(program) {
        iconBindings.clear();
        namespaceBindings.clear();
        for (const statement of program.body) {
          if (statement.type !== 'ImportDeclaration') continue;
          const source = statement.source.value;
          if (typeof source !== 'string' || !isIconPackage(source)) continue;
          for (const specifier of statement.specifiers) {
            if (specifier.type === 'ImportNamespaceSpecifier') {
              namespaceBindings.add(specifier.local.name);
            } else if (
              specifier.type === 'ImportDefaultSpecifier' ||
              specifier.type === 'ImportSpecifier'
            ) {
              iconBindings.add(specifier.local.name);
            }
          }
        }
      },
      JSXElement(node) {
        const opening = node.openingElement;
        if (opening.name.type !== 'JSXIdentifier' || !BUTTON_NAMES.has(opening.name.name)) {
          return;
        }
        if (hasEscapingAttribute(opening.attributes)) return;
        if (!isIconOnly(node, iconBindings, namespaceBindings)) return;
        context.report({ node: opening, messageId: 'requireAccessibleName' });
      },
    };
  },
});
