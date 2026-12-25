import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const SHEET_COMPONENT = 'SessionPageSheet';
const SCROLLABLE_COMPONENTS = new Set(['ScrollView', 'FlashList', 'SessionMessageList']);
const SAFE_AREA_HOOK = 'useSafeAreaInsets';
const DETAIL_BOTTOM_PADDING_HOOK = 'useDetailScreenBottomPadding';
const NON_AST_KEYS = new Set([
  'parent',
  'loc',
  'range',
  'tokens',
  'comments',
  'leadingComments',
  'trailingComments',
]);

type SafeValues = {
  readonly insetsNames: Set<string>;
  readonly safeBottomNames: Set<string>;
  readonly styleBindings: Map<string, ESTree.Expression[]>;
};

type SheetState = {
  hasScrollable: boolean;
  hasBottomInset: boolean;
};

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

function memberPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed) {
    return node.property.type === 'Identifier' ? node.property.name : null;
  }
  return node.property.type === 'Literal' && typeof node.property.value === 'string'
    ? node.property.value
    : null;
}

function calleeName(callee: ESTree.Expression): string | null {
  const target = unwrapExpression(callee);
  if (target.type === 'Identifier') {
    return target.name;
  }
  if (target.type === 'MemberExpression') {
    return memberPropertyName(target);
  }
  return null;
}

function isHookCall(node: ESTree.Expression, hookName: string): boolean {
  const target = unwrapExpression(node);
  return target.type === 'CallExpression' && calleeName(target.callee) === hookName;
}

function isMathBoundCall(node: ESTree.CallExpression): boolean {
  const callee = unwrapExpression(node.callee);
  if (callee.type !== 'MemberExpression') {
    return false;
  }
  const method = memberPropertyName(callee);
  if (method !== 'max' && method !== 'min') {
    return false;
  }
  const object = unwrapExpression(callee.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'Math';
}

function isSafeBottomExpression(node: ESTree.Expression, values: SafeValues): boolean {
  const target = unwrapExpression(node);
  switch (target.type) {
    case 'Identifier':
      return values.safeBottomNames.has(target.name);
    case 'MemberExpression': {
      if (memberPropertyName(target) !== 'bottom') {
        return false;
      }
      const object = unwrapExpression(target.object as ESTree.Expression);
      if (object.type === 'Identifier') {
        return values.insetsNames.has(object.name);
      }
      return isHookCall(object, SAFE_AREA_HOOK);
    }
    case 'CallExpression': {
      if (isHookCall(target, DETAIL_BOTTOM_PADDING_HOOK)) {
        return true;
      }
      return (
        isMathBoundCall(target) &&
        target.arguments.some(argument => {
          if (argument.type === 'SpreadElement') {
            return isSafeBottomExpression(argument.argument, values);
          }
          return isSafeBottomExpression(argument, values);
        })
      );
    }
    case 'BinaryExpression':
      return (
        isSafeBottomExpression(target.left, values) || isSafeBottomExpression(target.right, values)
      );
    case 'LogicalExpression':
      return (
        isSafeBottomExpression(target.left, values) || isSafeBottomExpression(target.right, values)
      );
    case 'ConditionalExpression':
      return (
        isSafeBottomExpression(target.consequent, values) ||
        isSafeBottomExpression(target.alternate, values)
      );
    case 'UnaryExpression':
      return isSafeBottomExpression(target.argument, values);
    default:
      return false;
  }
}

function patternIdentifiers(pattern: ESTree.Pattern): string[] {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name];
    case 'AssignmentPattern':
      return patternIdentifiers(pattern.left);
    case 'RestElement':
      return patternIdentifiers(pattern.argument);
    case 'ObjectPattern':
      return pattern.properties.flatMap(property =>
        property.type === 'RestElement'
          ? patternIdentifiers(property.argument)
          : patternIdentifiers(property.value)
      );
    case 'ArrayPattern':
      return pattern.elements.flatMap(element =>
        element === null ? [] : patternIdentifiers(element)
      );
    default:
      return [];
  }
}

function bindBottomFromObjectPattern(pattern: ESTree.ObjectPattern, values: SafeValues): boolean {
  let added = false;
  for (const property of pattern.properties) {
    if (property.type !== 'Property' || property.computed) {
      continue;
    }
    const key =
      property.key.type === 'Identifier'
        ? property.key.name
        : property.key.type === 'Literal'
          ? String(property.key.value)
          : null;
    if (key !== 'bottom') {
      continue;
    }
    for (const name of patternIdentifiers(property.value)) {
      if (!values.safeBottomNames.has(name)) {
        values.safeBottomNames.add(name);
        added = true;
      }
    }
  }
  return added;
}

function addSafeName(values: SafeValues, name: string): boolean {
  if (values.safeBottomNames.has(name)) {
    return false;
  }
  values.safeBottomNames.add(name);
  return true;
}

function addInsetsName(values: SafeValues, name: string): boolean {
  if (values.insetsNames.has(name)) {
    return false;
  }
  values.insetsNames.add(name);
  return true;
}

function collectSafeValues(declarators: readonly ESTree.VariableDeclarator[]): SafeValues {
  const values: SafeValues = {
    insetsNames: new Set(),
    safeBottomNames: new Set(),
    styleBindings: new Map(),
  };

  for (const declarator of declarators) {
    if (declarator.id.type === 'Identifier' && declarator.init !== null) {
      const list = values.styleBindings.get(declarator.id.name) ?? [];
      list.push(declarator.init);
      values.styleBindings.set(declarator.id.name, list);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const declarator of declarators) {
      const init = declarator.init;
      if (init === null) {
        continue;
      }
      if (declarator.id.type === 'Identifier') {
        const name = declarator.id.name;
        if (isHookCall(init, SAFE_AREA_HOOK)) {
          changed = addInsetsName(values, name) || changed;
          continue;
        }
        if (isHookCall(init, DETAIL_BOTTOM_PADDING_HOOK)) {
          changed = addSafeName(values, name) || changed;
          continue;
        }
        if (isSafeBottomExpression(init, values)) {
          changed = addSafeName(values, name) || changed;
        }
        continue;
      }
      if (declarator.id.type === 'ObjectPattern') {
        const target = unwrapExpression(init);
        const fromSafeAreaHook = isHookCall(target, SAFE_AREA_HOOK);
        const fromInsetsObject =
          target.type === 'Identifier' && values.insetsNames.has(target.name);
        if (fromSafeAreaHook || fromInsetsObject) {
          changed = bindBottomFromObjectPattern(declarator.id, values) || changed;
        }
      }
    }
  }

  return values;
}

function hasSafeStyleKey(
  node: ESTree.Expression,
  keys: readonly string[],
  values: SafeValues,
  visited: Set<string> = new Set()
): boolean {
  const target = unwrapExpression(node);
  switch (target.type) {
    case 'ObjectExpression':
      return target.properties.some(property => {
        if (property.type === 'SpreadElement') {
          return hasSafeStyleKey(property.argument, keys, values, visited);
        }
        if (property.type !== 'Property') {
          return false;
        }
        const key =
          !property.computed && property.key.type === 'Identifier'
            ? property.key.name
            : property.key.type === 'Literal'
              ? String(property.key.value)
              : null;
        if (key === null || !keys.includes(key)) {
          return false;
        }
        const propertyValue =
          property.value.type === 'AssignmentPattern' ? property.value.right : property.value;
        return isSafeBottomExpression(propertyValue as ESTree.Expression, values);
      });
    case 'ArrayExpression':
      return target.elements.some(
        element =>
          element !== null &&
          element.type !== 'SpreadElement' &&
          hasSafeStyleKey(element, keys, values, visited)
      );
    case 'Identifier': {
      if (visited.has(target.name)) {
        return false;
      }
      visited.add(target.name);
      const bindings = values.styleBindings.get(target.name) ?? [];
      return bindings.some(init => hasSafeStyleKey(init, keys, values, visited));
    }
    case 'ConditionalExpression':
      return (
        hasSafeStyleKey(target.consequent, keys, values, visited) ||
        hasSafeStyleKey(target.alternate, keys, values, visited)
      );
    case 'LogicalExpression':
      return (
        hasSafeStyleKey(target.left, keys, values, visited) ||
        hasSafeStyleKey(target.right, keys, values, visited)
      );
    default:
      return false;
  }
}

function jsxElementName(opening: ESTree.JSXOpeningElement): string | null {
  const { name } = opening;
  if (name.type === 'JSXIdentifier') {
    return name.name;
  }
  if (name.type === 'JSXMemberExpression') {
    let current: ESTree.JSXMemberExpression | ESTree.JSXIdentifier = name;
    while (current.type === 'JSXMemberExpression') {
      current = current.property;
    }
    return current.name;
  }
  return null;
}

function isSessionPageSheet(node: ESTree.JSXElement): boolean {
  return jsxElementName(node.openingElement) === SHEET_COMPONENT;
}

function attributeExpression(attribute: ESTree.JSXAttribute): ESTree.Expression | null {
  if (attribute.value === null) {
    return null;
  }
  if (attribute.value.type === 'JSXExpressionContainer') {
    return attribute.value.expression.type === 'JSXEmptyExpression'
      ? null
      : attribute.value.expression;
  }
  return null;
}

function findAttribute(
  opening: ESTree.JSXOpeningElement,
  name: string
): ESTree.JSXAttribute | undefined {
  return opening.attributes.find(
    (attribute): attribute is ESTree.JSXAttribute =>
      attribute.type === 'JSXAttribute' &&
      attribute.name.type === 'JSXIdentifier' &&
      attribute.name.name === name
  );
}

function inspectInsetAttributes(
  opening: ESTree.JSXOpeningElement,
  name: string | null,
  values: SafeValues,
  state: SheetState
): void {
  if (state.hasBottomInset) {
    return;
  }
  if (name !== null && SCROLLABLE_COMPONENTS.has(name)) {
    const contentContainerStyle = findAttribute(opening, 'contentContainerStyle');
    const styleExpression =
      contentContainerStyle === undefined ? null : attributeExpression(contentContainerStyle);
    if (styleExpression !== null && hasSafeStyleKey(styleExpression, ['paddingBottom'], values)) {
      state.hasBottomInset = true;
      return;
    }
  }
  if (name === 'FlashList' || name === 'SessionMessageList') {
    const contentBottomInset = findAttribute(opening, 'contentBottomInset');
    const insetExpression =
      contentBottomInset === undefined ? null : attributeExpression(contentBottomInset);
    if (insetExpression !== null && isSafeBottomExpression(insetExpression, values)) {
      state.hasBottomInset = true;
    }
  }
}

function inspectSpacerView(
  opening: ESTree.JSXOpeningElement,
  name: string | null,
  values: SafeValues,
  state: SheetState
): void {
  if (state.hasBottomInset || name !== 'View') {
    return;
  }
  const style = findAttribute(opening, 'style');
  const styleExpression = style === undefined ? null : attributeExpression(style);
  if (
    styleExpression !== null &&
    hasSafeStyleKey(styleExpression, ['height', 'paddingBottom'], values)
  ) {
    state.hasBottomInset = true;
  }
}

function scanSheetExpression(node: unknown, values: SafeValues, state: SheetState): void {
  if (node === null || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      scanSheetExpression(item, values, state);
    }
    return;
  }
  const candidate = node as Partial<ESTree.Node> & Record<string, unknown>;
  if (typeof candidate.type !== 'string') {
    return;
  }
  const current = candidate as ESTree.Node;
  if (current.type === 'ArrowFunctionExpression' || current.type === 'FunctionExpression') {
    return;
  }
  if (current.type === 'JSXElement') {
    scanSheetNode(current, values, state);
    return;
  }
  if (current.type === 'JSXFragment') {
    for (const child of current.children) {
      scanSheetNode(child, values, state);
    }
    return;
  }
  if (current.type === 'JSXExpressionContainer') {
    if (current.expression.type !== 'JSXEmptyExpression') {
      scanSheetExpression(current.expression, values, state);
    }
    return;
  }
  for (const key of Object.keys(candidate)) {
    if (NON_AST_KEYS.has(key)) {
      continue;
    }
    scanSheetExpression(candidate[key], values, state);
  }
}

function scanSheetNode(node: ESTree.Node, values: SafeValues, state: SheetState): void {
  if (node.type === 'JSXElement') {
    if (isSessionPageSheet(node)) {
      return;
    }
    const name = jsxElementName(node.openingElement);
    if (name !== null && SCROLLABLE_COMPONENTS.has(name)) {
      state.hasScrollable = true;
    }
    inspectInsetAttributes(node.openingElement, name, values, state);
    inspectSpacerView(node.openingElement, name, values, state);
    for (const child of node.children) {
      scanSheetNode(child, values, state);
    }
    return;
  }
  if (node.type === 'JSXFragment') {
    for (const child of node.children) {
      scanSheetNode(child, values, state);
    }
    return;
  }
  if (node.type === 'JSXExpressionContainer') {
    if (node.expression.type !== 'JSXEmptyExpression') {
      scanSheetExpression(node.expression, values, state);
    }
    return;
  }
  if (
    node.type === 'JSXText' ||
    node.type === 'JSXClosingElement' ||
    node.type === 'JSXOpeningElement'
  ) {
    return;
  }
  scanSheetExpression(node, values, state);
}

function walkAst(value: unknown, visit: (node: ESTree.Node) => boolean | void): void {
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      walkAst(item, visit);
    }
    return;
  }
  const candidate = value as Partial<ESTree.Node> & Record<string, unknown>;
  if (typeof candidate.type !== 'string') {
    return;
  }
  const node = candidate as ESTree.Node;
  if (visit(node) === false) {
    return;
  }
  for (const key of Object.keys(candidate)) {
    if (NON_AST_KEYS.has(key)) {
      continue;
    }
    walkAst(candidate[key], visit);
  }
}

/**
 * Require a bottom safe-area inset on every full-window SessionPageSheet that
 * owns a scrollable child (ScrollView, FlashList, or SessionMessageList).
 *
 * A safe inset comes from useSafeAreaInsets().bottom or
 * useDetailScreenBottomPadding() (including Math.max(padding, 16) derived
 * values) and must clear the bottom edge as a spacer View's height or
 * paddingBottom, a scroll view's contentContainerStyle.paddingBottom, or a
 * list's contentBottomInset. Fixed spacing does not satisfy it.
 */
export const requireBottomInsetRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description: 'Require bottom safe-area clearance on scrollable SessionPageSheet surfaces.',
    },
    messages: {
      missingBottomInset:
        'Add a bottom safe-area spacer (useSafeAreaInsets().bottom or useDetailScreenBottomPadding()) to this scrollable SessionPageSheet so its last content clears the home indicator and navigation bar.',
    },
  },
  createOnce(context) {
    return {
      Program(program) {
        const declarators: ESTree.VariableDeclarator[] = [];
        walkAst(program, node => {
          if (node.type === 'VariableDeclarator' && node.init !== null) {
            declarators.push(node);
          }
        });
        const values = collectSafeValues(declarators);

        walkAst(program, node => {
          if (node.type !== 'JSXElement' || !isSessionPageSheet(node)) {
            return;
          }
          const state: SheetState = { hasScrollable: false, hasBottomInset: false };
          for (const child of node.children) {
            scanSheetNode(child, values, state);
          }
          if (state.hasScrollable && !state.hasBottomInset) {
            context.report({
              node: node.openingElement,
              messageId: 'missingBottomInset',
            });
          }
        });
      },
    };
  },
});
