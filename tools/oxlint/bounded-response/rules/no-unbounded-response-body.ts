import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const UNBOUNDED_BODY_METHODS = new Set([
  'text',
  'json',
  'arrayBuffer',
  'bytes',
  'blob',
  'formData',
]);

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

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
        current = (current as { readonly expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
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

function typeReferenceIsResponse(node: ESTree.Node | null | undefined): boolean {
  if (node === null || node === undefined) return false;
  switch (node.type) {
    case 'TSParenthesizedType':
      return typeReferenceIsResponse(
        (node as unknown as { readonly typeAnnotation: ESTree.Node }).typeAnnotation
      );
    case 'TSUnionType':
    case 'TSIntersectionType':
      return node.types.some(type => typeReferenceIsResponse(type));
    case 'TSTypeReference': {
      const typeName = node.typeName;
      if (typeName.type === 'Identifier') return typeName.name === 'Response';
      if (typeName.type === 'TSQualifiedName') {
        return (
          typeName.left.type === 'Identifier' &&
          typeName.left.name === 'globalThis' &&
          typeName.right.type === 'Identifier' &&
          typeName.right.name === 'Response'
        );
      }
      return false;
    }
    default:
      return false;
  }
}

function identifierHasResponseAnnotation(identifier: ESTree.Node | null | undefined): boolean {
  if (identifier === null || identifier === undefined) return false;
  if (identifier.type !== 'Identifier') return false;
  const typeAnnotation = (
    identifier as unknown as {
      readonly typeAnnotation?: { readonly typeAnnotation?: ESTree.Node } | null;
    }
  ).typeAnnotation;
  return typeReferenceIsResponse(typeAnnotation?.typeAnnotation);
}

function hasResponseTypeAssertion(expression: ESTree.Expression): boolean {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = (current as { readonly expression: ESTree.Expression }).expression;
        continue;
      case 'TSAsExpression':
      case 'TSTypeAssertion': {
        const assertion = current as unknown as {
          readonly expression: ESTree.Expression;
          readonly typeAnnotation?: ESTree.Node;
        };
        if (typeReferenceIsResponse(assertion.typeAnnotation)) return true;
        current = assertion.expression;
        continue;
      }
      default:
        return false;
    }
  }
}

function isStaticResponseObject(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return target.name === 'Response';
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'Response') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isFetchCall(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name === 'fetch';
  if (target.type !== 'MemberExpression') return false;
  return memberPropertyName(target) === 'fetch';
}

function collectReturnExpressions(
  node: ESTree.Node,
  visitorKeys: Readonly<Record<string, readonly string[]>>,
  returns: ESTree.Expression[]
): void {
  if (isFunctionNode(node)) return;
  if (node.type === 'ReturnStatement') {
    if (node.argument !== null) returns.push(node.argument);
    return;
  }
  const keys = visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) collectReturnExpressions(item, visitorKeys, returns);
      }
    } else if (isNode(child)) {
      collectReturnExpressions(child, visitorKeys, returns);
    }
  }
}

function callbackReturnedExpressions(
  callback: ESTree.Expression | ESTree.SpreadElement,
  visitorKeys: Readonly<Record<string, readonly string[]>>
): ESTree.Expression[] {
  if (callback.type === 'SpreadElement' || !isFunctionNode(callback)) return [];
  if (callback.body.type !== 'BlockStatement') return [callback.body];
  const returns: ESTree.Expression[] = [];
  collectReturnExpressions(callback.body, visitorKeys, returns);
  return returns;
}

function enclosingFunction(node: ESTree.Node): FunctionNode | null {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (isFunctionNode(current)) return current;
    current = current.parent;
  }
  return null;
}

function thenReceiverOfCallback(callback: FunctionNode): ESTree.Expression | null {
  const parent = callback.parent;
  if (parent === null || parent === undefined || parent.type !== 'CallExpression') return null;
  if (parent.arguments[0] !== callback) return null;
  const callee = unwrap(parent.callee);
  if (callee.type !== 'MemberExpression') return null;
  if (memberPropertyName(callee) !== 'then') return null;
  return callee.object as ESTree.Expression;
}

/**
 * Determine whether an expression evaluates to an upstream HTTP Response
 * whose body would be consumed without a size bound.
 */
function isResponseExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  assignments: ReadonlyMap<Variable, readonly ESTree.Expression[]>,
  seen: Set<Variable>,
  seenNodes: Set<ESTree.Node>
): boolean {
  if (hasResponseTypeAssertion(expression)) return true;
  const target = unwrap(expression);
  if (seenNodes.has(target)) return false;
  seenNodes.add(target);
  switch (target.type) {
    case 'AwaitExpression':
      return isResponseExpression(sourceCode, target.argument, assignments, seen, seenNodes);
    case 'ConditionalExpression':
      return (
        isResponseExpression(sourceCode, target.consequent, assignments, seen, seenNodes) ||
        isResponseExpression(sourceCode, target.alternate, assignments, seen, seenNodes)
      );
    case 'LogicalExpression':
      return (
        isResponseExpression(sourceCode, target.left, assignments, seen, seenNodes) ||
        isResponseExpression(sourceCode, target.right, assignments, seen, seenNodes)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return (
        last !== undefined && isResponseExpression(sourceCode, last, assignments, seen, seenNodes)
      );
    }
    case 'AssignmentExpression':
      return isResponseExpression(sourceCode, target.right, assignments, seen, seenNodes);
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (isFetchCall(callee)) return true;
      if (callee.type !== 'MemberExpression') return false;
      const method = memberPropertyName(callee);
      if (method === null) return false;
      const receiver = callee.object as ESTree.Expression;
      if (method === 'clone') {
        return isResponseExpression(sourceCode, receiver, assignments, seen, seenNodes);
      }
      if (method === 'then') {
        const callback = target.arguments[0];
        if (callback === undefined) return false;
        const returns = callbackReturnedExpressions(callback, sourceCode.visitorKeys);
        return returns.some(returned =>
          isResponseExpression(sourceCode, returned, assignments, new Set(seen), new Set())
        );
      }
      return false;
    }
    case 'Identifier': {
      if (target.name === 'Response') return false;
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null) return false;
      if (seen.has(variable)) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      for (const definition of variable.defs) {
        if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
          if (identifierHasResponseAnnotation(definition.node.id)) return true;
          const init = definition.node.init;
          if (
            init !== null &&
            isResponseExpression(sourceCode, init, assignments, nextSeen, new Set(seenNodes))
          ) {
            return true;
          }
        }
        if (definition.type === 'Parameter') {
          const identifiers = variable.identifiers;
          if (
            identifiers.length > 0 &&
            identifiers.some(identifier => identifierHasResponseAnnotation(identifier))
          ) {
            return true;
          }
          const identifierNode = identifiers[0];
          if (identifierNode !== undefined) {
            const fn = enclosingFunction(identifierNode);
            if (fn !== null) {
              const receiver = thenReceiverOfCallback(fn);
              if (
                receiver !== null &&
                isResponseExpression(
                  sourceCode,
                  receiver,
                  assignments,
                  new Set(seen),
                  new Set(seenNodes)
                )
              ) {
                return true;
              }
            }
          }
        }
      }
      const assigned = assignments.get(variable);
      if (assigned !== undefined) {
        return assigned.some(value =>
          isResponseExpression(sourceCode, value, assignments, nextSeen, new Set(seenNodes))
        );
      }
      return false;
    }
    default:
      return false;
  }
}

/**
 * Require service code to read upstream HTTP Response bodies through bounded
 * stream helpers instead of unbounded .text(), .json(), .arrayBuffer(),
 * .bytes(), .blob(), or .formData() calls.
 */
export const noUnboundedResponseBodyRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow zero-argument unbounded body reads (.text(), .json(), .arrayBuffer(), .bytes(), .blob(), .formData()) on upstream HTTP Response values; use bounded stream helpers instead.',
    },
    messages: {
      noUnboundedResponseBody:
        'Read upstream response bodies through a bounded helper (for example readBoundedJsonBody or readBoundedBytes) instead of an unbounded .{{method}}() call.',
    },
  },
  createOnce(context) {
    const assignments = new Map<Variable, ESTree.Expression[]>();

    const recordAssignment = (expression: ESTree.AssignmentExpression): void => {
      if (expression.left.type !== 'Identifier') return;
      const variable = resolveVariable(
        context.sourceCode,
        expression.left as unknown as ESTree.IdentifierReference
      );
      if (variable === null) return;
      const values = assignments.get(variable);
      if (values === undefined) {
        assignments.set(variable, [expression.right]);
      } else {
        values.push(expression.right);
      }
    };

    const collectAssignments = (
      node: ESTree.Node,
      visitorKeys: Readonly<Record<string, readonly string[]>>
    ): void => {
      if (node.type === 'AssignmentExpression') recordAssignment(node);
      const keys = visitorKeys[node.type] ?? [];
      const record = node as unknown as Record<string, unknown>;
      for (const key of keys) {
        const child = record[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            if (isNode(item)) collectAssignments(item, visitorKeys);
          }
        } else if (isNode(child)) {
          collectAssignments(child, visitorKeys);
        }
      }
    };

    return {
      'Program:exit'() {
        assignments.clear();
      },
      Program(node) {
        assignments.clear();
        collectAssignments(node, context.sourceCode.visitorKeys);
      },
      CallExpression(node) {
        if (node.arguments.length !== 0) return;
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(callee);
        if (method === null || !UNBOUNDED_BODY_METHODS.has(method)) return;
        const receiver = callee.object as ESTree.Expression;
        if (isStaticResponseObject(receiver)) return;
        if (
          !isResponseExpression(context.sourceCode, receiver, assignments, new Set(), new Set())
        ) {
          return;
        }
        context.report({
          node,
          messageId: 'noUnboundedResponseBody',
          data: { method },
        });
      },
    };
  },
});
