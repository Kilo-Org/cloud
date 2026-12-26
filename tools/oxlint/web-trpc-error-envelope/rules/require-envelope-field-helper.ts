import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const ENVELOPE_FIELDS = new Set(['code', 'message', 'upstreamCode', 'httpStatus']);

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

function isErrorName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'err' || lower.includes('error');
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

function isCatchParameter(sourceCode: SourceCode, identifier: ESTree.IdentifierReference): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  return (
    variable !== null &&
    variable.defs.some(definition => (definition as { type: string }).type === 'CatchClause')
  );
}

function isErrorExpression(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const identifier = target as unknown as ESTree.IdentifierReference;
    return isErrorName(target.name) || isCatchParameter(sourceCode, identifier);
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    return property !== null && isErrorName(property);
  }
  return false;
}

/**
 * Whether the receiver of `.data` is an error expression, directly
 * (`error.data`) or server-shaped (`error.shape.data`).
 */
function isErrorEnvelopeReceiver(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'shape') {
    return isErrorExpression(sourceCode, target.object as ESTree.Expression);
  }
  return isErrorExpression(sourceCode, target);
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

/**
 * Require web cloud-agent-next production code to read tRPC error fields
 * through the shared envelope helpers so both direct `data` and serialized
 * `shape.data` envelopes are handled consistently.
 */
export const requireEnvelopeFieldHelperRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow flat reads of .data.code, .data.message, .data.upstreamCode, and .data.httpStatus on error expressions in web cloud-agent-next production code; use the shared envelope-aware helpers instead.',
    },
    messages: {
      requireEnvelopeFieldHelper:
        'Read tRPC error fields through readTrpcErrorEnvelopeField(), readCloudAgentErrorFields(), or getQueryErrorCode() instead of reading flat `data.{{field}}`; the helpers handle both `data` and shaped `shape.data` envelopes.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const field = memberPropertyName(node);
        if (field === null || !ENVELOPE_FIELDS.has(field)) {
          return;
        }
        const dataMember = unwrap(node.object as ESTree.Expression);
        if (dataMember.type !== 'MemberExpression' || memberPropertyName(dataMember) !== 'data') {
          return;
        }
        const receiver = dataMember.object as ESTree.Expression;
        if (isSafeParseResult(context.sourceCode, receiver)) {
          return;
        }
        if (!isErrorEnvelopeReceiver(context.sourceCode, receiver)) {
          return;
        }
        if (isWriteTarget(node)) {
          return;
        }
        context.report({
          node,
          messageId: 'requireEnvelopeFieldHelper',
          data: { field },
        });
      },
    };
  },
});
