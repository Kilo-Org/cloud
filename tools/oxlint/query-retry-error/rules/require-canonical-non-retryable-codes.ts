import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type WalkContext = { readonly inverted: boolean };

type PredicateState = {
  readonly checkedCodes: Set<string>;
  readonly includedCanonicalCodes: Set<string>;
  referencesSharedHelper: boolean;
  hasRetryAllowlist: boolean;
  readonly visitedFunctions: Map<object, Set<boolean>>;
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

const QUERY_ERROR_MODULE = '@/lib/trpc/query-error';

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
    return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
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

function isQueryErrorModule(source: string): boolean {
  return source === QUERY_ERROR_MODULE;
}

function isSharedHelperReference(sourceCode: SourceCode, identifier: ESTree.Identifier): boolean {
  const variable = resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference);
  if (variable === null) return false;
  const referenced = variable.references.some(
    reference =>
      reference.identifier === identifier ||
      (reference.identifier.start === identifier.start &&
        reference.identifier.end === identifier.end)
  );
  if (!referenced) return false;
  return variable.defs.some(definition => {
    if (definition.type !== 'ImportBinding') return false;
    if (definition.parent?.type !== 'ImportDeclaration') return false;
    const declaration = definition.parent as { readonly importKind?: string };
    if (declaration.importKind === 'type') return false;
    const source = definition.parent.source.value;
    if (typeof source !== 'string' || !isQueryErrorModule(source)) return false;
    const node = definition.node as ESTree.Node & { readonly importKind?: string };
    if (node.type === 'ImportSpecifier' && node.importKind === 'type') return false;
    const name = importedName(node);
    return name !== null && SHARED_HELPER_NAMES.has(name);
  });
}

function createPredicateState(): PredicateState {
  return {
    checkedCodes: new Set(),
    includedCanonicalCodes: new Set(),
    referencesSharedHelper: false,
    hasRetryAllowlist: false,
    visitedFunctions: new Map(),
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

function isCodeExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') return /code/i.test(target.name);
  if (target.type === 'MemberExpression') {
    const name = memberPropertyName(target);
    return name !== null && /code/i.test(name);
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type === 'Identifier') return /code/i.test(callee.name);
    if (callee.type === 'MemberExpression') {
      const name = memberPropertyName(callee);
      return name !== null && /code/i.test(name);
    }
  }
  return false;
}

function registerCodeValue(
  value: string | null,
  other: ESTree.Expression | null,
  state: PredicateState,
  included: boolean
): void {
  if (value === null) return;
  if (CANONICAL_CODE_SET.has(value)) {
    state.checkedCodes.add(value);
    if (included) state.includedCanonicalCodes.add(value);
    return;
  }
  if (included && other !== null && isCodeExpression(other)) {
    state.hasRetryAllowlist = true;
  }
}

function collectCollectionStrings(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seenVariables: Set<Variable>
): Set<string> {
  const result = new Set<string>();
  const target = unwrap(expression);
  if (target.type === 'ArrayExpression') {
    for (const element of target.elements) {
      if (element === null || element.type === 'SpreadElement') continue;
      const value = literalString(element);
      if (value !== null) result.add(value);
    }
    return result;
  }
  if (target.type === 'NewExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'Identifier' || callee.name !== 'Set' || target.arguments.length === 0) {
      return result;
    }
    const argument = target.arguments[0];
    if (argument !== undefined && argument.type !== 'SpreadElement') {
      for (const value of collectCollectionStrings(sourceCode, argument, seenVariables)) {
        result.add(value);
      }
    }
    return result;
  }
  if (target.type !== 'Identifier') return result;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (
    variable === null ||
    seenVariables.has(variable) ||
    variable.defs.some(definition => definition.type === 'Parameter')
  ) {
    return result;
  }
  seenVariables.add(variable);
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      for (const value of collectCollectionStrings(
        sourceCode,
        definition.node.init,
        seenVariables
      )) {
        result.add(value);
      }
    }
  }
  return result;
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

function equalityIncludes(operator: string, inverted: boolean): boolean {
  const positive = operator === '===' || operator === '==';
  return inverted ? !positive : positive;
}

function returnedBoolean(node: ESTree.Node): boolean | null {
  if (node.type === 'ReturnStatement') {
    if (node.argument === null) return null;
    const target = unwrap(node.argument);
    return target.type === 'Literal' && typeof target.value === 'boolean' ? target.value : null;
  }
  if (node.type === 'BlockStatement') {
    for (const statement of node.body) {
      const value = returnedBoolean(statement);
      if (value !== null) return value;
    }
  }
  return null;
}

function statementsOutcome(statements: readonly ESTree.Node[]): boolean | null {
  for (const statement of statements) {
    const value = returnedBoolean(statement);
    if (value !== null) return value;
  }
  return null;
}

function analyzeFunction(
  sourceCode: SourceCode,
  fn: FunctionNode,
  state: PredicateState,
  context: WalkContext
): void {
  let contexts = state.visitedFunctions.get(fn);
  if (contexts === undefined) {
    contexts = new Set();
    state.visitedFunctions.set(fn, contexts);
  }
  if (contexts.has(context.inverted)) return;
  contexts.add(context.inverted);
  walkNode(sourceCode, fn.body, state, context);
}

function walkNode(
  sourceCode: SourceCode,
  node: ESTree.Node,
  state: PredicateState,
  context: WalkContext
): void {
  if (isFunctionNode(node)) return;

  switch (node.type) {
    case 'Identifier':
      if (isSharedHelperReference(sourceCode, node)) state.referencesSharedHelper = true;
      return;
    case 'UnaryExpression': {
      const inverted = node.operator === '!' ? !context.inverted : context.inverted;
      walkNode(sourceCode, node.argument, state, { inverted });
      return;
    }
    case 'BinaryExpression': {
      if (EQUALITY_OPERATORS.has(node.operator)) {
        const included = equalityIncludes(node.operator, context.inverted);
        registerCodeValue(
          literalString(node.left as ESTree.Expression),
          node.right as ESTree.Expression,
          state,
          included
        );
        registerCodeValue(
          literalString(node.right as ESTree.Expression),
          node.left as ESTree.Expression,
          state,
          included
        );
      }
      break;
    }
    case 'CallExpression': {
      const callee = unwrap(node.callee);
      if (callee.type === 'MemberExpression') {
        const method = memberPropertyName(callee);
        if (method === 'includes' || method === 'has') {
          const codes = collectCollectionStrings(
            sourceCode,
            callee.object as ESTree.Expression,
            new Set()
          );
          const included = !context.inverted;
          let hasCanonical = false;
          for (const value of codes) {
            if (!CANONICAL_CODE_SET.has(value)) continue;
            hasCanonical = true;
            state.checkedCodes.add(value);
            if (included) state.includedCanonicalCodes.add(value);
          }
          if (included && codes.size > 0 && !hasCanonical) {
            state.hasRetryAllowlist = true;
          }
        }
      } else if (callee.type === 'Identifier') {
        const functions = collectFunctionsFromExpression(sourceCode, callee, new Set());
        for (const fn of functions) analyzeFunction(sourceCode, fn, state, context);
      }
      break;
    }
    case 'IfStatement': {
      const outcome = returnedBoolean(node.consequent);
      const testContext: WalkContext =
        outcome === false ? { inverted: !context.inverted } : context;
      walkNode(sourceCode, node.test, state, testContext);
      walkNode(sourceCode, node.consequent, state, context);
      if (node.alternate !== null && node.alternate !== undefined) {
        walkNode(sourceCode, node.alternate, state, context);
      }
      return;
    }
    case 'ConditionalExpression': {
      const outcome = returnedBoolean(node.consequent);
      const testContext: WalkContext =
        outcome === false ? { inverted: !context.inverted } : context;
      walkNode(sourceCode, node.test, state, testContext);
      walkNode(sourceCode, node.consequent, state, context);
      walkNode(sourceCode, node.alternate, state, context);
      return;
    }
    case 'SwitchStatement': {
      walkNode(sourceCode, node.discriminant, state, context);
      const outcomes: (boolean | null)[] = [];
      let nextOutcome: boolean | null = null;
      for (let index = node.cases.length - 1; index >= 0; index -= 1) {
        const switchCase = node.cases[index];
        if (switchCase === undefined) continue;
        const own = statementsOutcome(switchCase.consequent);
        if (own !== null) nextOutcome = own;
        outcomes[index] = nextOutcome;
      }
      for (let index = 0; index < node.cases.length; index += 1) {
        const switchCase = node.cases[index];
        if (switchCase === undefined) continue;
        const outcome = outcomes[index] ?? null;
        const baseIncluded = outcome !== false;
        const included = context.inverted ? !baseIncluded : baseIncluded;
        const testContext: WalkContext = { inverted: !included };
        if (switchCase.test !== null) {
          walkNode(sourceCode, switchCase.test, state, testContext);
          const value = literalString(switchCase.test);
          if (value !== null) {
            registerCodeValue(value, node.discriminant, state, included);
          }
        }
        for (const statement of switchCase.consequent) {
          walkNode(sourceCode, statement, state, context);
        }
      }
      return;
    }
  }

  const keys = sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) walkNode(sourceCode, item, state, context);
      }
    } else if (isNode(child)) {
      walkNode(sourceCode, child, state, context);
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
        const value = node.value as ESTree.Expression;
        const functions = collectFunctionsFromExpression(sourceCode, value, new Set());
        const seenFunctions = new Set<FunctionNode>();
        const missingCodes = new Set<string>();
        let foundPredicate = false;
        for (const fn of functions) {
          if (seenFunctions.has(fn)) continue;
          seenFunctions.add(fn);
          if (fn.params.length < 2) continue;
          foundPredicate = true;
          const state = createPredicateState();
          analyzeFunction(sourceCode, fn, state, { inverted: false });
          if (state.referencesSharedHelper) continue;
          if (state.checkedCodes.size === 0) continue;
          if (state.checkedCodes.size === CANONICAL_NON_RETRYABLE_CODES.length) continue;
          if (state.hasRetryAllowlist && state.includedCanonicalCodes.size === 0) continue;
          for (const code of CANONICAL_NON_RETRYABLE_CODES) {
            if (!state.checkedCodes.has(code)) missingCodes.add(code);
          }
        }
        if (!foundPredicate || missingCodes.size === 0) return;
        const missing = CANONICAL_NON_RETRYABLE_CODES.filter(code => missingCodes.has(code));
        context.report({
          node,
          messageId: 'requireCanonicalNonRetryableCodes',
          data: { missing: missing.join(', ') },
        });
      },
    };
  },
});
