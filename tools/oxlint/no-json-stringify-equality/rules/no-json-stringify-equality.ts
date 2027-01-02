import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);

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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function isJsonObject(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'JSON';
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  if (memberPropertyName(target) !== 'JSON') {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isJsonStringifyCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  return (
    target.type === 'MemberExpression' &&
    memberPropertyName(target) === 'stringify' &&
    isJsonObject(target.object as ESTree.Expression)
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

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  if (variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  if (definition?.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') {
    return null;
  }
  const declarator = definition.node;
  if (declarator.id.type !== 'Identifier' || declarator.init === null) return null;
  return declarator;
}

function isSingleAssignment(variable: Variable): boolean {
  return variable.references.every(reference => reference.init || !reference.isWrite());
}

function isJsonStringifyExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    return isJsonStringifyCallee(target.callee);
  }
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || visited.has(variable)) return false;
  const declarator = variableDeclarator(variable);
  if (declarator === null || !isSingleAssignment(variable)) return false;
  visited.add(variable);
  return isJsonStringifyExpression(sourceCode, declarator.init as ESTree.Expression, visited);
}

/**
 * Disallow equality comparisons between two JSON.stringify() expressions,
 * including single-assignment aliases of serialized snapshots; serializing
 * both operands ties equality to object key order and drops non-JSON values.
 */
export const noJsonStringifyEqualityRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow equality comparisons between two JSON.stringify() calls; compare values structurally so key order and undefined values do not change the result.',
    },
    messages: {
      pairedJsonStringifyEquality:
        'Compare values with a structural equality helper instead of two JSON.stringify() calls; serialization depends on key order and drops undefined values.',
    },
  },
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) return;
        if (
          !isJsonStringifyExpression(context.sourceCode, node.left) ||
          !isJsonStringifyExpression(context.sourceCode, node.right)
        ) {
          return;
        }
        context.report({ node, messageId: 'pairedJsonStringifyEquality' });
      },
    };
  },
});
