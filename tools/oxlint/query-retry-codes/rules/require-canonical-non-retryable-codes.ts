import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

// Mirrors the canonical set in apps/web/src/lib/trpc/query-error.ts.
const NON_RETRYABLE_QUERY_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
]);

const CANONICAL_HELPERS = new Set(['isRetryableQueryError', 'NON_RETRYABLE_QUERY_ERROR_CODES']);
const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);
const MEMBERSHIP_METHODS = new Set(['includes', 'indexOf', 'has']);

type VisitorKeys = Readonly<Record<string, readonly string[]>>;
type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type PredicateAnalysis = {
  readonly codes: ReadonlySet<string>;
  readonly usesCanonical: boolean;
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
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (
    member.property.type === 'TemplateLiteral' &&
    member.property.expressions.length === 0 &&
    member.property.quasis.length === 1
  ) {
    const cooked = member.property.quasis[0]?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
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

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  if (node.type === 'ArrowFunctionExpression') return true;
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') {
    const body = (node as { readonly body?: ESTree.Node | null }).body;
    return body !== null && body !== undefined;
  }
  return false;
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

function canonicalStringLiteral(node: ESTree.Node): string | null {
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return NON_RETRYABLE_QUERY_ERROR_CODES.has(node.value) ? node.value : null;
  }
  if (
    node.type === 'TemplateLiteral' &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    const cooked = node.quasis[0]?.value.cooked;
    return typeof cooked === 'string' && NON_RETRYABLE_QUERY_ERROR_CODES.has(cooked)
      ? cooked
      : null;
  }
  return null;
}

function referencesErrorCode(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'code' || target.name.endsWith('Code') || target.name.endsWith('_code');
  }
  if (target.type === 'MemberExpression') {
    return memberPropertyName(target) === 'code';
  }
  return false;
}

function collectBinaryCodes(node: ESTree.BinaryExpression, codes: Set<string>): void {
  if (!EQUALITY_OPERATORS.has(node.operator)) return;
  const left = unwrap(node.left);
  const right = unwrap(node.right);
  const leftCode = canonicalStringLiteral(left);
  if (leftCode !== null && referencesErrorCode(right)) codes.add(leftCode);
  const rightCode = canonicalStringLiteral(right);
  if (rightCode !== null && referencesErrorCode(left)) codes.add(rightCode);
}

function collectContainerCodes(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  codes: Set<string>,
  seen: Set<Variable>
): void {
  const target = unwrap(expression);
  if (target.type === 'ArrayExpression') {
    for (const element of target.elements) {
      if (element === null || element.type === 'SpreadElement') continue;
      const code = canonicalStringLiteral(unwrap(element));
      if (code !== null) codes.add(code);
    }
    return;
  }
  if (target.type === 'NewExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'Identifier' || callee.name !== 'Set') return;
    const argument = target.arguments[0];
    if (argument !== undefined && argument.type !== 'SpreadElement') {
      collectContainerCodes(sourceCode, argument, codes, seen);
    }
    return;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return;
    seen.add(variable);
    for (const definition of variable.defs) {
      const definitionNode = definition.node as ESTree.Node;
      if (
        definitionNode.type === 'VariableDeclarator' &&
        definitionNode.init !== null &&
        definitionNode.init !== undefined
      ) {
        collectContainerCodes(sourceCode, definitionNode.init, codes, seen);
      }
    }
  }
}

function collectCallCodes(
  sourceCode: SourceCode,
  node: ESTree.CallExpression,
  codes: Set<string>
): void {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return;
  const method = memberPropertyName(callee);
  if (method === null || !MEMBERSHIP_METHODS.has(method)) return;
  collectContainerCodes(sourceCode, callee.object as ESTree.Expression, codes, new Set());
}

function resolveSameFileFunction(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
  visitedVariables: Set<Variable>
): FunctionNode | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null || visitedVariables.has(variable)) return null;
  visitedVariables.add(variable);
  for (const definition of variable.defs) {
    const definitionNode = definition.node as ESTree.Node;
    if (definitionNode.type === 'FunctionDeclaration') return definitionNode;
    if (
      definitionNode.type === 'VariableDeclarator' &&
      definitionNode.init !== null &&
      definitionNode.init !== undefined
    ) {
      const init = unwrap(definitionNode.init);
      if (isFunctionNode(init)) return init;
    }
  }
  return null;
}

function analyzeFunction(
  sourceCode: SourceCode,
  fn: FunctionNode,
  codes: Set<string>,
  state: { usesCanonical: boolean },
  visitedFunctions: Set<FunctionNode>,
  visitedVariables: Set<Variable>
): void {
  if (visitedFunctions.has(fn)) return;
  const body = (fn as { readonly body?: ESTree.Node | null }).body;
  if (body === null || body === undefined) return;
  visitedFunctions.add(fn);

  const walk = (node: ESTree.Node, visitorKeys: VisitorKeys): void => {
    if (node.type === 'Identifier' && CANONICAL_HELPERS.has(node.name)) {
      state.usesCanonical = true;
    } else if (node.type === 'BinaryExpression') {
      collectBinaryCodes(node, codes);
    } else if (node.type === 'CallExpression') {
      collectCallCodes(sourceCode, node, codes);
      const callee = unwrap(node.callee);
      if (callee.type === 'Identifier') {
        const helper = resolveSameFileFunction(
          sourceCode,
          callee as unknown as ESTree.IdentifierReference,
          visitedVariables
        );
        if (helper !== null) {
          analyzeFunction(sourceCode, helper, codes, state, visitedFunctions, visitedVariables);
        }
      }
    }

    const keys = visitorKeys[node.type] ?? [];
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item) && !isFunctionNode(item)) walk(item, visitorKeys);
        }
      } else if (isNode(child) && !isFunctionNode(child)) {
        walk(child, visitorKeys);
      }
    }
  };

  if (body.type === 'BlockStatement') {
    walk(body, sourceCode.visitorKeys);
  } else {
    walk(body as ESTree.Expression, sourceCode.visitorKeys);
  }
}

function analyzeRetryValue(
  sourceCode: SourceCode,
  value: ESTree.Expression
): PredicateAnalysis | null {
  const target = unwrap(value);
  const codes = new Set<string>();
  const state = { usesCanonical: false };
  const visitedFunctions = new Set<FunctionNode>();
  const visitedVariables = new Set<Variable>();

  if (isFunctionNode(target)) {
    analyzeFunction(sourceCode, target, codes, state, visitedFunctions, visitedVariables);
  } else if (target.type === 'Identifier') {
    const fn = resolveSameFileFunction(
      sourceCode,
      target as unknown as ESTree.IdentifierReference,
      visitedVariables
    );
    if (fn === null) return null;
    analyzeFunction(sourceCode, fn, codes, state, visitedFunctions, visitedVariables);
  } else {
    return null;
  }

  return { codes, usesCanonical: state.usesCanonical };
}

/**
 * Require React Query retry predicates that inspect tRPC error codes to use the
 * canonical `isRetryableQueryError` helper or `NON_RETRYABLE_QUERY_ERROR_CODES`
 * set rather than checking a strict subset of the non-retryable codes.
 */
export const requireCanonicalCodesRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require React Query retry predicates that inspect tRPC error codes to use isRetryableQueryError or NON_RETRYABLE_QUERY_ERROR_CODES instead of a partial non-retryable code subset.',
    },
    messages: {
      requireCanonicalNonRetryableCodes:
        'Use isRetryableQueryError or NON_RETRYABLE_QUERY_ERROR_CODES from @/lib/trpc/query-error instead of checking a strict subset of non-retryable tRPC error codes.',
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        if (node.kind !== 'init') return;
        if (node.parent?.type !== 'ObjectExpression') return;
        if (propertyKeyName(node) !== 'retry') return;
        const value = node.value;
        if (
          value.type === 'AssignmentPattern' ||
          value.type === 'ArrayPattern' ||
          value.type === 'ObjectPattern' ||
          value.type === 'RestElement'
        ) {
          return;
        }
        const analysis = analyzeRetryValue(context.sourceCode, value);
        if (analysis === null || analysis.usesCanonical) return;
        if (
          analysis.codes.size === 0 ||
          analysis.codes.size >= NON_RETRYABLE_QUERY_ERROR_CODES.size
        ) {
          return;
        }
        context.report({ node, messageId: 'requireCanonicalNonRetryableCodes' });
      },
    };
  },
});
