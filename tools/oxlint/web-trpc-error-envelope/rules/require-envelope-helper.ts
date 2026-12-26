import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type PredicateFunction =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type FunctionState = {
  readonly namedPredicate: boolean;
  readonly queryPredicate: boolean;
  readonly envelopeAware: boolean;
  readonly eligibleNamedPredicate: boolean;
  readonly checksTrpcClientError: boolean;
};

const PREDICATE_NAME = /^(?:is|has|should|can|must|are|was|were)[A-Z]/;
const QUERY_PREDICATE_PROPERTIES = new Set([
  'retry',
  'retryDelay',
  'refetchInterval',
  'refetchOnWindowFocus',
  'refetchOnReconnect',
]);
const ENVELOPE_HELPERS = new Set([
  'getQueryErrorCode',
  'isRetryableQueryError',
  'isTerminalCloudAgentAccessError',
  'readTrpcErrorEnvelopeField',
  'readTrpcErrorEnvelopeData',
  'readTrpcErrorField',
  'readCloudAgentErrorCode',
  'readCloudAgentErrorFields',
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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function propertyKeyName(property: ESTree.Property): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    if (key.type === 'Identifier') return key.name;
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isFunctionNode(node: ESTree.Node): node is PredicateFunction {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isTransparentExpression(node: ESTree.Node): boolean {
  return (
    node.type === 'ParenthesizedExpression' ||
    node.type === 'ChainExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSSatisfiesExpression'
  );
}

function isErrorName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'err' || lower.includes('error');
}

function isErrorExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return isErrorName(target.name);
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    return property !== null && isErrorName(property);
  }
  return false;
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) {
      return variable;
    }
    scope = scope.upper;
  }
  return null;
}

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  if (variable.defs.length !== 1) {
    return null;
  }
  const [definition] = variable.defs;
  return definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator'
    ? definition.node
    : null;
}

function isStableVariable(variable: Variable, declarator: ESTree.VariableDeclarator): boolean {
  return (
    declarator.parent.type === 'VariableDeclaration' &&
    variable.references.every(reference => reference.init || !reference.isWrite())
  );
}

function isSafeParseResult(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visitedVariables = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    return callee.type === 'MemberExpression' && memberPropertyName(callee) === 'safeParse';
  }
  if (target.type !== 'Identifier') {
    return false;
  }
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || visitedVariables.has(variable)) {
    return false;
  }
  const declarator = variableDeclarator(variable);
  if (declarator === null || declarator.init === null || !isStableVariable(variable, declarator)) {
    return false;
  }
  visitedVariables.add(variable);
  return isSafeParseResult(sourceCode, declarator.init, visitedVariables);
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

function isWriteTarget(node: ESTree.MemberExpression): boolean {
  let current: ESTree.Node = node;
  for (;;) {
    const parent = current.parent;
    if (parent == null) {
      return false;
    }
    if (transparentExpression(parent) === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'MemberExpression' && parent.object === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'Property' && parent.value === current) {
      if (parent.parent?.type === 'ObjectPattern') {
        current = parent;
        continue;
      }
    }
    if (
      parent.type === 'ObjectPattern' &&
      parent.properties.some(property => property === current)
    ) {
      current = parent;
      continue;
    }
    if (parent.type === 'ArrayPattern' && parent.elements.some(element => element === current)) {
      current = parent;
      continue;
    }
    if (parent.type === 'RestElement' && parent.argument === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'AssignmentPattern' && parent.left === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'AssignmentExpression' && parent.left === current) {
      return true;
    }
    if (parent.type === 'UpdateExpression' && parent.argument === current) {
      return true;
    }
    if (
      parent.type === 'UnaryExpression' &&
      parent.operator === 'delete' &&
      parent.argument === current
    ) {
      return true;
    }
    if (
      (parent.type === 'ForOfStatement' || parent.type === 'ForInStatement') &&
      parent.left === current
    ) {
      return true;
    }
    return false;
  }
}

function enclosingFunction(node: ESTree.Node): PredicateFunction | null {
  let current = node.parent;
  while (current != null) {
    if (isFunctionNode(current)) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

function predicateFunctionName(node: PredicateFunction): string | null {
  if (node.type === 'FunctionDeclaration') {
    return node.id?.name ?? null;
  }
  const parent = node.parent;
  if (
    parent != null &&
    parent.type === 'VariableDeclarator' &&
    parent.init === node &&
    parent.id.type === 'Identifier'
  ) {
    return parent.id.name;
  }
  return null;
}

function hasBooleanReturnType(node: PredicateFunction): boolean {
  return node.returnType?.typeAnnotation.type === 'TSBooleanKeyword';
}

function isNamedPredicate(node: PredicateFunction): boolean {
  if (hasBooleanReturnType(node)) {
    return true;
  }
  const name = predicateFunctionName(node);
  return name !== null && PREDICATE_NAME.test(name);
}

function isQueryPredicateCallback(node: PredicateFunction): boolean {
  let child: ESTree.Node = node;
  let parent = node.parent;
  while (parent != null) {
    if (isFunctionNode(parent) || parent.type === 'Program') {
      return false;
    }
    if (parent.type === 'Property' && parent.value === child) {
      const key = propertyKeyName(parent);
      return key !== null && QUERY_PREDICATE_PROPERTIES.has(key);
    }
    if (
      !isTransparentExpression(parent) &&
      parent.type !== 'ConditionalExpression' &&
      parent.type !== 'LogicalExpression' &&
      parent.type !== 'SequenceExpression'
    ) {
      return false;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

function walkNode(root: ESTree.Node, callback: (node: ESTree.Node) => boolean | void): void {
  const visit = (node: ESTree.Node) => {
    if (node !== root && isFunctionNode(node)) {
      return;
    }
    if (callback(node) === false) {
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'parent') continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== null && typeof item === 'object' && 'type' in item) {
            visit(item as ESTree.Node);
          }
        }
      } else if (value !== null && typeof value === 'object' && 'type' in value) {
        visit(value as ESTree.Node);
      }
    }
  };
  visit(root);
}

function isEnvelopeHelperCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee as ESTree.Expression);
  if (callee.type === 'Identifier') {
    return ENVELOPE_HELPERS.has(callee.name);
  }
  if (callee.type === 'MemberExpression') {
    const name = memberPropertyName(callee);
    return name !== null && ENVELOPE_HELPERS.has(name);
  }
  return false;
}

/**
 * Whether `expression` reads the serialized `shape.data` envelope of an error,
 * e.g. `error.shape?.data` or `error.shape.data.httpStatus`.
 */
function isShapedDataRead(node: ESTree.MemberExpression): boolean {
  if (memberPropertyName(node) !== 'data' || isWriteTarget(node)) {
    return false;
  }
  const shapeMember = unwrap(node.object as ESTree.Expression);
  if (shapeMember.type !== 'MemberExpression' || memberPropertyName(shapeMember) !== 'shape') {
    return false;
  }
  return isErrorExpression(shapeMember.object as ESTree.Expression);
}

function isReflectGetCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee as ESTree.Expression);
  return (
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    callee.object.name === 'Reflect' &&
    memberPropertyName(callee) === 'get'
  );
}

function reflectGetTarget(node: ESTree.CallExpression): ESTree.Expression | null {
  if (!isReflectGetCall(node)) {
    return null;
  }
  const [target] = node.arguments;
  if (target === undefined || target.type === 'SpreadElement') {
    return null;
  }
  return unwrap(target);
}

function reflectGetPropertyName(node: ESTree.CallExpression): string | null {
  if (!isReflectGetCall(node)) {
    return null;
  }
  const property = node.arguments[1];
  if (property === undefined || property.type !== 'Literal') {
    return null;
  }
  return typeof property.value === 'string' ? property.value : null;
}

function isReflectGetErrorDataRead(sourceCode: SourceCode, node: ESTree.CallExpression): boolean {
  if (reflectGetPropertyName(node) !== 'data') {
    return false;
  }
  const target = reflectGetTarget(node);
  if (target === null || !isErrorExpression(target)) {
    return false;
  }
  return !isSafeParseResult(sourceCode, target);
}

function isShapeValueExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visitedVariables = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'shape') {
    return true;
  }
  if (target.type === 'CallExpression') {
    return reflectGetPropertyName(target) === 'shape';
  }
  if (target.type !== 'Identifier') {
    return false;
  }
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || visitedVariables.has(variable)) {
    return false;
  }
  const declarator = variableDeclarator(variable);
  if (declarator === null || declarator.init === null || !isStableVariable(variable, declarator)) {
    return false;
  }
  visitedVariables.add(variable);
  return isShapeValueExpression(sourceCode, declarator.init, visitedVariables);
}

function isShapedReflectDataRead(sourceCode: SourceCode, node: ESTree.CallExpression): boolean {
  if (reflectGetPropertyName(node) !== 'data') {
    return false;
  }
  const target = reflectGetTarget(node);
  return target !== null && isShapeValueExpression(sourceCode, target);
}

function isTrpcClientErrorNameCheck(node: ESTree.BinaryExpression): boolean {
  if (node.operator !== '===' && node.operator !== '!==') {
    return false;
  }
  const left = unwrap(node.left as ESTree.Expression);
  const right = unwrap(node.right as ESTree.Expression);
  const isNameComparison = (member: ESTree.Expression, literal: ESTree.Expression): boolean =>
    member.type === 'MemberExpression' &&
    memberPropertyName(member) === 'name' &&
    isErrorExpression(member.object as ESTree.Expression) &&
    literal.type === 'Literal' &&
    literal.value === 'TRPCClientError';
  return isNameComparison(left, right) || isNameComparison(right, left);
}

function isTrpcClientErrorInstanceof(node: ESTree.BinaryExpression): boolean {
  if (node.operator !== 'instanceof') {
    return false;
  }
  const right = unwrap(node.right as ESTree.Expression);
  if (right.type === 'Identifier') {
    return right.name === 'TRPCClientError';
  }
  if (right.type === 'MemberExpression') {
    return memberPropertyName(right) === 'TRPCClientError';
  }
  return false;
}

function isTrpcClientErrorGuardCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee as ESTree.Expression);
  if (callee.type === 'Identifier') {
    return callee.name === 'isTRPCClientError';
  }
  if (callee.type === 'MemberExpression') {
    return memberPropertyName(callee) === 'isTRPCClientError';
  }
  return false;
}

function parameterAnnotation(
  parameter: ESTree.ParamPattern
): ESTree.TSTypeAnnotation | null | undefined {
  if (parameter.type === 'TSParameterProperty') {
    return parameterAnnotation(parameter.parameter);
  }
  if (parameter.type === 'RestElement') {
    return parameter.typeAnnotation ?? parameterAnnotation(parameter.argument);
  }
  if (parameter.type === 'AssignmentPattern') {
    return parameter.typeAnnotation ?? parameter.left.typeAnnotation;
  }
  return parameter.typeAnnotation;
}

function isTrpcClientErrorTypeReference(type: ESTree.TSTypeReference): boolean {
  const { typeName } = type;
  if (typeName.type === 'Identifier') {
    return typeName.name === 'TRPCClientError';
  }
  return typeName.right.name === 'TRPCClientError';
}

function isTrpcClientErrorType(type: ESTree.TSType | null | undefined): boolean {
  if (type == null) {
    return false;
  }
  switch (type.type) {
    case 'TSTypeReference':
      return isTrpcClientErrorTypeReference(type);
    case 'TSParenthesizedType':
      return isTrpcClientErrorType(type.typeAnnotation);
    case 'TSUnionType':
      return type.types.some(isTrpcClientErrorType);
    default:
      return false;
  }
}

function isUnknownType(type: ESTree.TSType | null | undefined): boolean {
  if (type == null) {
    return false;
  }
  switch (type.type) {
    case 'TSUnknownKeyword':
      return true;
    case 'TSParenthesizedType':
      return isUnknownType(type.typeAnnotation);
    case 'TSUnionType':
      return type.types.some(isUnknownType);
    default:
      return false;
  }
}

function acceptsUnknownOrTrpcClientError(node: PredicateFunction): boolean {
  return node.params.some(parameter => {
    const annotation = parameterAnnotation(parameter)?.typeAnnotation;
    return isUnknownType(annotation) || isTrpcClientErrorType(annotation);
  });
}

function hasTrpcClientErrorReturnGuard(node: PredicateFunction): boolean {
  const returnType = node.returnType?.typeAnnotation;
  if (returnType?.type !== 'TSTypePredicate') {
    return true;
  }
  return isTrpcClientErrorType(returnType.typeAnnotation?.typeAnnotation);
}

function analyzeFunction(node: PredicateFunction, sourceCode: SourceCode): FunctionState {
  const namedPredicate = isNamedPredicate(node);
  const queryPredicate = isQueryPredicateCallback(node);
  let envelopeAware = false;
  let checksTrpcClientError = false;
  walkNode(node, current => {
    if (current.type === 'CallExpression' && isEnvelopeHelperCall(current)) {
      envelopeAware = true;
    }
    if (current.type === 'CallExpression' && isShapedReflectDataRead(sourceCode, current)) {
      envelopeAware = true;
    }
    if (current.type === 'MemberExpression' && isShapedDataRead(current)) {
      envelopeAware = true;
    }
    if (current.type === 'BinaryExpression' && isTrpcClientErrorInstanceof(current)) {
      checksTrpcClientError = true;
    }
    if (current.type === 'BinaryExpression' && isTrpcClientErrorNameCheck(current)) {
      checksTrpcClientError = true;
    }
    if (current.type === 'CallExpression' && isTrpcClientErrorGuardCall(current)) {
      checksTrpcClientError = true;
    }
  });
  const eligibleNamedPredicate =
    hasTrpcClientErrorReturnGuard(node) &&
    (acceptsUnknownOrTrpcClientError(node) || checksTrpcClientError);
  return {
    namedPredicate,
    queryPredicate,
    envelopeAware,
    eligibleNamedPredicate,
    checksTrpcClientError,
  };
}

function functionState(
  states: WeakMap<PredicateFunction, FunctionState>,
  node: PredicateFunction,
  sourceCode: SourceCode
): FunctionState {
  let state = states.get(node);
  if (state === undefined) {
    state = analyzeFunction(node, sourceCode);
    states.set(node, state);
  }
  return state;
}

/**
 * Require web tRPC query error predicates to read error envelopes through the
 * shared helpers or to inspect both flat `data` and serialized `shape.data`.
 */
export const requireEnvelopeHelperRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow web tRPC query predicates reading only the flat `error.data` envelope; use the shared envelope helpers or inspect `error.shape?.data` as well.',
    },
    messages: {
      requireEnvelopeHelper:
        'Read tRPC error envelopes through getQueryErrorCode() or the shared envelope helpers instead of only flat `error.data`; serialized errors carry fields at `error.shape?.data` and field helpers cover both envelopes.',
    },
  },
  createOnce(context) {
    const states = new WeakMap<PredicateFunction, FunctionState>();
    return {
      MemberExpression(node) {
        if (memberPropertyName(node) !== 'data') {
          return;
        }
        const receiver = unwrap(node.object as ESTree.Expression);
        if (isSafeParseResult(context.sourceCode, receiver)) {
          return;
        }
        if (!isErrorExpression(receiver)) {
          return;
        }
        if (isWriteTarget(node)) {
          return;
        }
        const fn = enclosingFunction(node);
        if (fn === null) {
          return;
        }
        const state = functionState(states, fn, context.sourceCode);
        if ((!state.namedPredicate && !state.queryPredicate) || state.envelopeAware) {
          return;
        }
        if (state.namedPredicate && !state.queryPredicate && !state.eligibleNamedPredicate) {
          return;
        }
        context.report({
          node,
          messageId: 'requireEnvelopeHelper',
        });
      },
      CallExpression(node) {
        if (!isReflectGetErrorDataRead(context.sourceCode, node)) {
          return;
        }
        const fn = enclosingFunction(node);
        if (fn === null) {
          return;
        }
        const state = functionState(states, fn, context.sourceCode);
        if (
          state.envelopeAware ||
          (!state.namedPredicate && !state.queryPredicate && !state.checksTrpcClientError)
        ) {
          return;
        }
        if (state.namedPredicate && !state.queryPredicate && !state.eligibleNamedPredicate) {
          return;
        }
        context.report({
          node,
          messageId: 'requireEnvelopeHelper',
        });
      },
    };
  },
});
