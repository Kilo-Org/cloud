import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const UNBOUNDED_BODY_METHODS = new Set(['json', 'text', 'arrayBuffer', 'bytes', 'blob']);

type NodeWithTypeAnnotation = {
  typeAnnotation?: { typeAnnotation?: ESTree.Node } | null;
};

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
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (
    member.property.type === 'TemplateLiteral' &&
    member.property.expressions.length === 0 &&
    member.property.quasis.length === 1
  ) {
    return member.property.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function isFetchCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name === 'fetch';
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'fetch') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return (
    object.type === 'Identifier' &&
    (object.name === 'globalThis' || object.name === 'window' || object.name === 'self')
  );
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

function isResponseTypeNode(node: ESTree.Node | null | undefined): boolean {
  if (node === null || node === undefined) return false;
  switch (node.type) {
    case 'TSTypeAnnotation':
      return isResponseTypeNode(node.typeAnnotation);
    case 'TSTypeReference': {
      const typeName = node.typeName;
      if (typeName.type === 'Identifier') return typeName.name === 'Response';
      if (typeName.type === 'TSQualifiedName') {
        return (
          typeName.right.name === 'Response' &&
          typeName.left.type === 'Identifier' &&
          typeName.left.name === 'globalThis'
        );
      }
      return false;
    }
    case 'TSUnionType':
      return node.types.some(type => isResponseTypeNode(type));
    case 'TSParenthesizedType':
      return isResponseTypeNode(node.typeAnnotation);
    default:
      return false;
  }
}

function identifierHasResponseType(node: ESTree.Identifier): boolean {
  return isResponseTypeNode((node as unknown as NodeWithTypeAnnotation).typeAnnotation);
}

function expressionIsResponse(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<object>
): boolean {
  const target = unwrap(expression);
  if (seen.has(target)) return false;
  seen.add(target);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null) return false;
      for (const definition of variable.defs) {
        if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
          const id = definition.node.id;
          if (id.type === 'Identifier' && identifierHasResponseType(id)) return true;
          const init = definition.node.init;
          if (init !== null && expressionIsResponse(sourceCode, init, seen)) return true;
        }
        if (definition.type === 'Parameter') {
          const name = (definition as { name?: ESTree.Node }).name;
          if (name?.type === 'Identifier' && identifierHasResponseType(name)) return true;
        }
      }
      return false;
    }
    case 'CallExpression':
      return isFetchCallee(target.callee);
    case 'AwaitExpression':
      return expressionIsResponse(sourceCode, target.argument, seen);
    case 'ConditionalExpression':
      return (
        expressionIsResponse(sourceCode, target.consequent, seen) ||
        expressionIsResponse(sourceCode, target.alternate, seen)
      );
    case 'LogicalExpression':
      return (
        expressionIsResponse(sourceCode, target.left, seen) ||
        expressionIsResponse(sourceCode, target.right, seen)
      );
    default:
      return false;
  }
}

/**
 * Disallow unbounded body reads on upstream HTTP responses in production code;
 * use readBoundedJsonBody(), readBoundedBytes(), readBoundedStream(), or a
 * Response-typed helper that enforces a byte cap instead.
 */
export const noUnboundedResponseBodyRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow unbounded .json(), .text(), .arrayBuffer(), .bytes(), and .blob() reads on Response-typed values and fetch() results.',
    },
    messages: {
      noUnboundedResponseBody:
        'Read this upstream response body through a bounded helper such as readBoundedJsonBody(response.body, maxBytes), readBoundedBytes(response.body, maxBytes), or readBoundedStream() instead of calling an unbounded body method directly.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (node.callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(node.callee);
        if (method === null || !UNBOUNDED_BODY_METHODS.has(method)) return;
        const receiver = node.callee.object;
        if (receiver.type === 'Super') return;
        if (!expressionIsResponse(context.sourceCode, receiver, new Set())) return;
        context.report({ node, messageId: 'noUnboundedResponseBody' });
      },
    };
  },
});
