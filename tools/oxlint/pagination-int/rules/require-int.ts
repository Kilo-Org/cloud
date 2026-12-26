import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const PAGINATION_FIELDS = new Set(['limit', 'offset', 'page', 'pageSize']);
const RANGE_METHODS = new Set([
  'min',
  'max',
  'gt',
  'gte',
  'lt',
  'lte',
  'positive',
  'nonnegative',
  'nonpositive',
  'negative',
]);

type NumberSchemaInfo = {
  readonly isNumber: boolean;
  readonly hasInt: boolean;
  readonly hasRange: boolean;
};

const NOT_NUMBER_SCHEMA: NumberSchemaInfo = {
  isNumber: false,
  hasInt: false,
  hasRange: false,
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

function hasAnalyzableLocalDefinition(variable: Variable): boolean {
  return variable.defs.some(
    definition => definition.type === 'Variable' && definition.node.type === 'VariableDeclarator'
  );
}

function variableInitializers(variable: Variable): ESTree.Expression[] {
  const initializers: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      initializers.push(definition.node.init);
    }
  }
  return initializers;
}

function isZodImport(variable: Variable): boolean {
  return variable.defs.some(definition => {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      return false;
    }
    const source = definition.parent.source.value;
    if (typeof source !== 'string' || (source !== 'zod' && !source.startsWith('zod/'))) {
      return false;
    }
    const node = definition.node;
    if (node.type === 'ImportNamespaceSpecifier' || node.type === 'ImportDefaultSpecifier') {
      return true;
    }
    if (node.type !== 'ImportSpecifier') return false;
    const imported = node.imported;
    const name = imported.type === 'Identifier' ? imported.name : imported.value;
    return name === 'z';
  });
}

function isZodNamespace(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable !== null && variable.defs.length > 0) return isZodImport(variable);
  return target.name === 'z' || target.name === 'zod';
}

function isZodNumberFactory(sourceCode: SourceCode, receiver: ESTree.Expression): boolean {
  const target = unwrap(receiver);
  if (isZodNamespace(sourceCode, target)) return true;
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'coerce') return false;
  return isZodNamespace(sourceCode, target.object as ESTree.Expression);
}

function analyzeNumberSchema(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): NumberSchemaInfo {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return NOT_NUMBER_SCHEMA;
    if (seen.has(variable)) return NOT_NUMBER_SCHEMA;
    seen.add(variable);
    const initializers = variableInitializers(variable);
    if (initializers.length === 0) return NOT_NUMBER_SCHEMA;
    const results = initializers.map(initializer =>
      analyzeNumberSchema(sourceCode, initializer, new Set(seen))
    );
    if (results.some(result => !result.isNumber)) return NOT_NUMBER_SCHEMA;
    return {
      isNumber: true,
      hasInt: results.every(result => result.hasInt),
      hasRange: results.some(result => result.hasRange),
    };
  }
  if (target.type !== 'CallExpression') return NOT_NUMBER_SCHEMA;
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return NOT_NUMBER_SCHEMA;
  const method = memberPropertyName(callee);
  if (method === null) return NOT_NUMBER_SCHEMA;
  const receiver = callee.object as ESTree.Expression;

  if (method === 'number' && isZodNumberFactory(sourceCode, receiver)) {
    return { isNumber: true, hasInt: false, hasRange: false };
  }

  const receiverInfo = analyzeNumberSchema(sourceCode, receiver, seen);
  if (!receiverInfo.isNumber) return NOT_NUMBER_SCHEMA;
  return {
    isNumber: true,
    hasInt: receiverInfo.hasInt || method === 'int',
    hasRange: receiverInfo.hasRange || RANGE_METHODS.has(method),
  };
}

/**
 * Require bounded Zod number schemas assigned to pagination properties
 * (limit, offset, page, pageSize) to include .int() so fractional values are
 * rejected before reaching SQL LIMIT/OFFSET bounds.
 */
export const requireIntRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require .int() on bounded Zod number schemas assigned to pagination properties (limit, offset, page, pageSize).',
    },
    messages: {
      requireInt:
        'Add .int() to bounded pagination schema field {{field}} so fractional values are rejected before reaching SQL LIMIT/OFFSET bounds.',
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        if (node.kind !== 'init') return;
        if (node.parent?.type !== 'ObjectExpression') return;
        const name = propertyKeyName(node);
        if (name === null || !PAGINATION_FIELDS.has(name)) return;
        const value = node.value as ESTree.Expression;
        const info = analyzeNumberSchema(context.sourceCode, value, new Set());
        if (!info.isNumber || !info.hasRange) return;
        const hasIntConstraint = info.hasInt;
        if (!hasIntConstraint) {
          context.report({
            node,
            messageId: 'requireInt',
            data: { field: name },
          });
        }
      },
    };
  },
});
