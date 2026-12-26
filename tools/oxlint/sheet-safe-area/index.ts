import { defineRule, eslintCompatPlugin } from '@oxlint/plugins';
import type { ESTree, SourceCode, Variable } from '@oxlint/plugins';

const FULL_WINDOW_SNAP_POINT = '100%';
const SAFE_AREA_HOOKS = new Set(['useSafeAreaInsets', 'useScreenInsets']);
const DETAIL_BOTTOM_PADDING_HOOKS = new Set(['useDetailScreenBottomPadding']);
const SHEET_COMPONENTS = new Set(['Sheet', 'SessionPageSheet']);
const SCROLLABLE_COMPONENTS = new Set([
  'FlashList',
  'FlatList',
  'ScrollView',
  'SectionList',
  'SheetScrollView',
  'VirtualizedList',
]);

type AnyNode = {
  readonly type: string;
  readonly parent?: unknown;
  readonly [key: string]: unknown;
};

function isAstNode(value: unknown): value is AnyNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly type?: unknown }).type === 'string'
  );
}

function forEachChild(node: AnyNode, callback: (child: AnyNode) => void): void {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) callback(item);
      }
      continue;
    }
    if (isAstNode(value)) callback(value);
  }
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

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function resolveStaticStringArray(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  seen: ReadonlySet<string> = new Set()
): string[] | null {
  const target = unwrapExpression(expression);
  if (target.type === 'ArrayExpression') {
    const values: string[] = [];
    for (const element of target.elements) {
      if (element === null || element.type === 'SpreadElement') return null;
      const item = unwrapExpression(element);
      if (item.type !== 'Literal' || typeof item.value !== 'string') return null;
      values.push(item.value);
    }
    return values;
  }
  if (target.type !== 'Identifier') return null;
  if (seen.has(target.name)) return null;
  const nextSeen = new Set(seen);
  nextSeen.add(target.name);
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null) return null;
  for (const definition of variable.defs) {
    const declarator = definition.node;
    if (declarator.type !== 'VariableDeclarator') continue;
    if (declarator.id.type !== 'Identifier') continue;
    if (declarator.init === null) continue;
    const resolved = resolveStaticStringArray(declarator.init, sourceCode, nextSeen);
    if (resolved !== null) return resolved;
  }
  return null;
}

function jsxElementName(element: AnyNode): string | null {
  const opening = element.openingElement;
  if (!isAstNode(opening)) return null;
  const name = opening.name;
  if (!isAstNode(name)) return null;
  return name.type === 'JSXIdentifier' && typeof name.name === 'string' ? name.name : null;
}

function jsxAttributeName(attribute: AnyNode): string | null {
  const name = attribute.name;
  if (!isAstNode(name)) return null;
  return name.type === 'JSXIdentifier' && typeof name.name === 'string' ? name.name : null;
}

function isFullWindowSheet(element: AnyNode, sourceCode: SourceCode): boolean {
  const name = jsxElementName(element);
  if (name === 'SessionPageSheet') return true;
  if (name !== 'Sheet') return false;
  const opening = element.openingElement;
  if (!isAstNode(opening) || !Array.isArray(opening.attributes)) return false;
  for (const attribute of opening.attributes) {
    if (!isAstNode(attribute) || attribute.type !== 'JSXAttribute') continue;
    if (jsxAttributeName(attribute) !== 'snapPoints') continue;
    const value = attribute.value;
    if (!isAstNode(value) || value.type !== 'JSXExpressionContainer') return false;
    const expression = value.expression;
    if (!isAstNode(expression)) return false;
    const snapPoints = resolveStaticStringArray(
      expression as unknown as ESTree.Expression,
      sourceCode
    );
    return (
      snapPoints !== null && snapPoints.length === 1 && snapPoints[0] === FULL_WINDOW_SNAP_POINT
    );
  }
  return false;
}

function scrollablesInSheet(sheet: AnyNode): AnyNode[] {
  const scrollables: AnyNode[] = [];
  const walk = (node: AnyNode): void => {
    if (node.type === 'JSXElement') {
      const name = jsxElementName(node);
      if (name !== null && SHEET_COMPONENTS.has(name)) return;
      if (name !== null && SCROLLABLE_COMPONENTS.has(name)) {
        const opening = node.openingElement;
        if (isAstNode(opening)) scrollables.push(opening);
      }
    }
    forEachChild(node, walk);
  };
  const children = sheet.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      if (isAstNode(child)) walk(child);
    }
  }
  return scrollables;
}

function isFunctionNode(node: AnyNode): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function componentName(fn: AnyNode): string | null {
  const id = fn.id;
  if (isAstNode(id) && id.type === 'Identifier' && typeof id.name === 'string') return id.name;
  const parent = fn.parent;
  if (!isAstNode(parent)) return null;
  if (
    parent.type === 'VariableDeclarator' &&
    isAstNode(parent.id) &&
    parent.id.type === 'Identifier' &&
    typeof parent.id.name === 'string'
  ) {
    return parent.id.name;
  }
  if (parent.type === 'Property' && isAstNode(parent.key)) {
    const key = parent.key;
    if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  }
  return null;
}

function findEnclosingComponent(node: AnyNode): AnyNode | null {
  let current = isAstNode(node.parent) ? node.parent : null;
  let fallback: AnyNode | null = null;
  while (current !== null) {
    if (isFunctionNode(current)) {
      fallback ??= current;
      const name = componentName(current);
      if (name !== null && /^[A-Z]/u.test(name)) return current;
    }
    current = isAstNode(current.parent) ? current.parent : null;
  }
  return fallback;
}

function calleeName(call: AnyNode): string | null {
  const callee = call.callee;
  if (!isAstNode(callee)) return null;
  if (callee.type === 'Identifier' && typeof callee.name === 'string') return callee.name;
  return null;
}

function propertyName(member: AnyNode): string | null {
  const property = member.property;
  if (!isAstNode(property)) return null;
  if (member.computed === true) {
    return property.type === 'Literal' && typeof property.value === 'string'
      ? property.value
      : null;
  }
  return property.type === 'Identifier' && typeof property.name === 'string' ? property.name : null;
}

function isBottomMemberOf(node: AnyNode, insetVariables: ReadonlySet<string>): boolean {
  if (node.type !== 'MemberExpression' || propertyName(node) !== 'bottom') return false;
  const object = node.object;
  return (
    isAstNode(object) &&
    object.type === 'Identifier' &&
    typeof object.name === 'string' &&
    insetVariables.has(object.name)
  );
}

function isBottomOfSafeAreaHook(node: AnyNode): boolean {
  if (node.type !== 'MemberExpression' || propertyName(node) !== 'bottom') return false;
  const object = node.object;
  if (!isAstNode(object) || object.type !== 'CallExpression') return false;
  const name = calleeName(object);
  return name !== null && SAFE_AREA_HOOKS.has(name);
}

function objectPatternHasBottom(pattern: AnyNode): boolean {
  if (pattern.type !== 'ObjectPattern' || !Array.isArray(pattern.properties)) return false;
  return pattern.properties.some(property => {
    if (!isAstNode(property) || property.type !== 'Property') return false;
    const key = property.key;
    if (!isAstNode(key)) return false;
    return (
      (key.type === 'Identifier' && key.name === 'bottom') ||
      (key.type === 'Literal' && key.value === 'bottom')
    );
  });
}

function hasBottomSafeAreaHandling(component: AnyNode): boolean {
  const insetVariables = new Set<string>();
  let handled = false;

  const visitTopLevel = (node: AnyNode): void => {
    if (handled) return;
    if (node !== component && isFunctionNode(node)) return;

    if (node.type === 'VariableDeclarator') {
      const init = node.init;
      const id = node.id;
      if (isAstNode(init) && isAstNode(id)) {
        if (init.type === 'CallExpression') {
          const name = calleeName(init);
          if (name !== null && DETAIL_BOTTOM_PADDING_HOOKS.has(name)) {
            handled = true;
          } else if (name !== null && SAFE_AREA_HOOKS.has(name)) {
            if (id.type === 'Identifier' && typeof id.name === 'string') {
              insetVariables.add(id.name);
            } else if (objectPatternHasBottom(id)) {
              handled = true;
            }
          }
        } else if (
          init.type === 'Identifier' &&
          typeof init.name === 'string' &&
          insetVariables.has(init.name) &&
          objectPatternHasBottom(id)
        ) {
          handled = true;
        }
      }
    }

    if (node.type === 'CallExpression') {
      const name = calleeName(node);
      if (name !== null && DETAIL_BOTTOM_PADDING_HOOKS.has(name)) {
        handled = true;
      }
    }

    if (
      node.type === 'MemberExpression' &&
      (isBottomMemberOf(node, insetVariables) || isBottomOfSafeAreaHook(node))
    ) {
      handled = true;
    }

    forEachChild(node, visitTopLevel);
  };

  visitTopLevel(component);
  if (handled) return true;
  if (insetVariables.size === 0) return false;

  let foundBottomAccess = false;
  const visitAll = (node: AnyNode): void => {
    if (foundBottomAccess) return;
    if (isBottomMemberOf(node, insetVariables)) {
      foundBottomAccess = true;
      return;
    }
    forEachChild(node, visitAll);
  };
  visitAll(component);
  return foundBottomAccess;
}

export const requireBottomInsetRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require scrollable full-window sheets to clear the bottom safe-area inset in their component.',
    },
    messages: {
      missingBottomInset:
        'This scrollable full-window sheet does not clear the bottom safe-area inset. Use useSafeAreaInsets().bottom, useScreenInsets().bottom, or useDetailScreenBottomPadding() in the sheet component and render a trailing spacer or content bottom padding.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        const opening = node as unknown as AnyNode;
        const element = isAstNode(opening.parent) ? opening.parent : null;
        if (element === null || element.type !== 'JSXElement') return;
        if (!isFullWindowSheet(element, context.sourceCode)) return;
        const scrollables = scrollablesInSheet(element);
        if (scrollables.length === 0) return;
        const component = findEnclosingComponent(element);
        if (component === null) return;
        if (hasBottomSafeAreaHandling(component)) return;
        for (const scrollable of scrollables) {
          context.report({
            node: scrollable as unknown as ESTree.Node,
            messageId: 'missingBottomInset',
          });
        }
      },
    };
  },
});

const sheetSafeAreaPlugin = eslintCompatPlugin({
  meta: { name: 'sheet-safe-area' },
  rules: {
    'require-bottom-inset': requireBottomInsetRule,
  },
});

export default sheetSafeAreaPlugin;
