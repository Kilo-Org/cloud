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

function isGlobalOrImported(variable: Variable | null): boolean {
  if (variable === null || !hasUserDefinition(variable)) return true;
  return variable.defs.every(
    definition => (definition as { type: string }).type === 'ImportBinding'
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

function calleeIsFetchWithTimeout(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      if (target.name !== 'fetchWithTimeout') return false;
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      return isGlobalOrImported(variable);
    }
    case 'MemberExpression':
      return memberPropertyName(target) === 'fetchWithTimeout';
    case 'LogicalExpression':
      return (
        calleeIsFetchWithTimeout(sourceCode, target.left) ||
        calleeIsFetchWithTimeout(sourceCode, target.right)
      );
    case 'ConditionalExpression':
      return (
        calleeIsFetchWithTimeout(sourceCode, target.consequent) ||
        calleeIsFetchWithTimeout(sourceCode, target.alternate)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && calleeIsFetchWithTimeout(sourceCode, last);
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

function isRequestTypeNode(node: ESTree.Node): boolean {
  const typed = node as { type?: unknown; typeName?: unknown; types?: unknown };
  if (typed.type === 'TSTypeReference') {
    const typeName = typed.typeName;
    if (!isNode(typeName)) return false;
    const name = typeName as { type?: unknown; name?: unknown };
    if (name.type === 'Identifier') return name.name === 'Request';
    if (name.type === 'TSQualifiedName') {
      return (name as { right?: { name?: unknown } }).right?.name === 'Request';
    }
    return false;
  }
  if (typed.type === 'TSUnionType') {
    return (
      Array.isArray(typed.types) &&
      typed.types.some(item => isNode(item) && isRequestTypeNode(item))
    );
  }
  return false;
}

function hasRequestTypeAnnotation(identifier: ESTree.Node): boolean {
  const target = identifier.type === 'AssignmentPattern' ? identifier.left : identifier;
  if (target.type !== 'Identifier') return false;
  const annotation = (target as { typeAnnotation?: unknown }).typeAnnotation;
  if (!isNode(annotation)) return false;
  const typeNode = (annotation as { typeAnnotation?: unknown }).typeAnnotation;
  return isNode(typeNode) && isRequestTypeNode(typeNode);
}

function patternIdentifierName(pattern: unknown): string | null {
  if (!isNode(pattern)) return null;
  if (pattern.type === 'Identifier') return pattern.name;
  if (pattern.type === 'AssignmentPattern') {
    return patternIdentifierName((pattern as { left?: unknown }).left);
  }
  if (pattern.type === 'RestElement') {
    return patternIdentifierName((pattern as { argument?: unknown }).argument);
  }
  return null;
}

function variablesIdentifiers(variable: Variable): ESTree.Node[] {
  const identifiers: ESTree.Node[] = variable.identifiers.map(
    identifier => identifier as unknown as ESTree.Node
  );
  const names = new Set<string>();
  for (const identifier of identifiers) {
    const name = patternIdentifierName(identifier);
    if (name !== null) names.add(name);
  }
  for (const definition of variable.defs) {
    const candidate = definition as { name?: unknown; node?: unknown };
    if (isNode(candidate.name)) {
      identifiers.push(candidate.name);
      const name = patternIdentifierName(candidate.name);
      if (name !== null) names.add(name);
    }
    if (!isNode(candidate.node)) continue;
    if (candidate.node.type === 'VariableDeclarator') {
      const id = (candidate.node as { id?: unknown }).id;
      if (isNode(id)) {
        identifiers.push(id);
        const name = patternIdentifierName(id);
        if (name !== null) names.add(name);
      }
    } else if (isFunctionNode(candidate.node)) {
      const params = (candidate.node as { params?: readonly unknown[] }).params ?? [];
      for (const parameter of params) {
        if (!isNode(parameter)) continue;
        const name = patternIdentifierName(parameter);
        if (name !== null && names.has(name)) identifiers.push(parameter);
      }
    }
  }
  return identifiers;
}

function variableIsRequestTyped(variable: Variable): boolean {
  return variablesIdentifiers(variable).some(identifier => hasRequestTypeAnnotation(identifier));
}

function thenCallbackParameterIsHttpObject(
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
    return isHttpObject(sourceCode, callee.object as ESTree.Expression, seen);
  }
}

function callbackReturnsHttpObject(
  sourceCode: SourceCode,
  callback: ESTree.Expression | ESTree.SpreadElement,
  seen: Set<Variable>,
  parameterIsHttp: boolean
): boolean {
  if (callback.type === 'SpreadElement') return false;
  const fn = unwrap(callback);
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return false;
  const parameterName = parameterIdentifier(fn.params[0])?.name ?? null;
  const isHttpExpression = (expression: ESTree.Expression): boolean => {
    const target = unwrap(expression);
    if (parameterName !== null && target.type === 'Identifier' && target.name === parameterName) {
      return parameterIsHttp;
    }
    return isHttpObject(sourceCode, expression, seen);
  };
  if (fn.body.type !== 'BlockStatement') {
    return isHttpExpression(fn.body as ESTree.Expression);
  }
  let returnCount = 0;
  let allReturnHttp = true;
  const visit = (node: ESTree.Node) => {
    if (!allReturnHttp) return;
    if (node !== fn && isFunctionNode(node)) return;
    if (node.type === 'ReturnStatement') {
      returnCount += 1;
      if (node.argument === null || !isHttpExpression(node.argument)) {
        allReturnHttp = false;
      }
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(fn.body);
  return returnCount > 0 && allReturnHttp;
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

function isNewRequestExpression(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'NewExpression') return false;
  const callee = unwrap(target.callee as ESTree.Expression);
  if (callee.type === 'Identifier') {
    if (callee.name !== 'Request') return false;
    const variable = resolveVariable(sourceCode, callee as unknown as ESTree.IdentifierReference);
    return isGlobalOrImported(variable);
  }
  return callee.type === 'MemberExpression' && memberPropertyName(callee) === 'Request';
}

function isHttpObject(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return false;
      if (variableIsRequestTyped(variable)) return true;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      if (thenCallbackParameterIsHttpObject(sourceCode, variable, nextSeen)) return true;
      return variableWriteExpressions(variable).some(candidate =>
        isHttpObject(sourceCode, candidate, nextSeen)
      );
    }
    case 'AwaitExpression':
      return isHttpObject(sourceCode, target.argument, seen);
    case 'NewExpression':
      return isNewRequestExpression(sourceCode, target);
    case 'CallExpression': {
      if (
        calleeIsGlobalFetch(sourceCode, target.callee) ||
        calleeIsFetchWithTimeout(sourceCode, target.callee)
      ) {
        return true;
      }
      const callee = unwrap(target.callee);
      if (callee.type !== 'MemberExpression') return false;
      const method = memberPropertyName(callee);
      if (method === 'clone' || method === 'finally' || method === 'catch') {
        return isHttpObject(sourceCode, callee.object as ESTree.Expression, seen);
      }
      if (method === 'then') {
        const objectIsHttp = isHttpObject(sourceCode, callee.object as ESTree.Expression, seen);
        const callback = target.arguments[0];
        if (isNullishArgument(sourceCode, callback)) return objectIsHttp;
        return (
          callback !== undefined &&
          callbackReturnsHttpObject(sourceCode, callback, seen, objectIsHttp)
        );
      }
      return false;
    }
    case 'LogicalExpression':
      if (target.operator === '&&') return isHttpObject(sourceCode, target.right, seen);
      return (
        isHttpObject(sourceCode, target.left, seen) || isHttpObject(sourceCode, target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        isHttpObject(sourceCode, target.consequent, seen) ||
        isHttpObject(sourceCode, target.alternate, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isHttpObject(sourceCode, last, seen);
    }
    case 'AssignmentExpression':
      return isHttpObject(sourceCode, target.right, seen);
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
 * `formData`, `bytes`) on HTTP responses from fetch/fetchWithTimeout and on
 * Request objects; read the body through bounded stream helpers instead so a
 * large or slow request or upstream body cannot buffer unbounded bytes.
 */
export const noUnboundedBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded whole-body reads on HTTP request and response objects; read their bodies through bounded stream helpers instead.',
    },
    messages: {
      noUnboundedBodyRead:
        'Reading an HTTP request or response with .{{method}}() buffers an unbounded body; read it with a bounded body reader instead.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const method = memberPropertyName(node);
        if (method === null || !UNBOUNDED_BODY_READ_METHODS.has(method)) return;
        if (!isCalleeOfCall(node)) return;
        if (!isHttpObject(context.sourceCode, node.object as ESTree.Expression)) return;
        context.report({
          node,
          messageId: 'noUnboundedBodyRead',
          data: { method },
        });
      },
    };
  },
});
