import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type PredicateState = {
  readonly checkedCodes: Set<string>;
  referencesSharedHelper: boolean;
  readonly visitedFunctions: Set<object>;
  readonly visitedVariables: Set<Variable>;
};

const CANONICAL_NON_RETRYABLE_CODES = [
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
] as const;

const CANONICAL_CODE_SET = new Set<string>(CANONICAL_NON_RETRYABLE_CODES);

const SHARED_HELPER_NAMES = new Set(['isRetryableQueryError', 'NON_RETRYABLE_QUERY_ERROR_CODES']);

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

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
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

function importedName(node: ESTree.Node): string | null {
  if (node.type !== 'ImportSpecifier') return null;
  return node.imported.type === 'Identifier' ? node.imported.name : node.imported.value;
}

function isSharedHelperReference(sourceCode: SourceCode, identifier: ESTree.Identifier): boolean {
  if (SHARED_HELPER_NAMES.has(identifier.name)) return true;
  const variable = resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference);
  if (variable === null) return false;
  return variable.defs.some(definition => {
    if (definition.type !== 'ImportBinding') return false;
    const name = importedName(definition.node);
    return name !== null && SHARED_HELPER_NAMES.has(name);
  });
}

function createPredicateState(): PredicateState {
  return {
    checkedCodes: new Set(),
    referencesSharedHelper: false,
    visitedFunctions: new Set(),
    visitedVariables: new Set(),
  };
}

function literalString(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  if (target.type === 'Literal' && typeof target.value === 'string') return target.value;
  if (
    target.type === 'TemplateLiteral' &&
    target.expressions.length === 0 &&
    target.quasis.length === 1
  ) {
    const cooked = target.quasis[0]?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function addCanonicalCode(expression: ESTree.Expression, state: PredicateState): void {
  const value = literalString(expression);
  if (value !== null && CANONICAL_CODE_SET.has(value)) {
    state.checkedCodes.add(value);
  }
}

function collectCollectionCodes(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  state: PredicateState,
  seenVariables: Set<Variable>
): void {
  const target = unwrap(expression);
  if (target.type === 'ArrayExpression') {
    for (const element of target.elements) {
      if (element === null || element.type === 'SpreadElement') continue;
      addCanonicalCode(element, state);
    }
    return;
  }
  if (target.type === 'NewExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'Identifier' || callee.name !== 'Set' || target.arguments.length === 0) {
      return;
    }
    const argument = target.arguments[0];
    if (argument !== undefined && argument.type !== 'SpreadElement') {
      collectCollectionCodes(sourceCode, argument, state, seenVariables);
    }
    return;
  }
  if (target.type !== 'Identifier') return;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (
    variable === null ||
    seenVariables.has(variable) ||
    variable.defs.some(definition => definition.type === 'Parameter')
  ) {
    return;
  }
  seenVariables.add(variable);
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      collectCollectionCodes(sourceCode, definition.node.init, state, seenVariables);
    }
  }
}

function collectFunctionsFromExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seenVariables: Set<Variable>
): FunctionNode[] {
  const target = unwrap(expression);
  if (isFunctionNode(target)) return [target];
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seenVariables.has(variable)) return [];
    seenVariables.add(variable);
    const functions: FunctionNode[] = [];
    for (const definition of variable.defs) {
      if (
        definition.type === 'FunctionName' &&
        isNode(definition.node) &&
        isFunctionNode(definition.node)
      ) {
        functions.push(definition.node);
      } else if (
        definition.type === 'Variable' &&
        definition.node.type === 'VariableDeclarator' &&
        definition.node.init !== null
      ) {
        functions.push(
          ...collectFunctionsFromExpression(sourceCode, definition.node.init, seenVariables)
        );
      }
    }
    return functions;
  }
  if (target.type === 'ConditionalExpression') {
    return [
      ...collectFunctionsFromExpression(sourceCode, target.consequent, seenVariables),
      ...collectFunctionsFromExpression(sourceCode, target.alternate, seenVariables),
    ];
  }
  if (target.type === 'LogicalExpression') {
    return [
      ...collectFunctionsFromExpression(sourceCode, target.left, seenVariables),
      ...collectFunctionsFromExpression(sourceCode, target.right, seenVariables),
    ];
  }
  return [];
}

function analyzeFunction(sourceCode: SourceCode, fn: FunctionNode, state: PredicateState): void {
  if (state.visitedFunctions.has(fn)) return;
  state.visitedFunctions.add(fn);
  walkNode(sourceCode, fn.body, state);
}

function walkNode(sourceCode: SourceCode, node: ESTree.Node, state: PredicateState): void {
  switch (node.type) {
    case 'Identifier':
      if (isSharedHelperReference(sourceCode, node)) state.referencesSharedHelper = true;
      break;
    case 'BinaryExpression': {
      if (EQUALITY_OPERATORS.has(node.operator)) {
        addCanonicalCode(node.left as ESTree.Expression, state);
        addCanonicalCode(node.right as ESTree.Expression, state);
      }
      break;
    }
    case 'CallExpression': {
      const callee = unwrap(node.callee);
      if (callee.type === 'MemberExpression') {
        const method = memberPropertyName(callee);
        if (method === 'includes' || method === 'has') {
          collectCollectionCodes(sourceCode, callee.object as ESTree.Expression, state, new Set());
        }
      } else if (callee.type === 'Identifier') {
        const functions = collectFunctionsFromExpression(
          sourceCode,
          callee,
          state.visitedVariables
        );
        for (const fn of functions) analyzeFunction(sourceCode, fn, state);
      }
      break;
    }
    case 'SwitchCase':
      if (node.test !== null) addCanonicalCode(node.test, state);
      break;
  }

  const keys = sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) walkNode(sourceCode, item, state);
      }
    } else if (isNode(child)) {
      walkNode(sourceCode, child, state);
    }
  }
}

/**
 * Require React Query `retry` predicates that inspect canonical non-retryable
 * tRPC error codes to cover every canonical code or delegate to the shared
 * `isRetryableQueryError` / `NON_RETRYABLE_QUERY_ERROR_CODES` helpers.
 */
export const requireCanonicalNonRetryableCodesRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require React Query retry predicates that check canonical non-retryable tRPC error codes to cover every canonical code or use isRetryableQueryError / NON_RETRYABLE_QUERY_ERROR_CODES.',
    },
    messages: {
      requireCanonicalNonRetryableCodes:
        'Query retry predicate checks only a subset of canonical non-retryable tRPC error codes (missing {{missing}}). Use isRetryableQueryError or NON_RETRYABLE_QUERY_ERROR_CODES from @/lib/trpc/query-error instead.',
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        if (propertyKeyName(node) !== 'retry') return;
        const sourceCode = context.sourceCode;
        if (node.parent?.type !== 'ObjectExpression') return;
        const state = createPredicateState();
        const value = node.value as ESTree.Expression;
        const functions = collectFunctionsFromExpression(sourceCode, value, state.visitedVariables);
        let foundPredicate = false;
        for (const fn of functions) {
          if (fn.params.length < 2) continue;
          foundPredicate = true;
          analyzeFunction(sourceCode, fn, state);
        }
        if (!foundPredicate || state.referencesSharedHelper) return;
        if (
          state.checkedCodes.size === 0 ||
          state.checkedCodes.size === CANONICAL_NON_RETRYABLE_CODES.length
        ) {
          return;
        }
        const missing = CANONICAL_NON_RETRYABLE_CODES.filter(code => !state.checkedCodes.has(code));
        context.report({
          node,
          messageId: 'requireCanonicalNonRetryableCodes',
          data: { missing: missing.join(', ') },
        });
      },
    };
  },
});
