import { defineRule, eslintCompatPlugin } from '@oxlint/plugins';
import type { ESTree, SourceCode, Variable } from '@oxlint/plugins';

const FULL_WINDOW_SNAP_POINT = '100%';
const ARITHMETIC_BINARY_OPERATORS = new Set(['+', '-', '*', '/', '%', '**']);
const RENDER_ARRAY_METHODS = new Set(['flatMap', 'map']);
const SAFE_AREA_HOOKS = new Set(['useSafeAreaInsets', 'useScreenInsets']);
const DETAIL_BOTTOM_PADDING_HOOKS = new Set(['useDetailScreenBottomPadding']);
const SHEET_COMPONENTS = new Set(['Sheet', 'SessionPageSheet']);
const NON_LAYOUT_ATTRIBUTE_NAMES = new Set([
  'hitSlop',
  'id',
  'key',
  'nativeID',
  'ref',
  'role',
  'testID',
]);
const NON_LAYOUT_ATTRIBUTE_PREFIXES = ['accessibility', 'aria-', 'importantForAccessibility'];
const LAYOUT_NAME_PATTERN =
  /(?:style|inset|bottom|padding|margin|height|spacer|clearance|footer|header|content|children|render)/i;
const SCROLLABLE_COMPONENTS = new Set([
  'FlashList',
  'FlatList',
  'ScrollView',
  'SectionList',
  'SheetScrollView',
  'VirtualizedList',
]);
const FUNCTION_WRAPPER_NAMES = new Set(['forwardRef', 'memo', 'useCallback']);

type AnyNode = {
  readonly type: string;
  readonly parent?: unknown;
  readonly [key: string]: unknown;
};

type BottomBindingKind = 'insets' | 'bottom' | null;

type AnalysisContext = {
  readonly sourceCode: SourceCode;
  readonly scrollables: AnyNode[];
  readonly scrollableSet: Set<AnyNode>;
  visited: Map<AnyNode, number>;
  readonly visitingFunctions: Set<AnyNode>;
  readonly bindingKinds: Map<Variable, BottomBindingKind>;
  readonly bindingsInProgress: Set<Variable>;
  readonly parameterArguments: Map<Variable, AnyNode>;
  handled: boolean;
};

const VISITED = 4;
const VISITED_LAYOUT = 1;
const VISITED_CLEARANCE = 2;

function beginVisit(
  context: AnalysisContext,
  node: AnyNode,
  layout: boolean,
  clearance: boolean
): boolean {
  const previous = context.visited.get(node) ?? 0;
  const next =
    previous | VISITED | (layout ? VISITED_LAYOUT : 0) | (clearance ? VISITED_CLEARANCE : 0);
  if (next === previous) return false;
  context.visited.set(node, next);
  return true;
}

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

function unwrapNode(node: AnyNode): AnyNode {
  return unwrapExpression(node as unknown as ESTree.Expression) as unknown as AnyNode;
}

function resolveVariableByName(
  sourceCode: SourceCode,
  node: AnyNode,
  name: string
): Variable | null {
  let scope = sourceCode.getScope(node as unknown as ESTree.Node);
  while (scope !== null) {
    const variable = scope.set.get(name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function resolveIdentifierVariable(sourceCode: SourceCode, node: AnyNode): Variable | null {
  return typeof node.name === 'string' ? resolveVariableByName(sourceCode, node, node.name) : null;
}

function declaratorBindsVariable(declarator: AnyNode, variable: Variable): boolean {
  if (declarator.type !== 'VariableDeclarator') return false;
  const id = declarator.id;
  return isAstNode(id) && id.type === 'Identifier' && id.name === variable.name;
}

function variableDeclarator(variable: Variable): AnyNode | null {
  if (variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  if (definition.type !== 'Variable' || !isAstNode(definition.node)) return null;
  const declarator = definition.node;
  if (!declaratorBindsVariable(declarator, variable)) return null;
  return declarator;
}

function isStableBinding(variable: Variable): boolean {
  return variable.references.every(reference => reference.init || !reference.isWrite());
}

function isStableConstVariable(variable: Variable, declarator: AnyNode): boolean {
  const parent = declarator.parent;
  return (
    isAstNode(parent) &&
    parent.type === 'VariableDeclaration' &&
    parent.kind === 'const' &&
    isStableBinding(variable)
  );
}

function resolveStaticStringArray(
  expression: ESTree.Expression,
  sourceCode: SourceCode,
  seenVariables: ReadonlySet<Variable> = new Set()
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
  const variable = resolveIdentifierVariable(sourceCode, target as unknown as AnyNode);
  if (variable === null || seenVariables.has(variable)) return null;
  const declarator = variableDeclarator(variable);
  if (declarator === null || !isStableConstVariable(variable, declarator)) return null;
  const init = declarator.init;
  if (!isAstNode(init)) return null;
  const nextSeen = new Set(seenVariables);
  nextSeen.add(variable);
  return resolveStaticStringArray(init as unknown as ESTree.Expression, sourceCode, nextSeen);
}

function jsxNodeName(name: AnyNode): string | null {
  if (name.type === 'JSXIdentifier') {
    return typeof name.name === 'string' ? name.name : null;
  }
  if (name.type === 'JSXMemberExpression') {
    const property = name.property;
    if (!isAstNode(property) || property.type !== 'JSXIdentifier') return null;
    return typeof property.name === 'string' ? property.name : null;
  }
  return null;
}

function jsxElementName(element: AnyNode): string | null {
  const opening = element.openingElement;
  if (!isAstNode(opening)) return null;
  const name = opening.name;
  if (!isAstNode(name)) return null;
  return jsxNodeName(name);
}

function jsxAttributeName(attribute: AnyNode): string | null {
  const name = attribute.name;
  if (!isAstNode(name)) return null;
  return name.type === 'JSXIdentifier' && typeof name.name === 'string' ? name.name : null;
}

function isNonLayoutAttributeName(name: string): boolean {
  if (NON_LAYOUT_ATTRIBUTE_NAMES.has(name)) return true;
  if (NON_LAYOUT_ATTRIBUTE_PREFIXES.some(prefix => name.startsWith(prefix))) return true;
  return /^on[A-Z]/.test(name);
}

function isLayoutAttributeName(name: string): boolean {
  if (isNonLayoutAttributeName(name)) return false;
  return LAYOUT_NAME_PATTERN.test(name);
}

function objectPropertyName(property: AnyNode): string | null {
  const key = property.key;
  if (!isAstNode(key)) return null;
  if (property.computed === true) {
    return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
  }
  return key.type === 'Identifier' && typeof key.name === 'string' ? key.name : null;
}

function isBottomClearancePropertyName(name: string | null): boolean {
  if (name === null) return false;
  const normalized = name.toLowerCase();
  if (
    normalized === 'height' ||
    normalized === 'minheight' ||
    normalized === 'padding' ||
    normalized === 'paddingvertical' ||
    normalized === 'paddingblock' ||
    normalized === 'paddingblockend'
  ) {
    return true;
  }
  return (
    normalized.endsWith('bottom') ||
    normalized.endsWith('bottominset') ||
    normalized.endsWith('bottomclearance') ||
    normalized.endsWith('bottomgap') ||
    normalized.endsWith('bottompadding') ||
    normalized.endsWith('clearance') ||
    normalized.endsWith('spacerheight')
  );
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

function isFunctionNode(node: AnyNode): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function wrapperCallName(call: AnyNode): string | null {
  const callee = call.callee;
  if (!isAstNode(callee)) return null;
  const target = unwrapNode(callee);
  if (target.type === 'Identifier' && typeof target.name === 'string') return target.name;
  if (target.type === 'MemberExpression') return propertyName(target);
  return null;
}

function wrapperCallArgument(call: AnyNode): AnyNode | null {
  if (!Array.isArray(call.arguments) || call.arguments.length === 0) return null;
  const [argument] = call.arguments;
  if (!isAstNode(argument) || argument.type === 'SpreadElement') return null;
  return argument;
}

function functionFromExpression(
  sourceCode: SourceCode,
  node: AnyNode,
  seen: Set<AnyNode> = new Set()
): AnyNode | null {
  const target = unwrapNode(node);
  if (seen.has(target)) return null;
  seen.add(target);
  if (isFunctionNode(target)) return target;
  if (target.type === 'Identifier') {
    if (!isReferenceIdentifier(target)) return null;
    const variable = resolveIdentifierVariable(sourceCode, target);
    if (variable === null || !isStableBinding(variable)) return null;
    for (const initializer of variableInitializers(variable)) {
      const fn = functionFromExpression(sourceCode, initializer, seen);
      if (fn !== null) return fn;
    }
    return null;
  }
  if (target.type !== 'CallExpression') return null;
  const name = wrapperCallName(target);
  if (name === null || !FUNCTION_WRAPPER_NAMES.has(name)) return null;
  const argument = wrapperCallArgument(target);
  return argument === null ? null : functionFromExpression(sourceCode, argument, seen);
}

function localFunctionNode(
  sourceCode: SourceCode,
  identifier: AnyNode,
  name: string
): AnyNode | null {
  const variable = resolveVariableByName(sourceCode, identifier, name);
  if (variable === null || !isStableBinding(variable)) return null;
  for (const definition of variable.defs) {
    if (!isAstNode(definition.node)) continue;
    if (definition.type === 'FunctionName' && isFunctionNode(definition.node)) {
      return definition.node;
    }
    if (
      definition.type === 'Variable' &&
      declaratorBindsVariable(definition.node, variable) &&
      isAstNode(definition.node.init)
    ) {
      const fn = functionFromExpression(sourceCode, definition.node.init);
      if (fn !== null) return fn;
    }
  }
  return null;
}

function variableInitializers(variable: Variable): AnyNode[] {
  const initializers: AnyNode[] = [];
  for (const definition of variable.defs) {
    if (definition.type === 'FunctionName' && isAstNode(definition.node)) {
      if (isFunctionNode(definition.node)) initializers.push(definition.node);
      continue;
    }
    if (
      definition.type === 'Variable' &&
      isAstNode(definition.node) &&
      declaratorBindsVariable(definition.node, variable) &&
      isAstNode(definition.node.init)
    ) {
      initializers.push(definition.node.init);
    }
  }
  return initializers;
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

function isSafeAreaHookCall(node: AnyNode): boolean {
  if (node.type !== 'CallExpression') return false;
  const name = calleeName(node);
  return name !== null && SAFE_AREA_HOOKS.has(name);
}

function isDetailBottomPaddingHookCall(node: AnyNode): boolean {
  if (node.type !== 'CallExpression') return false;
  const name = calleeName(node);
  return name !== null && DETAIL_BOTTOM_PADDING_HOOKS.has(name);
}

function isBottomOfSafeAreaHook(node: AnyNode): boolean {
  if (node.type !== 'MemberExpression' || propertyName(node) !== 'bottom') return false;
  const object = node.object;
  return isAstNode(object) && isSafeAreaHookCall(object);
}

function objectPatternBindsName(pattern: AnyNode, name: string): boolean {
  if (!Array.isArray(pattern.properties)) return false;
  return pattern.properties.some(property => {
    if (!isAstNode(property) || property.type !== 'Property') return false;
    const key = property.key;
    if (!isAstNode(key)) return false;
    const isBottomKey =
      (key.type === 'Identifier' && key.name === 'bottom') ||
      (key.type === 'Literal' && key.value === 'bottom');
    if (!isBottomKey) return false;
    const value = property.value;
    if (!isAstNode(value)) return false;
    if (value.type === 'Identifier') return value.name === name;
    if (value.type === 'AssignmentPattern') {
      const left = value.left;
      return isAstNode(left) && left.type === 'Identifier' && left.name === name;
    }
    return false;
  });
}

function isReferenceIdentifier(node: AnyNode): boolean {
  if (node.type !== 'Identifier') return false;
  const parent = node.parent;
  if (!isAstNode(parent)) return true;
  switch (parent.type) {
    case 'MemberExpression':
      return parent.computed === true || parent.property !== node;
    case 'Property': {
      if (parent.computed === true || parent.key !== node) return true;
      if (parent.shorthand !== true) return false;
      const grandparent = parent.parent;
      return !(isAstNode(grandparent) && grandparent.type === 'ObjectPattern');
    }
    case 'JSXAttribute':
      return parent.name !== node;
    case 'VariableDeclarator':
      return parent.id !== node;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
      return parent.id !== node;
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return false;
    default:
      return true;
  }
}

function bindingKind(context: AnalysisContext, variable: Variable): BottomBindingKind {
  if (!isStableBinding(variable)) return null;
  const parameterArgument = context.parameterArguments.get(variable);
  if (parameterArgument !== undefined) {
    if (context.bindingsInProgress.has(variable)) return null;
    context.bindingsInProgress.add(variable);
    const kind = expressionBindingKind(context, parameterArgument as unknown as ESTree.Expression);
    context.bindingsInProgress.delete(variable);
    return kind;
  }
  const hasActiveParameters = context.parameterArguments.size > 0;
  const cached = hasActiveParameters ? undefined : context.bindingKinds.get(variable);
  if (cached !== undefined) return cached;
  if (context.bindingsInProgress.has(variable)) return null;
  context.bindingsInProgress.add(variable);
  let insetsKind = false;
  let bottomKind = false;
  for (const definition of variable.defs) {
    if (definition.type !== 'Variable' || !isAstNode(definition.node)) continue;
    const declarator = definition.node;
    if (declarator.type !== 'VariableDeclarator' || !isAstNode(declarator.id)) continue;
    const init = declarator.init;
    if (!isAstNode(init)) continue;
    const id = declarator.id;
    if (id.type === 'Identifier') {
      if (typeof id.name === 'string' && id.name !== variable.name) continue;
      const kind = expressionBindingKind(context, init as unknown as ESTree.Expression);
      if (kind === 'bottom') {
        bottomKind = true;
        break;
      }
      if (kind === 'insets') insetsKind = true;
      continue;
    }
    if (
      id.type === 'ObjectPattern' &&
      typeof variable.name === 'string' &&
      objectPatternBindsName(id, variable.name) &&
      expressionBindingKind(context, init as unknown as ESTree.Expression) === 'insets'
    ) {
      bottomKind = true;
      break;
    }
  }
  context.bindingsInProgress.delete(variable);
  const kind: BottomBindingKind = bottomKind ? 'bottom' : insetsKind ? 'insets' : null;
  if (!hasActiveParameters) context.bindingKinds.set(variable, kind);
  return kind;
}

function isMathValueCall(node: AnyNode): boolean {
  if (node.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (!isAstNode(callee) || callee.type !== 'MemberExpression') return false;
  const object = callee.object;
  return isAstNode(object) && object.type === 'Identifier' && object.name === 'Math';
}

function isBottomDerived(context: AnalysisContext, node: AnyNode): boolean {
  const target = unwrapNode(node);
  switch (target.type) {
    case 'CallExpression': {
      if (isDetailBottomPaddingHookCall(target)) return true;
      if (!isMathValueCall(target) || !Array.isArray(target.arguments)) return false;
      return target.arguments.some(argument => {
        if (!isAstNode(argument)) return false;
        const raw = argument.type === 'SpreadElement' ? argument.argument : argument;
        if (!isAstNode(raw)) return false;
        return isBottomDerived(context, raw);
      });
    }
    case 'MemberExpression': {
      if (propertyName(target) !== 'bottom') return false;
      if (isBottomOfSafeAreaHook(target)) return true;
      const object = target.object;
      if (!isAstNode(object)) return false;
      const unwrapped = unwrapNode(object);
      if (unwrapped.type !== 'Identifier') return false;
      const variable = resolveIdentifierVariable(context.sourceCode, unwrapped);
      return variable !== null && bindingKind(context, variable) === 'insets';
    }
    case 'Identifier': {
      if (!isReferenceIdentifier(target)) return false;
      const variable = resolveIdentifierVariable(context.sourceCode, target);
      return variable !== null && bindingKind(context, variable) === 'bottom';
    }
    case 'UnaryExpression': {
      if (target.operator !== '+' && target.operator !== '-') return false;
      return isAstNode(target.argument) && isBottomDerived(context, target.argument);
    }
    case 'BinaryExpression': {
      if (!ARITHMETIC_BINARY_OPERATORS.has(String(target.operator))) return false;
      return (
        (isAstNode(target.left) && isBottomDerived(context, target.left)) ||
        (isAstNode(target.right) && isBottomDerived(context, target.right))
      );
    }
    case 'ConditionalExpression':
      return (
        (isAstNode(target.consequent) && isBottomDerived(context, target.consequent)) ||
        (isAstNode(target.alternate) && isBottomDerived(context, target.alternate))
      );
    case 'LogicalExpression': {
      if (target.operator === '&&') {
        return isAstNode(target.right) && isBottomDerived(context, target.right);
      }
      return (
        (isAstNode(target.left) && isBottomDerived(context, target.left)) ||
        (isAstNode(target.right) && isBottomDerived(context, target.right))
      );
    }
    case 'SequenceExpression': {
      if (!Array.isArray(target.expressions) || target.expressions.length === 0) return false;
      const last = target.expressions[target.expressions.length - 1];
      return isAstNode(last) && isBottomDerived(context, last);
    }
    default:
      return false;
  }
}

function expressionBindingKind(
  context: AnalysisContext,
  expression: ESTree.Expression
): BottomBindingKind {
  const target = unwrapExpression(expression);
  if (isSafeAreaHookCall(target as unknown as AnyNode)) return 'insets';
  if (target.type === 'Identifier') {
    const variable = resolveIdentifierVariable(context.sourceCode, target as unknown as AnyNode);
    return variable === null ? null : bindingKind(context, variable);
  }
  return isBottomDerived(context, target as unknown as AnyNode) ? 'bottom' : null;
}

function returnedExpressions(body: AnyNode): AnyNode[] {
  const returns: AnyNode[] = [];
  const walk = (node: AnyNode): void => {
    if (isFunctionNode(node)) return;
    if (node.type === 'ReturnStatement') {
      if (isAstNode(node.argument)) returns.push(node.argument);
      return;
    }
    forEachChild(node, walk);
  };
  forEachChild(body, walk);
  return returns;
}

function functionResultExpressions(fn: AnyNode): AnyNode[] {
  const body = fn.body;
  if (!isAstNode(body)) return [];
  if (body.type !== 'BlockStatement') return [body];
  return returnedExpressions(body);
}

function resolveObjectExpressions(
  context: AnalysisContext,
  node: AnyNode,
  seenVariables: Set<Variable> = new Set(),
  seenNodes: Set<AnyNode> = new Set()
): AnyNode[] {
  const target = unwrapNode(node);
  if (seenNodes.has(target)) return [];
  seenNodes.add(target);
  if (target.type === 'ObjectExpression') return [target];
  if (target.type === 'Identifier') {
    if (!isReferenceIdentifier(target)) return [];
    const variable = resolveIdentifierVariable(context.sourceCode, target);
    if (variable === null || seenVariables.has(variable) || !isStableBinding(variable)) return [];
    const nextSeenVariables = new Set(seenVariables);
    nextSeenVariables.add(variable);
    const parameterArgument = context.parameterArguments.get(variable);
    if (parameterArgument !== undefined) {
      return resolveObjectExpressions(
        context,
        parameterArgument,
        nextSeenVariables,
        new Set(seenNodes)
      );
    }
    const objects: AnyNode[] = [];
    for (const initializer of variableInitializers(variable)) {
      objects.push(
        ...resolveObjectExpressions(context, initializer, nextSeenVariables, new Set(seenNodes))
      );
    }
    return objects;
  }
  if (target.type === 'MemberExpression') {
    const objects: AnyNode[] = [];
    for (const value of memberValueExpressions(
      context,
      target,
      new Set(seenVariables),
      new Set(seenNodes)
    )) {
      objects.push(
        ...resolveObjectExpressions(context, value, new Set(seenVariables), new Set(seenNodes))
      );
    }
    return objects;
  }
  return [];
}

function memberValueExpressions(
  context: AnalysisContext,
  member: AnyNode,
  seenVariables: Set<Variable> = new Set(),
  seenNodes: Set<AnyNode> = new Set()
): AnyNode[] {
  const property = propertyName(member);
  if (property === null) return [];
  const object = member.object;
  if (!isAstNode(object)) return [];
  const values: AnyNode[] = [];
  for (const objectNode of resolveObjectExpressions(context, object, seenVariables, seenNodes)) {
    if (objectNode.type !== 'ObjectExpression' || !Array.isArray(objectNode.properties)) continue;
    for (const entry of objectNode.properties) {
      if (!isAstNode(entry) || entry.type !== 'Property') continue;
      if (objectPropertyName(entry) !== property) continue;
      if (isAstNode(entry.value)) values.push(entry.value);
    }
  }
  return values;
}

function expressionMayRenderJsx(
  context: AnalysisContext,
  node: AnyNode,
  seen: Set<AnyNode> = new Set()
): boolean {
  const target = unwrapNode(node);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'JSXElement':
    case 'JSXFragment':
      return true;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return functionResultExpressions(target).some(result =>
        expressionMayRenderJsx(context, result, seen)
      );
    case 'ConditionalExpression':
      return (
        (isAstNode(target.consequent) &&
          expressionMayRenderJsx(context, target.consequent, seen)) ||
        (isAstNode(target.alternate) && expressionMayRenderJsx(context, target.alternate, seen))
      );
    case 'LogicalExpression': {
      if (target.operator === '&&') {
        return isAstNode(target.right) && expressionMayRenderJsx(context, target.right, seen);
      }
      return (
        (isAstNode(target.left) && expressionMayRenderJsx(context, target.left, seen)) ||
        (isAstNode(target.right) && expressionMayRenderJsx(context, target.right, seen))
      );
    }
    case 'ArrayExpression': {
      if (!Array.isArray(target.elements)) return false;
      return target.elements.some(element => {
        if (!isAstNode(element)) return false;
        const raw = element.type === 'SpreadElement' ? element.argument : element;
        return isAstNode(raw) && expressionMayRenderJsx(context, raw, seen);
      });
    }
    case 'SequenceExpression': {
      if (!Array.isArray(target.expressions) || target.expressions.length === 0) return false;
      const last = target.expressions[target.expressions.length - 1];
      return isAstNode(last) && expressionMayRenderJsx(context, last, seen);
    }
    case 'MemberExpression': {
      return memberValueExpressions(context, target).some(value =>
        expressionMayRenderJsx(context, value, seen)
      );
    }
    case 'Identifier': {
      if (!isReferenceIdentifier(target)) return false;
      const variable = resolveIdentifierVariable(context.sourceCode, target);
      if (variable === null || !isStableBinding(variable)) return false;
      return variableInitializers(variable).some(init =>
        expressionMayRenderJsx(context, init, seen)
      );
    }
    case 'CallExpression': {
      const callee = target.callee;
      if (!isAstNode(callee)) return false;
      const wrapperName = wrapperCallName(target);
      if (wrapperName !== null && FUNCTION_WRAPPER_NAMES.has(wrapperName)) {
        const argument = wrapperCallArgument(target);
        return argument !== null && expressionMayRenderJsx(context, argument, seen);
      }
      const unwrappedCallee = unwrapNode(callee);
      if (unwrappedCallee.type === 'Identifier' && typeof unwrappedCallee.name === 'string') {
        const fn = localFunctionNode(context.sourceCode, unwrappedCallee, unwrappedCallee.name);
        if (
          fn !== null &&
          functionResultExpressions(fn).some(result =>
            expressionMayRenderJsx(context, result, seen)
          )
        ) {
          return true;
        }
      }
      if (unwrappedCallee.type === 'MemberExpression') {
        const method = propertyName(unwrappedCallee);
        const object = unwrappedCallee.object;
        if (
          method === 'createElement' &&
          isAstNode(object) &&
          object.type === 'Identifier' &&
          object.name === 'React'
        ) {
          return true;
        }
        if (method !== null && RENDER_ARRAY_METHODS.has(method)) {
          return Array.isArray(target.arguments)
            ? target.arguments.some(argument => {
                if (!isAstNode(argument)) return false;
                const raw = argument.type === 'SpreadElement' ? argument.argument : argument;
                return (
                  isAstNode(raw) &&
                  raw.type !== 'Literal' &&
                  expressionMayRenderJsx(context, raw, seen)
                );
              })
            : false;
        }
      }
      return false;
    }
    default:
      return false;
  }
}

function isParameterDefinition(variable: Variable, fn: AnyNode, target: AnyNode): boolean {
  return variable.defs.some(definition => {
    const candidate = definition as unknown as {
      readonly type: string;
      readonly node?: unknown;
      readonly name?: unknown;
    };
    if (candidate.type !== 'Parameter') return false;
    return candidate.name === target || candidate.node === fn;
  });
}

function resolveParameterVariable(
  context: AnalysisContext,
  fn: AnyNode,
  target: AnyNode,
  name: string
): Variable | null {
  const candidate = resolveVariableByName(context.sourceCode, target, name);
  if (candidate !== null && isParameterDefinition(candidate, fn, target)) return candidate;
  const scope = context.sourceCode.getScope(fn as unknown as ESTree.Node);
  const direct = scope.set.get(name);
  if (direct !== undefined && isParameterDefinition(direct, fn, target)) return direct;
  return null;
}

function bindCallParameters(context: AnalysisContext, fn: AnyNode, call: AnyNode): () => void {
  const params = Array.isArray(fn.params) ? fn.params : [];
  const args = Array.isArray(call.arguments) ? call.arguments : [];
  const previous: Array<{ readonly variable: Variable; readonly argument: AnyNode | undefined }> =
    [];
  const outerVisited = context.visited;
  let sawSpread = false;
  for (let index = 0; index < params.length; index++) {
    const param = params[index];
    if (!isAstNode(param)) continue;
    let target: AnyNode = param;
    let fallback: AnyNode | null = null;
    if (target.type === 'AssignmentPattern') {
      if (isAstNode(target.right)) fallback = target.right;
      if (!isAstNode(target.left)) continue;
      target = target.left;
    }
    if (target.type !== 'Identifier' || typeof target.name !== 'string') continue;
    const argument = args[index];
    if (argument !== undefined && (!isAstNode(argument) || argument.type === 'SpreadElement')) {
      sawSpread = true;
      continue;
    }
    if (sawSpread) continue;
    const bound = argument ?? fallback;
    if (bound === null || bound === undefined) continue;
    const variable = resolveParameterVariable(context, fn, target, target.name);
    if (variable === null || !isStableBinding(variable)) continue;
    previous.push({ variable, argument: context.parameterArguments.get(variable) });
    context.parameterArguments.set(variable, bound);
  }
  // Helper bodies resolve parameters from the active call, so visit state
  // from an earlier call with different arguments must not suppress analysis
  // of this call. Scope a fresh map to the frame so cycles inside it still
  // terminate and restore the caller's state on return.
  if (previous.length > 0) context.visited = new Map();
  return () => {
    context.visited = outerVisited;
    for (let index = previous.length - 1; index >= 0; index--) {
      const entry = previous[index];
      if (entry === undefined) continue;
      if (entry.argument === undefined) {
        context.parameterArguments.delete(entry.variable);
      } else {
        context.parameterArguments.set(entry.variable, entry.argument);
      }
    }
  };
}

function visitFunctionResults(
  context: AnalysisContext,
  fn: AnyNode,
  layout: boolean,
  clearance: boolean
): void {
  if (context.visitingFunctions.has(fn)) return;
  context.visitingFunctions.add(fn);
  for (const result of functionResultExpressions(fn)) {
    visitValueExpression(context, result, layout, clearance);
  }
  context.visitingFunctions.delete(fn);
}

function visitCallbackFunction(
  context: AnalysisContext,
  fn: AnyNode,
  layout: boolean,
  clearance: boolean
): void {
  if (context.visitingFunctions.has(fn)) return;
  context.visitingFunctions.add(fn);
  for (const result of functionResultExpressions(fn)) {
    if (!expressionMayRenderJsx(context, result)) continue;
    visitValueExpression(context, result, layout, clearance);
  }
  context.visitingFunctions.delete(fn);
}

function visitCallArguments(context: AnalysisContext, call: AnyNode, layout: boolean): void {
  if (!Array.isArray(call.arguments)) return;
  for (const argument of call.arguments) {
    if (!isAstNode(argument)) continue;
    const raw = argument.type === 'SpreadElement' ? argument.argument : argument;
    if (!isAstNode(raw)) continue;
    visitValueExpression(context, raw, layout, false);
  }
}

function visitRenderCallArguments(
  context: AnalysisContext,
  call: AnyNode,
  layout: boolean,
  clearance: boolean
): void {
  if (!Array.isArray(call.arguments)) return;
  for (const argument of call.arguments) {
    if (!isAstNode(argument)) continue;
    const raw = argument.type === 'SpreadElement' ? argument.argument : argument;
    if (!isAstNode(raw)) continue;
    if (isFunctionNode(raw)) {
      visitCallbackFunction(context, raw, layout, clearance);
      continue;
    }
    const value = unwrapNode(raw);
    if (
      value.type === 'JSXElement' ||
      value.type === 'JSXFragment' ||
      value.type === 'ObjectExpression' ||
      value.type === 'ArrayExpression' ||
      value.type === 'Identifier'
    ) {
      visitValueExpression(context, raw, layout, clearance);
    }
  }
}

function recordScrollable(context: AnalysisContext, opening: AnyNode): void {
  if (context.scrollableSet.has(opening)) return;
  context.scrollableSet.add(opening);
  context.scrollables.push(opening);
}

function visitFragment(context: AnalysisContext, node: AnyNode): void {
  if (!Array.isArray(node.children)) return;
  for (const child of node.children) {
    if (isAstNode(child)) visitRendered(context, child);
  }
}

function visitAttributeValue(
  context: AnalysisContext,
  value: AnyNode,
  layout: boolean,
  clearance: boolean
): void {
  if (value.type === 'JSXExpressionContainer') {
    if (isAstNode(value.expression)) {
      visitValueExpression(context, value.expression, layout, clearance);
    }
    return;
  }
  if (value.type === 'JSXElement' || value.type === 'JSXFragment') {
    visitRendered(context, value);
  }
}

function visitJsxElement(context: AnalysisContext, element: AnyNode): void {
  const opening = element.openingElement;
  if (!isAstNode(opening)) return;
  const nameNode = opening.name;
  const name = isAstNode(nameNode) ? jsxNodeName(nameNode) : null;
  // A nested sheet owns its own bottom clearance; do not attribute its
  // scrollables or inset handling to the enclosing sheet.
  if (name !== null && SHEET_COMPONENTS.has(name)) return;
  if (name !== null && SCROLLABLE_COMPONENTS.has(name)) {
    recordScrollable(context, opening);
  }
  if (
    isAstNode(nameNode) &&
    nameNode.type === 'JSXIdentifier' &&
    typeof nameNode.name === 'string' &&
    name !== null &&
    !SCROLLABLE_COMPONENTS.has(name) &&
    !SHEET_COMPONENTS.has(name)
  ) {
    const fn = localFunctionNode(context.sourceCode, nameNode, nameNode.name);
    if (fn !== null) visitFunctionResults(context, fn, true, false);
  }
  if (Array.isArray(opening.attributes)) {
    for (const attribute of opening.attributes) {
      if (!isAstNode(attribute)) continue;
      if (attribute.type === 'JSXAttribute') {
        const attributeName = jsxAttributeName(attribute);
        // Event handlers, accessibility metadata, test IDs, and other
        // non-layout props never clear the bottom of the sheet.
        if (attributeName === null || !isLayoutAttributeName(attributeName)) continue;
        if (isAstNode(attribute.value)) {
          visitAttributeValue(
            context,
            attribute.value,
            true,
            isBottomClearancePropertyName(attributeName)
          );
        }
      } else if (attribute.type === 'JSXSpreadAttribute') {
        if (isAstNode(attribute.argument)) {
          visitValueExpression(context, attribute.argument, false, false);
        }
      }
    }
  }
  if (Array.isArray(element.children)) {
    for (const child of element.children) {
      if (isAstNode(child)) visitRendered(context, child);
    }
  }
}

function initializerMayContribute(context: AnalysisContext, node: AnyNode): boolean {
  const target = unwrapNode(node);
  switch (target.type) {
    case 'JSXElement':
    case 'JSXFragment':
    case 'ObjectExpression':
    case 'ArrayExpression':
    case 'ConditionalExpression':
    case 'LogicalExpression':
    case 'SequenceExpression':
    case 'Identifier':
    case 'MemberExpression':
    case 'TemplateLiteral':
      return true;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return expressionMayRenderJsx(context, target);
    case 'CallExpression':
      return true;
    default:
      return false;
  }
}

function visitValueExpression(
  context: AnalysisContext,
  node: AnyNode,
  layout = false,
  clearance = false
): void {
  const effectiveLayout = layout || node.type === 'JSXElement' || node.type === 'JSXFragment';
  const effectiveClearance = clearance && effectiveLayout;
  if (!beginVisit(context, node, effectiveLayout, effectiveClearance)) return;

  if (effectiveClearance && isBottomDerived(context, node)) {
    context.handled = true;
    return;
  }

  switch (node.type) {
    case 'JSXElement':
      visitJsxElement(context, node);
      return;
    case 'JSXFragment':
      visitFragment(context, node);
      return;
    case 'JSXExpressionContainer':
      if (isAstNode(node.expression)) {
        visitValueExpression(context, node.expression, effectiveLayout, effectiveClearance);
      }
      return;
    case 'ParenthesizedExpression':
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      if (isAstNode(node.expression)) {
        visitValueExpression(context, node.expression, effectiveLayout, effectiveClearance);
      }
      return;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      visitCallbackFunction(context, node, effectiveLayout, effectiveClearance);
      return;
    case 'ConditionalExpression':
      if (isAstNode(node.consequent)) {
        visitValueExpression(context, node.consequent, effectiveLayout, effectiveClearance);
      }
      if (isAstNode(node.alternate)) {
        visitValueExpression(context, node.alternate, effectiveLayout, effectiveClearance);
      }
      return;
    case 'LogicalExpression':
      if (node.operator === '&&') {
        if (isAstNode(node.right)) {
          visitValueExpression(context, node.right, effectiveLayout, effectiveClearance);
        }
        return;
      }
      if (isAstNode(node.left)) {
        visitValueExpression(context, node.left, effectiveLayout, effectiveClearance);
      }
      if (isAstNode(node.right)) {
        visitValueExpression(context, node.right, effectiveLayout, effectiveClearance);
      }
      return;
    case 'BinaryExpression':
      if (!ARITHMETIC_BINARY_OPERATORS.has(String(node.operator))) return;
      if (isAstNode(node.left)) {
        visitValueExpression(context, node.left, effectiveLayout, effectiveClearance);
      }
      if (isAstNode(node.right)) {
        visitValueExpression(context, node.right, effectiveLayout, effectiveClearance);
      }
      return;
    case 'UnaryExpression':
      // Non-derived unary expressions (for example `!inset`) are boolean
      // guards, not bottom clearance.
      return;
    case 'SequenceExpression': {
      if (!Array.isArray(node.expressions) || node.expressions.length === 0) return;
      const last = node.expressions[node.expressions.length - 1];
      if (isAstNode(last)) {
        visitValueExpression(context, last, effectiveLayout, effectiveClearance);
      }
      return;
    }
    case 'ObjectExpression': {
      if (!Array.isArray(node.properties)) return;
      for (const property of node.properties) {
        if (!isAstNode(property)) continue;
        if (property.type === 'Property') {
          const propertyNameValue = objectPropertyName(property);
          const childClearance =
            effectiveLayout &&
            (effectiveClearance || isBottomClearancePropertyName(propertyNameValue));
          if (isAstNode(property.value)) {
            visitValueExpression(context, property.value, effectiveLayout, childClearance);
          }
        } else if (property.type === 'SpreadElement') {
          if (isAstNode(property.argument)) {
            visitValueExpression(context, property.argument, effectiveLayout, effectiveClearance);
          }
        }
      }
      return;
    }
    case 'ArrayExpression': {
      if (!Array.isArray(node.elements)) return;
      for (const element of node.elements) {
        if (!isAstNode(element)) continue;
        const raw = element.type === 'SpreadElement' ? element.argument : element;
        if (isAstNode(raw)) {
          visitValueExpression(context, raw, effectiveLayout, effectiveClearance);
        }
      }
      return;
    }
    case 'TemplateLiteral': {
      if (!Array.isArray(node.expressions)) return;
      for (const expression of node.expressions) {
        if (isAstNode(expression)) {
          visitValueExpression(context, expression, effectiveLayout, effectiveClearance);
        }
      }
      return;
    }
    case 'CallExpression': {
      const callee = node.callee;
      if (!isAstNode(callee)) return;
      const unwrappedCallee = unwrapNode(callee);
      if (unwrappedCallee.type === 'Identifier' && typeof unwrappedCallee.name === 'string') {
        const fn = localFunctionNode(context.sourceCode, unwrappedCallee, unwrappedCallee.name);
        if (fn !== null) {
          visitCallArguments(context, node, effectiveLayout);
          const restore = bindCallParameters(context, fn, node);
          visitFunctionResults(context, fn, effectiveLayout, effectiveClearance);
          restore();
          return;
        }
      }
      if (isFunctionNode(unwrappedCallee)) {
        visitFunctionResults(context, unwrappedCallee, effectiveLayout, effectiveClearance);
        return;
      }
      if (unwrappedCallee.type === 'MemberExpression') {
        const method = propertyName(unwrappedCallee);
        const object = unwrappedCallee.object;
        if (
          method === 'createElement' &&
          isAstNode(object) &&
          object.type === 'Identifier' &&
          object.name === 'React'
        ) {
          visitRenderCallArguments(context, node, effectiveLayout, effectiveClearance);
          return;
        }
        if (method !== null && RENDER_ARRAY_METHODS.has(method)) {
          visitRenderCallArguments(context, node, effectiveLayout, effectiveClearance);
          return;
        }
        return;
      }
      // Hooks and other calls: only a callback that returns JSX renders into
      // the sheet. Dependency arrays, event handlers, and formatting calls
      // such as String(insets.bottom) never clear the bottom edge.
      // `useMemo` is the exception in a layout position: its callback
      // produces the style value consumed there, so a bottom inset in its
      // result is clearance. Other callbacks (useCallback, registration
      // calls) must return JSX to count, even in a layout position.
      if (!Array.isArray(node.arguments)) return;
      const hookName =
        unwrappedCallee.type === 'Identifier' && typeof unwrappedCallee.name === 'string'
          ? unwrappedCallee.name
          : null;
      for (const argument of node.arguments) {
        if (!isAstNode(argument)) continue;
        const raw = argument.type === 'SpreadElement' ? argument.argument : argument;
        if (!isAstNode(raw) || !isFunctionNode(raw)) continue;
        if (effectiveLayout && hookName === 'useMemo') {
          visitFunctionResults(context, raw, true, effectiveClearance);
        } else {
          visitCallbackFunction(context, raw, effectiveLayout, effectiveClearance);
        }
      }
      return;
    }
    case 'Identifier': {
      if (!isReferenceIdentifier(node)) return;
      const variable = resolveIdentifierVariable(context.sourceCode, node);
      if (
        variable === null ||
        !isStableBinding(variable) ||
        bindingKind(context, variable) !== null
      ) {
        return;
      }
      for (const init of variableInitializers(variable)) {
        const target = unwrapNode(init);
        if (!initializerMayContribute(context, target)) continue;
        visitValueExpression(context, target, effectiveLayout, effectiveClearance);
      }
      return;
    }
    case 'MemberExpression': {
      for (const value of memberValueExpressions(context, node)) {
        if (!isAstNode(value) || !initializerMayContribute(context, value)) continue;
        visitValueExpression(context, value, effectiveLayout, effectiveClearance);
      }
      return;
    }
    case 'JSXText':
    case 'JSXEmptyExpression':
      return;
    default:
      return;
  }
}

function visitRendered(context: AnalysisContext, node: AnyNode): void {
  if (node.type === 'JSXElement') {
    if (!beginVisit(context, node, true, false)) return;
    visitJsxElement(context, node);
    return;
  }
  if (node.type === 'JSXFragment') {
    if (!beginVisit(context, node, true, false)) return;
    visitFragment(context, node);
    return;
  }
  if (node.type === 'JSXExpressionContainer') {
    if (!beginVisit(context, node, false, false)) return;
    if (isAstNode(node.expression)) visitValueExpression(context, node.expression, false, false);
    return;
  }
  if (node.type === 'JSXText' || node.type === 'JSXEmptyExpression') return;
  visitValueExpression(context, node, false, false);
}

function analyzeSheet(element: AnyNode, sourceCode: SourceCode): AnalysisContext {
  const context: AnalysisContext = {
    sourceCode,
    scrollables: [],
    scrollableSet: new Set(),
    visited: new Map(),
    visitingFunctions: new Set(),
    bindingKinds: new Map(),
    bindingsInProgress: new Set(),
    parameterArguments: new Map(),
    handled: false,
  };
  if (Array.isArray(element.children)) {
    for (const child of element.children) {
      if (isAstNode(child)) visitRendered(context, child);
    }
  }
  return context;
}

export const requireBottomInsetRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require scrollable full-window sheets to clear the bottom safe-area inset in their own layout.',
    },
    messages: {
      missingBottomInset:
        'This scrollable full-window sheet does not clear the bottom safe-area inset. Use useSafeAreaInsets().bottom, useScreenInsets().bottom, or useDetailScreenBottomPadding() in the sheet layout and render a trailing spacer or content bottom padding.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        const opening = node as unknown as AnyNode;
        const element = isAstNode(opening.parent) ? opening.parent : null;
        if (element === null || element.type !== 'JSXElement') return;
        if (!isFullWindowSheet(element, context.sourceCode)) return;
        const analysis = analyzeSheet(element, context.sourceCode);
        if (analysis.scrollables.length === 0 || analysis.handled) return;
        for (const scrollable of analysis.scrollables) {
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
