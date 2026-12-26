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
const ZOD_WRAPPER_METHODS = new Set([
  'optional',
  'nullable',
  'nullish',
  'readonly',
  'default',
  'catch',
  'prefault',
]);
const NON_NUMBER_RESULT_METHODS = new Set(['array']);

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

function resolveConstantString(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): string | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null || variable.defs.length !== 1) return null;
  const definition = variable.defs[0];
  if (
    definition === undefined ||
    definition.type !== 'Variable' ||
    definition.node.type !== 'VariableDeclarator' ||
    definition.node.init === null
  ) {
    return null;
  }
  const init = unwrap(definition.node.init);
  if (init.type !== 'Literal' || typeof init.value !== 'string') return null;
  return isStableBinding(variable) ? init.value : null;
}

function propertyKeyName(property: ESTree.Property, sourceCode: SourceCode): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    if (key.type === 'Identifier') {
      return resolveConstantString(sourceCode, key as unknown as ESTree.IdentifierReference);
    }
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isStableBinding(variable: Variable): boolean {
  return variable.references.every(reference => reference.init || !reference.isWrite());
}

function variableSchemaExpressions(variable: Variable): ESTree.Expression[] | null {
  if (variable.defs.length !== 1) return null;
  const definition = variable.defs[0];
  if (
    definition === undefined ||
    definition.type !== 'Variable' ||
    definition.node.type !== 'VariableDeclarator'
  ) {
    return null;
  }
  const initializer = definition.node.init;
  if (initializer !== null) {
    return isStableBinding(variable) ? [initializer] : null;
  }
  const writes = variable.references.filter(reference => reference.isWrite() && !reference.init);
  if (writes.length !== 1) return null;
  const write = writes[0];
  if (write === undefined) return null;
  const identifier = write.identifier;
  const parent = identifier.parent;
  if (
    parent?.type !== 'AssignmentExpression' ||
    parent.operator !== '=' ||
    parent.left !== identifier
  ) {
    return null;
  }
  return [parent.right];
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

function combineAlternatives(alternatives: readonly NumberSchemaInfo[]): NumberSchemaInfo {
  if (alternatives.length === 0 || alternatives.some(alternative => !alternative.isNumber)) {
    return NOT_NUMBER_SCHEMA;
  }
  return {
    isNumber: true,
    hasInt: alternatives.every(alternative => alternative.hasInt),
    hasRange: alternatives.some(alternative => alternative.hasRange),
  };
}

function combinePipe(left: NumberSchemaInfo, right: NumberSchemaInfo): NumberSchemaInfo {
  if (!left.isNumber) return right.isNumber ? right : NOT_NUMBER_SCHEMA;
  if (!right.isNumber) return NOT_NUMBER_SCHEMA;
  return {
    isNumber: true,
    hasInt: left.hasInt || right.hasInt,
    hasRange: left.hasRange || right.hasRange,
  };
}

function analyzeNumberSchema(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): NumberSchemaInfo {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return NOT_NUMBER_SCHEMA;
    seen.add(variable);
    const expressions = variableSchemaExpressions(variable);
    if (expressions === null || expressions.length === 0) return NOT_NUMBER_SCHEMA;
    return combineAlternatives(
      expressions.map(expression => analyzeNumberSchema(sourceCode, expression, new Set(seen)))
    );
  }
  if (target.type === 'ConditionalExpression') {
    return combineAlternatives([
      analyzeNumberSchema(sourceCode, target.consequent, new Set(seen)),
      analyzeNumberSchema(sourceCode, target.alternate, new Set(seen)),
    ]);
  }
  if (target.type === 'LogicalExpression') {
    return combineAlternatives([
      analyzeNumberSchema(sourceCode, target.left, new Set(seen)),
      analyzeNumberSchema(sourceCode, target.right, new Set(seen)),
    ]);
  }
  if (target.type === 'SequenceExpression') {
    const last = target.expressions[target.expressions.length - 1];
    return last === undefined
      ? NOT_NUMBER_SCHEMA
      : analyzeNumberSchema(sourceCode, last, new Set(seen));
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

  if (method === 'pipe') {
    const receiverInfo = analyzeNumberSchema(sourceCode, receiver, new Set(seen));
    const argument = target.arguments[0];
    const argumentInfo =
      argument === undefined || argument.type === 'SpreadElement'
        ? NOT_NUMBER_SCHEMA
        : analyzeNumberSchema(sourceCode, argument, new Set(seen));
    return combinePipe(receiverInfo, argumentInfo);
  }

  if (ZOD_WRAPPER_METHODS.has(method) && isZodNamespace(sourceCode, receiver)) {
    const wrapped = target.arguments[0];
    return wrapped === undefined || wrapped.type === 'SpreadElement'
      ? NOT_NUMBER_SCHEMA
      : analyzeNumberSchema(sourceCode, wrapped, new Set(seen));
  }

  const receiverInfo = analyzeNumberSchema(sourceCode, receiver, new Set(seen));
  if (!receiverInfo.isNumber) return NOT_NUMBER_SCHEMA;
  if (NON_NUMBER_RESULT_METHODS.has(method)) return NOT_NUMBER_SCHEMA;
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
        const name = propertyKeyName(node, context.sourceCode);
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
