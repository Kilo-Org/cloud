import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const PAGINATION_FIELD_NAMES = new Set(['limit', 'offset', 'page', 'pageSize']);
const PAGINATION_SCHEMA_DECLARATION_NAME = /(?:limit|offset|page(?:size)?)schema$/i;
const BOUNDED_METHODS = new Set([
  'min',
  'max',
  'gt',
  'gte',
  'lt',
  'lte',
  'positive',
  'nonnegative',
]);

type ChainInfo = {
  readonly bounded: boolean;
  readonly integer: boolean;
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

function isZodCoerceNamespace(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'coerce') return false;
  return isZodNamespace(sourceCode, target.object as ESTree.Expression);
}

/**
 * Walks a Zod number chain outward from the expression and records whether the
 * chain started from z.number()/z.int()/z.coerce.number(), carries a range
 * bound, and enforces integers. Returns null for any expression that is not a
 * Zod number chain.
 */
function analyzeChain(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable> = new Set()
): ChainInfo | null {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return null;
    if (seen.has(variable)) return null;
    seen.add(variable);
    const infos = variableInitializers(variable)
      .map(initializer => analyzeChain(sourceCode, initializer, new Set(seen)))
      .filter((info): info is ChainInfo => info !== null);
    if (infos.length === 0) return null;
    return {
      bounded: infos.some(info => info.bounded),
      integer: infos.every(info => info.integer),
    };
  }
  if (target.type !== 'CallExpression') return null;
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return null;
  const method = memberPropertyName(callee);
  if (method === null) return null;
  const receiver = callee.object as ESTree.Expression;

  if (method === 'number') {
    return isZodNamespace(sourceCode, receiver) || isZodCoerceNamespace(sourceCode, receiver)
      ? { bounded: false, integer: false }
      : null;
  }
  if (method === 'int' && isZodNamespace(sourceCode, receiver)) {
    return { bounded: false, integer: true };
  }

  const inner = analyzeChain(sourceCode, receiver, new Set(seen));
  if (inner === null) return null;

  let integer = inner.integer || method === 'int' || method === 'safe';
  let bounded = inner.bounded || BOUNDED_METHODS.has(method);
  if (method === 'pipe') {
    for (const argument of target.arguments) {
      if (argument.type === 'SpreadElement') continue;
      const piped = analyzeChain(sourceCode, argument, new Set(seen));
      if (piped === null) continue;
      integer ||= piped.integer;
      bounded ||= piped.bounded;
    }
  }
  return { bounded, integer };
}

/**
 * Require bounded Zod number schemas on pagination fields (limit, offset, page,
 * pageSize) to include .int() or .safe() so fractional values cannot reach SQL
 * LIMIT/OFFSET clauses.
 */
export const requireIntRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require bounded Zod number pagination schemas on limit, offset, page, and pageSize fields to enforce integer values with .int() or .safe().',
    },
    messages: {
      requireInt:
        'Add .int() (or .safe()) to bounded pagination fields so fractional values are rejected before reaching SQL LIMIT/OFFSET.',
    },
  },
  createOnce(context) {
    return {
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier') return;
        if (!PAGINATION_SCHEMA_DECLARATION_NAME.test(node.id.name)) return;
        if (node.init === null) return;
        const info = analyzeChain(context.sourceCode, node.init);
        if (info === null || !info.bounded || info.integer) return;
        context.report({ node, messageId: 'requireInt' });
      },
      Property(node) {
        if (node.kind !== 'init') return;
        if (node.parent?.type !== 'ObjectExpression') return;
        const name = propertyKeyName(node);
        if (name === null || !PAGINATION_FIELD_NAMES.has(name)) return;
        const value = node.value;
        if (
          value.type === 'AssignmentPattern' ||
          value.type === 'ArrayPattern' ||
          value.type === 'ObjectPattern' ||
          value.type === 'RestElement'
        ) {
          return;
        }
        const info = analyzeChain(context.sourceCode, value);
        if (info === null || !info.bounded || info.integer) return;
        context.report({ node, messageId: 'requireInt' });
      },
    };
  },
});
