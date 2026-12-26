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

function isTrueExpression(expression: ESTree.Expression): boolean {
  return expression.type === 'Literal' && expression.value === true;
}

function isTrueStringLiteral(expression: ESTree.Expression): boolean {
  return expression.type === 'Literal' && expression.value === 'true';
}

function attributeIsTrue(attribute: ESTree.JSXAttribute): boolean {
  const value = attribute.value;
  if (value === null) return true;
  if (value.type === 'Literal') return value.value === true || value.value === 'true';
  if (value.type !== 'JSXExpressionContainer') return false;
  const expression = value.expression;
  if (expression.type === 'JSXEmptyExpression') return false;
  return isTrueExpression(expression) || isTrueStringLiteral(expression);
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
  if (expression.type === 'Identifier' && expression.name === 'undefined') return false;
  if (expression.type === 'Literal') {
    if (typeof expression.value === 'string') return expression.value.trim().length > 0;
    return expression.value !== null && expression.value !== false;
  }
  if (expression.type === 'TemplateLiteral' && expression.expressions.length === 0) {
    const quasi = expression.quasis[0];
    return quasi !== undefined && (quasi.value.cooked ?? quasi.value.raw).trim().length > 0;
  }
  // A dynamic value may resolve to a name; do not flag it.
  return true;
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
      // Dynamic expression children may render visible text; do not flag them.
      if (child.expression.type === 'JSXEmptyExpression') continue;
      return false;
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
    if (name === 'asChild') return true;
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
