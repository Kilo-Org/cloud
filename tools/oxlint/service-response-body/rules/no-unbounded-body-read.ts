import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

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

function calleeIsGlobalFetch(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return isGlobalIdentifier(sourceCode, target, 'fetch');
    case 'MemberExpression': {
      if (memberPropertyName(target) !== 'fetch') return false;
      const object = unwrap(target.object as ESTree.Expression);
      return isGlobalIdentifier(sourceCode, object, 'globalThis');
    }
    case 'LogicalExpression':
      return (
        calleeIsGlobalFetch(sourceCode, target.left) ||
        calleeIsGlobalFetch(sourceCode, target.right)
      );
    case 'ConditionalExpression':
      return (
        calleeIsGlobalFetch(sourceCode, target.consequent) ||
        calleeIsGlobalFetch(sourceCode, target.alternate)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && calleeIsGlobalFetch(sourceCode, last);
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
  seen: Set<Variable>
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
  seen: Set<Variable>,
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

function isFetchResponse(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      if (thenCallbackParameterIsFetchResponse(sourceCode, variable, nextSeen)) return true;
      return variableWriteExpressions(variable).some(candidate =>
        isFetchResponse(sourceCode, candidate, nextSeen)
      );
    }
    case 'AwaitExpression':
      return isFetchResponse(sourceCode, target.argument, seen);
    case 'CallExpression': {
      if (calleeIsGlobalFetch(sourceCode, target.callee)) return true;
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
 * `formData`, `bytes`) on fetch responses; read `response.body` through
 * `readBoundedJsonBody`, `readBoundedBytes`, or `readBoundedStream` instead so a
 * large or slow upstream body cannot buffer unbounded bytes.
 */
export const noUnboundedBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded whole-body reads on fetch response objects; read response.body through bounded stream helpers instead.',
    },
    messages: {
      noUnboundedBodyRead:
        'Reading a fetch response with .{{method}}() buffers an unbounded body; read response.body with readBoundedJsonBody, readBoundedBytes, or readBoundedStream instead.',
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
