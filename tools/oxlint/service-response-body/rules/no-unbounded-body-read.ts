import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type SeenSet = Set<Variable | ESTree.Node>;

const UNBOUNDED_BODY_READ_METHODS = new Set([
  'json',
  'text',
  'arrayBuffer',
  'blob',
  'formData',
  'bytes',
]);

const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
]);

function unwrap(expression: ESTree.Expression): ESTree.Expression {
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
        current = (current as { expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function transparentExpression(node: ESTree.Node): ESTree.Expression | null {
  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
      return node.expression;
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return (node as { expression: ESTree.Expression }).expression;
    default:
      return null;
  }
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function childNodes(node: ESTree.Node): ESTree.Node[] {
  const children: ESTree.Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'range' || key === 'loc') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) children.push(item);
      }
      continue;
    }
    if (isNode(value)) children.push(value);
  }
  return children;
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function hasUserDefinition(variable: Variable): boolean {
  return variable.defs.some(definition =>
    USER_DEFINITION_TYPES.has((definition as { type: string }).type)
  );
}

function isGlobalIdentifier(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== name) return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  return variable === null || !hasUserDefinition(variable);
}

function typeNameIsFetch(nameNode: unknown): boolean {
  if (!isNode(nameNode)) return false;
  if (nameNode.type === 'Identifier') return nameNode.name === 'fetch';
  if (nameNode.type !== 'TSQualifiedName') return false;
  const left = (nameNode as { left?: unknown }).left;
  const right = (nameNode as { right?: unknown }).right;
  return (
    isNode(left) &&
    left.type === 'Identifier' &&
    left.name === 'globalThis' &&
    isNode(right) &&
    right.type === 'Identifier' &&
    right.name === 'fetch'
  );
}

function isTypeOfFetchAnnotation(annotation: unknown): boolean {
  if (!isNode(annotation)) return false;
  if (annotation.type === 'TSTypeAnnotation') {
    return isTypeOfFetchAnnotation((annotation as { typeAnnotation?: unknown }).typeAnnotation);
  }
  if (annotation.type !== 'TSTypeQuery') return false;
  return typeNameIsFetch((annotation as { exprName?: unknown }).exprName);
}

function isIdentifierDefaultedToGlobalFetch(
  sourceCode: SourceCode,
  identifier: ESTree.Identifier,
  seen: SeenSet
): boolean | null {
  const parent = identifier.parent;
  if (parent?.type !== 'AssignmentPattern' || parent.left !== identifier) return null;
  return calleeIsGlobalFetch(sourceCode, parent.right, seen);
}

function calleeIsGlobalFetch(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      if (isGlobalIdentifier(sourceCode, target, 'fetch')) return true;
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable)) return false;
      return isInjectedFetchVariable(sourceCode, variable, seen);
    }
    case 'MemberExpression': {
      if (memberPropertyName(target) !== 'fetch') return false;
      const object = unwrap(target.object as ESTree.Expression);
      return isGlobalIdentifier(sourceCode, object, 'globalThis');
    }
    case 'LogicalExpression':
      return (
        calleeIsGlobalFetch(sourceCode, target.left, seen) ||
        calleeIsGlobalFetch(sourceCode, target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        calleeIsGlobalFetch(sourceCode, target.consequent, seen) ||
        calleeIsGlobalFetch(sourceCode, target.alternate, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && calleeIsGlobalFetch(sourceCode, last, seen);
    }
    default:
      return false;
  }
}

function variableWriteExpressions(variable: Variable): ESTree.Expression[] {
  const expressions: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      expressions.push(definition.node.init);
    }
  }
  for (const reference of variable.references) {
    if (!reference.isWrite() || reference.init) continue;
    const identifier = reference.identifier as ESTree.Node;
    const parent = identifier.parent;
    if (parent?.type === 'AssignmentExpression' && parent.left === identifier) {
      expressions.push(parent.right);
    }
  }
  return expressions;
}

const INJECTED_FETCH_PARAMETER_NAMES = new Set(['fetchImpl', 'fetchImplementation']);

function isInjectedFetchVariable(
  sourceCode: SourceCode,
  variable: Variable,
  seen: SeenSet
): boolean {
  if (seen.has(variable)) return false;
  const nextSeen = new Set(seen);
  nextSeen.add(variable);
  const isParameter = variable.defs.some(
    definition => (definition as { type: string }).type === 'Parameter'
  );
  for (const identifier of variable.identifiers) {
    const defaulted = isIdentifierDefaultedToGlobalFetch(sourceCode, identifier, nextSeen);
    if (defaulted !== null) {
      if (defaulted) return true;
      continue;
    }
    if (
      isParameter &&
      INJECTED_FETCH_PARAMETER_NAMES.has(identifier.name) &&
      isTypeOfFetchAnnotation((identifier as { typeAnnotation?: unknown }).typeAnnotation)
    ) {
      return true;
    }
  }
  return variableWriteExpressions(variable).some(candidate =>
    calleeIsGlobalFetch(sourceCode, candidate, nextSeen)
  );
}

function functionNodeForParameter(variable: Variable): ESTree.Node | null {
  for (const definition of variable.defs) {
    if ((definition as { type: string }).type !== 'Parameter') continue;
    const node = definition.node as ESTree.Node;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      return node;
    }
  }
  return null;
}

function parameterIdentifier(parameter: ESTree.ParamPattern | undefined): ESTree.Identifier | null {
  if (parameter === undefined) return null;
  const target = parameter.type === 'AssignmentPattern' ? parameter.left : parameter;
  return target.type === 'Identifier' ? target : null;
}

function thenCallbackParameterIsFetchResponse(
  sourceCode: SourceCode,
  variable: Variable,
  seen: SeenSet
): boolean {
  const fn = functionNodeForParameter(variable);
  if (fn === null) return false;
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return false;
  const boundParameter = parameterIdentifier(fn.params[0]);
  if (boundParameter === null || !variable.identifiers.includes(boundParameter)) return false;
  let current: ESTree.Node = fn;
  for (;;) {
    const parent = current.parent;
    if (parent == null) return false;
    if (transparentExpression(parent) === current) {
      current = parent;
      continue;
    }
    if (parent.type !== 'CallExpression' || parent.arguments[0] !== current) return false;
    const callee = unwrap(parent.callee);
    if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'then') return false;
    return isFetchResponse(sourceCode, callee.object as ESTree.Expression, seen);
  }
}

function callbackReturnsFetchResponse(
  sourceCode: SourceCode,
  callback: ESTree.Expression | ESTree.SpreadElement,
  seen: SeenSet,
  parameterIsResponse: boolean
): boolean {
  if (callback.type === 'SpreadElement') return false;
  const fn = unwrap(callback);
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return false;
  const parameterName = parameterIdentifier(fn.params[0])?.name ?? null;
  const isResponseExpression = (expression: ESTree.Expression): boolean => {
    const target = unwrap(expression);
    if (parameterName !== null && target.type === 'Identifier' && target.name === parameterName) {
      return parameterIsResponse;
    }
    return isFetchResponse(sourceCode, expression, seen);
  };
  if (fn.body.type !== 'BlockStatement') {
    return isResponseExpression(fn.body as ESTree.Expression);
  }
  let returnCount = 0;
  let allReturnResponses = true;
  const visit = (node: ESTree.Node) => {
    if (!allReturnResponses) return;
    if (node !== fn && isFunctionNode(node)) return;
    if (node.type === 'ReturnStatement') {
      returnCount += 1;
      if (node.argument === null || !isResponseExpression(node.argument)) {
        allReturnResponses = false;
      }
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(fn.body);
  return returnCount > 0 && allReturnResponses;
}

function isNullishArgument(
  sourceCode: SourceCode,
  argument: ESTree.Expression | ESTree.SpreadElement | undefined
): boolean {
  if (argument === undefined) return true;
  if (argument.type === 'SpreadElement') return false;
  const target = unwrap(argument);
  if (target.type === 'Literal') return target.value === null;
  if (target.type === 'Identifier' && target.name === 'undefined') {
    return isGlobalIdentifier(sourceCode, target, 'undefined');
  }
  return target.type === 'UnaryExpression' && target.operator === 'void';
}

function sameFileFunctionForVariable(variable: Variable): FunctionNode | null {
  for (const definition of variable.defs) {
    if (
      definition.type === 'FunctionName' &&
      isNode(definition.node) &&
      isFunctionNode(definition.node)
    ) {
      const fn = definition.node as FunctionNode;
      if ((fn as { body?: unknown }).body != null) return fn;
    }
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      const init = unwrap(definition.node.init);
      if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') {
        return init;
      }
    }
  }
  return null;
}

function calleeSameFileFunction(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): FunctionNode | null {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || !hasUserDefinition(variable)) return null;
  return sameFileFunctionForVariable(variable);
}

function calleeIsExternalNamedFunction(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== name) return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || !hasUserDefinition(variable)) return true;
  return sameFileFunctionForVariable(variable) === null;
}

function calleeIsFetchWithTimeout(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return calleeIsExternalNamedFunction(sourceCode, expression, 'fetchWithTimeout');
}

function calleeIsFetchWithinBudget(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return calleeIsExternalNamedFunction(sourceCode, expression, 'fetchWithinBudget');
}

function calleeIsPostWeb(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return calleeIsExternalNamedFunction(sourceCode, expression, 'postWeb');
}

function isServiceBindingIdentifier(name: string): boolean {
  return (
    name === 'binding' ||
    name === 'bindings' ||
    name === 'BINDING' ||
    /Binding$/.test(name) ||
    /^binding[A-Z]/.test(name)
  );
}

function isServiceBindingObject(expression: ESTree.Expression, seen: Set<ESTree.Node>): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  switch (target.type) {
    case 'Identifier':
      return isServiceBindingIdentifier(target.name);
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      if (property !== null && isServiceBindingIdentifier(property)) return true;
      const object = unwrap(target.object as ESTree.Expression);
      if (object.type === 'Identifier' && (object.name === 'env' || object.name === 'bindings')) {
        return true;
      }
      const nextSeen = new Set(seen);
      nextSeen.add(target);
      return isServiceBindingObject(object, nextSeen);
    }
    case 'LogicalExpression':
      return (
        isServiceBindingObject(target.left, seen) || isServiceBindingObject(target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        isServiceBindingObject(target.consequent, seen) ||
        isServiceBindingObject(target.alternate, seen)
      );
    default:
      return false;
  }
}

function calleeIsServiceBindingFetch(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression' || memberPropertyName(target) !== 'fetch') return false;
  return isServiceBindingObject(target.object as ESTree.Expression, new Set());
}

function functionReturnsFetchResponse(
  sourceCode: SourceCode,
  fn: FunctionNode,
  seen: SeenSet
): boolean {
  if (seen.has(fn)) return false;
  const nextSeen = new Set(seen);
  nextSeen.add(fn);
  if (fn.body.type !== 'BlockStatement') {
    return isFetchResponse(sourceCode, fn.body as ESTree.Expression, nextSeen);
  }
  let tainted = false;
  const visit = (node: ESTree.Node) => {
    if (tainted) return;
    if (node !== fn && isFunctionNode(node)) return;
    if (node.type === 'ReturnStatement') {
      if (node.argument !== null && isFetchResponse(sourceCode, node.argument, nextSeen)) {
        tainted = true;
      }
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(fn.body);
  return tainted;
}

function isPostWebResult(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      return variableWriteExpressions(variable).some(candidate =>
        isPostWebResult(sourceCode, candidate, nextSeen)
      );
    }
    case 'AwaitExpression':
      return isPostWebResult(sourceCode, target.argument, seen);
    case 'CallExpression':
      return calleeIsPostWeb(sourceCode, target.callee);
    case 'LogicalExpression':
      if (target.operator === '&&') return isPostWebResult(sourceCode, target.right, seen);
      return (
        isPostWebResult(sourceCode, target.left, seen) ||
        isPostWebResult(sourceCode, target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        isPostWebResult(sourceCode, target.consequent, seen) ||
        isPostWebResult(sourceCode, target.alternate, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isPostWebResult(sourceCode, last, seen);
    }
    case 'AssignmentExpression':
      return isPostWebResult(sourceCode, target.right, seen);
    default:
      return false;
  }
}

type PromiseCombinatorMethod = 'all' | 'allSettled';

type PromiseCombinatorElement = {
  readonly method: PromiseCombinatorMethod;
  readonly element: ESTree.Expression;
};

function simpleVariableWriteExpressions(variable: Variable): ESTree.Expression[] {
  const expressions: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.id.type === 'Identifier' &&
      definition.node.init !== null
    ) {
      expressions.push(definition.node.init);
    }
  }
  for (const reference of variable.references) {
    if (!reference.isWrite() || reference.init) continue;
    const identifier = reference.identifier as ESTree.Node;
    const parent = identifier.parent;
    if (parent?.type === 'AssignmentExpression' && parent.left === identifier) {
      expressions.push(parent.right);
    }
  }
  return expressions;
}

function resolvePromiseCombinatorCall(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet
): { method: PromiseCombinatorMethod; call: ESTree.CallExpression } | null {
  const target = unwrap(expression);
  switch (target.type) {
    case 'AwaitExpression':
      return resolvePromiseCombinatorCall(sourceCode, target.argument, seen);
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return null;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      for (const candidate of simpleVariableWriteExpressions(variable)) {
        const resolved = resolvePromiseCombinatorCall(sourceCode, candidate, nextSeen);
        if (resolved !== null) return resolved;
      }
      return null;
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type !== 'MemberExpression') return null;
      const method = memberPropertyName(callee);
      if (method !== 'all' && method !== 'allSettled') return null;
      if (!isGlobalIdentifier(sourceCode, callee.object as ESTree.Expression, 'Promise'))
        return null;
      return { method, call: target };
    }
    default:
      return null;
  }
}

function combinatorArrayElement(
  call: ESTree.CallExpression,
  index: number
): ESTree.Expression | null {
  const argument = call.arguments[0];
  if (argument === undefined || argument.type === 'SpreadElement') return null;
  const array = unwrap(argument);
  if (array.type !== 'ArrayExpression') return null;
  const element = array.elements[index];
  if (element === undefined || element === null || element.type === 'SpreadElement') return null;
  return element;
}

function patternContainsNode(root: ESTree.Node, target: ESTree.Node): boolean {
  if (root === target) return true;
  for (const child of childNodes(root)) {
    if (patternContainsNode(child, target)) return true;
  }
  return false;
}

function arrayPatternVariableIndex(
  pattern: ESTree.ArrayPattern,
  variable: Variable
): number | null {
  for (let index = 0; index < pattern.elements.length; index += 1) {
    const element = pattern.elements[index];
    if (element === null || element === undefined) continue;
    if (
      variable.identifiers.some(identifier =>
        patternContainsNode(element, identifier as ESTree.Node)
      )
    ) {
      return index;
    }
  }
  return null;
}

function destructuredCombinatorElement(
  sourceCode: SourceCode,
  variable: Variable,
  seen: SeenSet
): PromiseCombinatorElement | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') continue;
    const declarator = definition.node;
    if (declarator.init === null || declarator.id.type !== 'ArrayPattern') continue;
    const index = arrayPatternVariableIndex(declarator.id, variable);
    if (index === null) continue;
    const combinator = resolvePromiseCombinatorCall(sourceCode, declarator.init, seen);
    if (combinator === null) continue;
    const element = combinatorArrayElement(combinator.call, index);
    if (element === null) continue;
    return { method: combinator.method, element };
  }
  return null;
}

function combinatorElementAccess(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet
): PromiseCombinatorElement | null {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return null;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      const destructured = destructuredCombinatorElement(sourceCode, variable, nextSeen);
      if (destructured !== null) return destructured;
      for (const candidate of simpleVariableWriteExpressions(variable)) {
        const accessed = combinatorElementAccess(sourceCode, candidate, nextSeen);
        if (accessed !== null) return accessed;
      }
      return null;
    }
    case 'MemberExpression': {
      if (!target.computed) return null;
      const property = unwrap(target.property as ESTree.Expression);
      if (property.type !== 'Literal' || typeof property.value !== 'number') return null;
      const index = property.value;
      if (!Number.isInteger(index) || index < 0) return null;
      const combinator = resolvePromiseCombinatorCall(
        sourceCode,
        target.object as ESTree.Expression,
        seen
      );
      if (combinator === null) return null;
      const element = combinatorArrayElement(combinator.call, index);
      if (element === null) return null;
      return { method: combinator.method, element };
    }
    default:
      return null;
  }
}

function isFetchResponse(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      if (thenCallbackParameterIsFetchResponse(sourceCode, variable, nextSeen)) return true;
      const destructured = destructuredCombinatorElement(sourceCode, variable, nextSeen);
      if (destructured !== null && destructured.method === 'all') {
        return isFetchResponse(sourceCode, destructured.element, nextSeen);
      }
      return variableWriteExpressions(variable).some(candidate =>
        isFetchResponse(sourceCode, candidate, nextSeen)
      );
    }
    case 'AwaitExpression':
      return isFetchResponse(sourceCode, target.argument, seen);
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      if (property === 'response') {
        return isPostWebResult(sourceCode, target.object as ESTree.Expression, seen);
      }
      if (property === 'value') {
        const settled = combinatorElementAccess(
          sourceCode,
          target.object as ESTree.Expression,
          seen
        );
        return (
          settled !== null &&
          settled.method === 'allSettled' &&
          isFetchResponse(sourceCode, settled.element, seen)
        );
      }
      const indexed = combinatorElementAccess(sourceCode, target, seen);
      return (
        indexed !== null &&
        indexed.method === 'all' &&
        isFetchResponse(sourceCode, indexed.element, seen)
      );
    }
    case 'CallExpression': {
      if (calleeIsGlobalFetch(sourceCode, target.callee)) return true;
      if (calleeIsFetchWithTimeout(sourceCode, target.callee)) return true;
      if (calleeIsFetchWithinBudget(sourceCode, target.callee)) return true;
      if (calleeIsServiceBindingFetch(target.callee)) return true;
      const helper = calleeSameFileFunction(sourceCode, target.callee);
      if (helper !== null && functionReturnsFetchResponse(sourceCode, helper, seen)) return true;
      const callee = unwrap(target.callee);
      if (callee.type !== 'MemberExpression') return false;
      const method = memberPropertyName(callee);
      if (method === 'clone' || method === 'finally' || method === 'catch') {
        return isFetchResponse(sourceCode, callee.object as ESTree.Expression, seen);
      }
      if (method === 'then') {
        const objectIsResponse = isFetchResponse(
          sourceCode,
          callee.object as ESTree.Expression,
          seen
        );
        const callback = target.arguments[0];
        if (isNullishArgument(sourceCode, callback)) return objectIsResponse;
        return (
          callback !== undefined &&
          callbackReturnsFetchResponse(sourceCode, callback, seen, objectIsResponse)
        );
      }
      return false;
    }
    case 'LogicalExpression':
      if (target.operator === '&&') return isFetchResponse(sourceCode, target.right, seen);
      return (
        isFetchResponse(sourceCode, target.left, seen) ||
        isFetchResponse(sourceCode, target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        isFetchResponse(sourceCode, target.consequent, seen) ||
        isFetchResponse(sourceCode, target.alternate, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isFetchResponse(sourceCode, last, seen);
    }
    case 'AssignmentExpression':
      return isFetchResponse(sourceCode, target.right, seen);
    default:
      return false;
  }
}

function isCalleeOfCall(member: ESTree.MemberExpression): boolean {
  let current: ESTree.Node = member;
  for (;;) {
    const parent = current.parent;
    if (parent == null) return false;
    if (transparentExpression(parent) === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'CallExpression') return parent.callee === current;
    return false;
  }
}

/**
 * Forbid unbounded whole-body reads (`json`, `text`, `arrayBuffer`, `blob`,
 * `formData`, `bytes`) on outbound fetch, `fetchWithinBudget`, and
 * service-binding responses; read `response.body` through
 * `readBoundedJsonBody`, `readBoundedBytes`, `readBoundedStream`, or a service's
 * bounded text reader instead so a large or slow upstream body cannot buffer
 * unbounded bytes.
 */
export const noUnboundedBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded whole-body reads on outbound fetch, fetchWithinBudget, and service-binding response objects; read response.body through bounded stream helpers instead.',
    },
    messages: {
      noUnboundedBodyRead:
        'Reading an outbound response with .{{method}}() buffers an unbounded body; read response.body with readBoundedJsonBody, readBoundedBytes, or readBoundedStream instead.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const method = memberPropertyName(node);
        if (method === null || !UNBOUNDED_BODY_READ_METHODS.has(method)) return;
        if (!isCalleeOfCall(node)) return;
        if (!isFetchResponse(context.sourceCode, node.object as ESTree.Expression)) return;
        context.report({
          node,
          messageId: 'noUnboundedBodyRead',
          data: { method },
        });
      },
    };
  },
});
