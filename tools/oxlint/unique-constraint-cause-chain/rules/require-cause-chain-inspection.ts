import { defineRule } from '@oxlint/plugins';
import type { ESTree, SourceCode } from '@oxlint/plugins';

const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);
const MESSAGE_SEARCH_METHODS = new Set([
  'includes',
  'startsWith',
  'endsWith',
  'indexOf',
  'lastIndexOf',
]);
const CAUSE_AWARE_HELPERS = new Set([
  'getUniqueViolationConstraint',
  'getPostgresErrorCode',
  'isUniqueViolation',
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

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function enclosingFunctionOrProgram(node: ESTree.Node): ESTree.Node | null {
  let current = node.parent;
  while (current != null) {
    if (isFunctionNode(current) || current.type === 'Program') return current;
    current = current.parent;
  }
  return null;
}

function stringLiteralValue(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  return target.type === 'Literal' && typeof target.value === 'string' ? target.value : null;
}

function regexPattern(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  const nodeType: string = target.type;
  if (nodeType === 'RegExpLiteral') {
    const pattern = (target as unknown as { pattern?: unknown }).pattern;
    return typeof pattern === 'string' ? pattern : null;
  }
  if (target.type !== 'Literal') return null;
  const regex = (target as { regex?: { pattern?: unknown } }).regex;
  if (regex !== undefined && typeof regex.pattern === 'string') return regex.pattern;
  const value = (target as { value?: unknown }).value;
  return value instanceof RegExp ? value.source : null;
}

function argumentExpression(
  argument: ESTree.Expression | ESTree.SpreadElement | undefined
): ESTree.Expression | null {
  if (argument === undefined || argument.type === 'SpreadElement') return null;
  return argument as ESTree.Expression;
}

function isUniqueIndexMember(expression: ESTree.Expression, property: string): boolean {
  const target = unwrap(expression);
  return target.type === 'MemberExpression' && memberPropertyName(target) === property;
}

function referencesUniqueIndex(expression: ESTree.Expression): boolean {
  const literal = stringLiteralValue(expression);
  if (literal !== null) return literal.includes('UQ_');
  const pattern = regexPattern(expression);
  return pattern !== null && pattern.includes('UQ_');
}

function isCauseTraversal(node: ESTree.Node): boolean {
  if (node.type === 'MemberExpression') {
    return memberPropertyName(node) === 'cause';
  }
  if (node.type === 'Property' && node.parent?.type === 'ObjectPattern') {
    return propertyKeyName(node) === 'cause';
  }
  if (node.type === 'BinaryExpression' && node.operator === 'in') {
    const left = node.left;
    return left.type === 'Literal' && left.value === 'cause';
  }
  return false;
}

function isCauseAwareHelperCall(node: ESTree.Node): boolean {
  if (node.type !== 'CallExpression') return false;
  const callee = unwrap(node.callee as ESTree.Expression);
  if (callee.type === 'Identifier') {
    return CAUSE_AWARE_HELPERS.has(callee.name);
  }
  if (callee.type === 'MemberExpression') {
    const name = memberPropertyName(callee);
    return name !== null && CAUSE_AWARE_HELPERS.has(name);
  }
  return false;
}

function scopeInspectsCause(sourceCode: SourceCode, owner: ESTree.Node): boolean {
  let found = false;
  const visit = (node: ESTree.Node, isRoot: boolean) => {
    if (found) return;
    if (!isRoot && isFunctionNode(node)) return;
    if (isCauseTraversal(node) || isCauseAwareHelperCall(node)) {
      found = true;
      return;
    }
    const keys = sourceCode.visitorKeys[node.type] ?? [];
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (!isNode(item)) continue;
          visit(item, false);
          if (found) return;
        }
      } else if (isNode(child)) {
        visit(child, false);
        if (found) return;
      }
    }
  };
  visit(owner, true);
  return found;
}

function isDirectConstraintCheck(node: ESTree.BinaryExpression): boolean {
  if (!EQUALITY_OPERATORS.has(node.operator)) return false;
  const left = node.left as ESTree.Expression;
  const right = node.right as ESTree.Expression;
  return isUniqueIndexMember(left, 'constraint') || isUniqueIndexMember(right, 'constraint');
}

function isUniqueMessageBinaryCheck(node: ESTree.BinaryExpression): boolean {
  if (!EQUALITY_OPERATORS.has(node.operator)) return false;
  const left = node.left as ESTree.Expression;
  const right = node.right as ESTree.Expression;
  if (isUniqueIndexMember(left, 'message')) {
    const value = stringLiteralValue(right);
    return value !== null && value.includes('UQ_');
  }
  if (isUniqueIndexMember(right, 'message')) {
    const value = stringLiteralValue(left);
    return value !== null && value.includes('UQ_');
  }
  return false;
}

function isUniqueMessageCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee as ESTree.Expression);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null) return false;
  const object = callee.object as ESTree.Expression;
  const argument = argumentExpression(node.arguments[0]);
  if (argument === null) return false;

  if (method === 'test') {
    const pattern = regexPattern(object);
    return pattern !== null && pattern.includes('UQ_') && isUniqueIndexMember(argument, 'message');
  }

  if (!MESSAGE_SEARCH_METHODS.has(method)) return false;
  return isUniqueIndexMember(object, 'message') && referencesUniqueIndex(argument);
}

/**
 * Require a bounded `.cause` chain walk or a cause-aware database-error helper
 * before branching on a direct `.constraint` equality or a unique-index
 * message check. Drizzle wraps PostgreSQL driver errors in DrizzleQueryError, so
 * a top-level check misses wrapped 23505 violations.
 */
export const requireCauseChainInspectionRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require bounded `.cause` traversal or a shared database-error helper before checking a unique-constraint constraint name or message.',
    },
    messages: {
      requireCauseChainInspection:
        'Inspect the bounded error `.cause` chain (or delegate to getUniqueViolationConstraint/getPostgresErrorCode) before checking `.{{target}}`; Drizzle wraps PostgreSQL errors in DrizzleQueryError.',
    },
  },
  createOnce(context) {
    const checkedScopes = new WeakMap<object, boolean>();
    const scopeAllowsCauseInspection = (node: ESTree.Node): boolean => {
      const owner = enclosingFunctionOrProgram(node);
      if (owner === null) return false;
      const cached = checkedScopes.get(owner);
      if (cached !== undefined) return cached;
      const result = scopeInspectsCause(context.sourceCode, owner);
      checkedScopes.set(owner, result);
      return result;
    };

    return {
      BinaryExpression(node) {
        let target: 'constraint' | 'message' | null = null;
        if (isDirectConstraintCheck(node)) {
          target = 'constraint';
        } else if (isUniqueMessageBinaryCheck(node)) {
          target = 'message';
        }
        if (target === null || scopeAllowsCauseInspection(node)) return;
        context.report({
          node,
          messageId: 'requireCauseChainInspection',
          data: { target },
        });
      },
      CallExpression(node) {
        if (!isUniqueMessageCall(node) || scopeAllowsCauseInspection(node)) return;
        context.report({
          node,
          messageId: 'requireCauseChainInspection',
          data: { target: 'message' },
        });
      },
    };
  },
});
