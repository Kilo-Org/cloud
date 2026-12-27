import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Node = ESTree.Node;
type Expression = ESTree.Expression;

const MUTATION_HOOKS = new Set(['useMutation']);
const MUTATION_OPTION_METHODS = new Set(['mutationOptions']);
const TERMINAL_CALLBACKS = new Set(['onSuccess', 'onError', 'onSettled']);
const QUERY_INVALIDATION_NAMES = new Set([
  'invalidateQueries',
  'refetchQueries',
  'resetQueries',
  'reconcileFirstPage',
]);
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race']);
const PROMISE_CONTINUATION_METHODS = new Set(['then', 'catch', 'finally']);

// Imported bindings from these shared modules are matched by source and export
// name so moving an await into a known invalidation helper cannot bypass the
// rule. A single-file lint cannot follow arbitrary cross-module helpers.
const SHARED_INVALIDATION_HELPERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['@/lib/hooks/reviewer-settled-refresh', new Set(['settleReviewerWrite'])],
  ['@/lib/hooks/use-security-agent-commands', new Set(['invalidateSecurityQueryScopes'])],
  ['@/lib/hooks/use-todos', new Set(['invalidateTodoQueries'])],
]);

type ImportBindingInfo = { source: string; imported: string };

function unwrap(expression: Expression): Expression {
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
        current = (current as { expression: Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function propertyKeyName(property: ESTree.ObjectProperty): string | null {
  if (property.computed) {
    return property.key.type === 'Literal' && typeof property.key.value === 'string'
      ? property.key.value
      : null;
  }
  const key = property.key as Node;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isFunctionNode(node: Node): boolean {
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

function importBindingForVariable(variable: Variable): ImportBindingInfo | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding') continue;
    if (definition.parent?.type !== 'ImportDeclaration') continue;
    const source = definition.parent.source.value;
    if (typeof source !== 'string') continue;
    const node = definition.node as Node;
    let imported: string;
    if (node.type === 'ImportSpecifier') {
      const importedNode = node.imported;
      if (importedNode.type === 'Identifier') {
        imported = importedNode.name;
      } else if (typeof importedNode.value === 'string') {
        imported = importedNode.value;
      } else {
        continue;
      }
    } else if (node.type === 'ImportDefaultSpecifier') {
      imported = 'default';
    } else if (node.type === 'ImportNamespaceSpecifier') {
      imported = '*';
    } else {
      continue;
    }
    return { source, imported };
  }
  return null;
}

function isSharedInvalidationHelper(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
  property: string | null
): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return false;
  const binding = importBindingForVariable(variable);
  if (binding === null) return false;
  const helpers = SHARED_INVALIDATION_HELPERS.get(binding.source);
  if (helpers === undefined) return false;
  if (binding.imported === '*') return property !== null && helpers.has(property);
  return helpers.has(binding.imported);
}

function variableFunctionNode(
  variable: Variable,
  sourceCode: SourceCode,
  visited: Set<Variable>
): Node | null {
  if (visited.has(variable)) return null;
  visited.add(variable);
  for (const definition of variable.defs) {
    if (definition.type === 'FunctionName' && isNode(definition.node)) {
      if (isFunctionNode(definition.node)) return definition.node;
    }
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      const target = functionNodeFromExpression(definition.node.init, sourceCode, visited);
      if (target !== null) return target;
    }
  }
  return null;
}

function functionNodeFromExpression(
  expression: Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): Node | null {
  const target = unwrap(expression);
  if (isFunctionNode(target)) return target;
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as ESTree.IdentifierReference);
    if (variable !== null) return variableFunctionNode(variable, sourceCode, visited);
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type === 'Identifier' && callee.name === 'useCallback') {
      const callback = firstArgument(target);
      if (callback !== null) {
        return functionNodeFromExpression(callback, sourceCode, visited);
      }
    }
  }
  return null;
}

function resolveFunctionNode(expression: Expression, sourceCode: SourceCode): Node | null {
  return functionNodeFromExpression(expression, sourceCode, new Set<Variable>());
}

function isPromiseCombinator(call: ESTree.CallExpression): string | null {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return null;
  if (callee.object.type !== 'Identifier' || callee.object.name !== 'Promise') return null;
  const property = memberPropertyName(callee);
  return property !== null && PROMISE_COMBINATORS.has(property) ? property : null;
}

function isQueryInvalidationCall(call: ESTree.CallExpression, sourceCode: SourceCode): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === 'Identifier') {
    if (QUERY_INVALIDATION_NAMES.has(callee.name)) return true;
    return isSharedInvalidationHelper(sourceCode, callee as ESTree.IdentifierReference, null);
  }
  if (callee.type === 'MemberExpression') {
    const property = memberPropertyName(callee);
    if (property !== null && QUERY_INVALIDATION_NAMES.has(property)) return true;
    if (callee.object.type !== 'Identifier' || property === null) return false;
    return isSharedInvalidationHelper(
      sourceCode,
      callee.object as ESTree.IdentifierReference,
      property
    );
  }
  return false;
}

function isMutationCall(call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === 'Identifier') {
    return MUTATION_HOOKS.has(callee.name);
  }
  if (callee.type === 'MemberExpression') {
    const property = memberPropertyName(callee);
    return property !== null && MUTATION_OPTION_METHODS.has(property);
  }
  return false;
}

function firstArgument(call: ESTree.CallExpression): Expression | null {
  const first = call.arguments[0];
  if (first === undefined || !isNode(first) || first.type === 'SpreadElement') return null;
  return first as Expression;
}

function findCallbackViolation(
  expression: Expression,
  sourceCode: SourceCode,
  activeFunctions: Set<Node>
): Node | null {
  const fn = resolveFunctionNode(expression, sourceCode);
  if (fn === null) return null;
  const violations = new Set<Node>();
  collectFunctionViolations(fn, sourceCode, activeFunctions, violations);
  return violations.values().next().value ?? null;
}

function findExpressionViolation(
  expression: Expression,
  sourceCode: SourceCode,
  activeFunctions: Set<Node>,
  visitedVariables: Set<Variable>
): Node | null {
  const target = unwrap(expression);
  switch (target.type) {
    case 'UnaryExpression':
      return target.operator === 'void'
        ? null
        : findExpressionViolation(target.argument, sourceCode, activeFunctions, visitedVariables);
    case 'AwaitExpression':
      return findExpressionViolation(
        target.argument,
        sourceCode,
        activeFunctions,
        visitedVariables
      );
    case 'ConditionalExpression':
      return (
        findExpressionViolation(target.consequent, sourceCode, activeFunctions, visitedVariables) ??
        findExpressionViolation(target.alternate, sourceCode, activeFunctions, visitedVariables)
      );
    case 'LogicalExpression':
      return (
        findExpressionViolation(target.left, sourceCode, activeFunctions, visitedVariables) ??
        findExpressionViolation(target.right, sourceCode, activeFunctions, visitedVariables)
      );
    case 'SequenceExpression': {
      const last = target.expressions.at(-1);
      return last === undefined
        ? null
        : findExpressionViolation(last, sourceCode, activeFunctions, visitedVariables);
    }
    case 'AssignmentExpression':
      return findExpressionViolation(target.right, sourceCode, activeFunctions, visitedVariables);
    case 'ArrayExpression':
      return findArrayViolation(target.elements, sourceCode, activeFunctions, visitedVariables);
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as ESTree.IdentifierReference);
      if (variable === null || visitedVariables.has(variable)) return null;
      visitedVariables.add(variable);
      try {
        for (const definition of variable.defs) {
          if (
            definition.type !== 'Variable' ||
            definition.node.type !== 'VariableDeclarator' ||
            definition.node.init === null
          ) {
            continue;
          }
          const init = unwrap(definition.node.init);
          if (isFunctionNode(init)) continue;
          const violation = findExpressionViolation(
            init,
            sourceCode,
            activeFunctions,
            visitedVariables
          );
          if (violation !== null) return violation;
        }
      } finally {
        visitedVariables.delete(variable);
      }
      return null;
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (
        callee.type === 'MemberExpression' &&
        PROMISE_CONTINUATION_METHODS.has(memberPropertyName(callee) ?? '')
      ) {
        const receiver = callee.object as Expression;
        const violation = findExpressionViolation(
          receiver,
          sourceCode,
          activeFunctions,
          visitedVariables
        );
        if (violation !== null) return violation;
        for (const argument of target.arguments) {
          if (!isNode(argument) || argument.type === 'SpreadElement') continue;
          const callbackViolation = findCallbackViolation(
            argument as Expression,
            sourceCode,
            activeFunctions
          );
          if (callbackViolation !== null) return callbackViolation;
        }
      }
      if (isQueryInvalidationCall(target, sourceCode)) return target;
      if (isPromiseCombinator(target) !== null) {
        const argument = firstArgument(target);
        if (argument !== null) {
          const violation = findExpressionViolation(
            argument,
            sourceCode,
            activeFunctions,
            visitedVariables
          );
          if (violation !== null) return violation;
        }
        return null;
      }
      if (
        callee.type === 'MemberExpression' &&
        (memberPropertyName(callee) === 'map' || memberPropertyName(callee) === 'flatMap')
      ) {
        const callback = firstArgument(target);
        if (callback !== null) {
          const violation = findCallbackViolation(callback, sourceCode, activeFunctions);
          if (violation !== null) return violation;
        }
        return null;
      }
      const helper = resolveFunctionNode(callee, sourceCode);
      if (helper !== null) {
        const helperViolations = new Set<Node>();
        collectFunctionViolations(helper, sourceCode, activeFunctions, helperViolations);
        return helperViolations.values().next().value ?? null;
      }
      return null;
    }
    default:
      return null;
  }
}

function findArrayViolation(
  elements: readonly (Node | null)[],
  sourceCode: SourceCode,
  activeFunctions: Set<Node>,
  visitedVariables: Set<Variable>
): Node | null {
  for (const element of elements) {
    if (element === null) continue;
    if (element.type === 'SpreadElement') {
      const violation = findExpressionViolation(
        element.argument,
        sourceCode,
        activeFunctions,
        visitedVariables
      );
      if (violation !== null) return violation;
      continue;
    }
    const violation = findExpressionViolation(
      element as Expression,
      sourceCode,
      activeFunctions,
      visitedVariables
    );
    if (violation !== null) return violation;
  }
  return null;
}

function collectExpressionViolations(
  expression: Expression,
  sourceCode: SourceCode,
  activeFunctions: Set<Node>,
  violations: Set<Node>
): void {
  const violation = findExpressionViolation(
    expression,
    sourceCode,
    activeFunctions,
    new Set<Variable>()
  );
  if (violation !== null) violations.add(violation);
}

function walkFunctionNode(
  node: unknown,
  rootFunction: Node,
  sourceCode: SourceCode,
  activeFunctions: Set<Node>,
  violations: Set<Node>
): void {
  if (!isNode(node)) return;
  if (node !== rootFunction && isFunctionNode(node)) return;
  if (node.type === 'AwaitExpression') {
    collectExpressionViolations(node.argument, sourceCode, activeFunctions, violations);
  }
  if (node.type === 'ReturnStatement' && node.argument !== null) {
    collectExpressionViolations(node.argument, sourceCode, activeFunctions, violations);
  }
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        walkFunctionNode(child, rootFunction, sourceCode, activeFunctions, violations);
      }
      continue;
    }
    walkFunctionNode(value, rootFunction, sourceCode, activeFunctions, violations);
  }
}

function collectFunctionViolations(
  fn: Node,
  sourceCode: SourceCode,
  activeFunctions: Set<Node>,
  violations: Set<Node>
): void {
  if (activeFunctions.has(fn)) return;
  activeFunctions.add(fn);
  try {
    const body = (fn as { body?: unknown }).body;
    if (isNode(body)) {
      if (body.type === 'BlockStatement') {
        walkFunctionNode(body, fn, sourceCode, activeFunctions, violations);
      } else {
        collectExpressionViolations(body as Expression, sourceCode, activeFunctions, violations);
        walkFunctionNode(body, fn, sourceCode, activeFunctions, violations);
      }
    }
  } finally {
    activeFunctions.delete(fn);
  }
}

function collectCallbackViolations(
  expression: Expression,
  sourceCode: SourceCode,
  violations: Set<Node>
): void {
  const fn = resolveFunctionNode(expression, sourceCode);
  if (fn === null) return;
  collectFunctionViolations(fn, sourceCode, new Set<Node>(), violations);
}

function collectOptionsViolations(
  expression: Expression,
  sourceCode: SourceCode,
  violations: Set<Node>,
  visitedVariables: Set<Variable>
): void {
  const target = unwrap(expression);
  if (target.type === 'ObjectExpression') {
    for (const property of target.properties) {
      if (property.type === 'SpreadElement') {
        collectOptionsViolations(property.argument, sourceCode, violations, visitedVariables);
        continue;
      }
      if (property.type !== 'Property') continue;
      const key = propertyKeyName(property);
      if (key === null || !TERMINAL_CALLBACKS.has(key)) continue;
      collectCallbackViolations(property.value as Expression, sourceCode, violations);
    }
    return;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as ESTree.IdentifierReference);
    if (variable === null || visitedVariables.has(variable)) return;
    visitedVariables.add(variable);
    try {
      for (const definition of variable.defs) {
        if (
          definition.type !== 'Variable' ||
          definition.node.type !== 'VariableDeclarator' ||
          definition.node.init === null
        ) {
          continue;
        }
        const init = unwrap(definition.node.init);
        if (init.type === 'ObjectExpression') {
          collectOptionsViolations(init, sourceCode, violations, visitedVariables);
        }
      }
    } finally {
      visitedVariables.delete(variable);
    }
  }
}

/**
 * Disallow awaiting or returning query invalidation/refetch promises inside
 * TanStack Query mutation terminal callbacks so an offline-paused refetch can
 * never keep the mutation pending forever.
 */
export const noAwaitQueryInvalidationRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow awaiting or returning query invalidation/refetch calls in mutation onSuccess/onError/onSettled callbacks; kick them off fire-and-forget with void.',
    },
    messages: {
      awaitedQueryInvalidation:
        'Do not await or return query invalidation/refetch work in a mutation terminal callback; start it fire-and-forget with void so the mutation settles even while refetches are paused offline.',
    },
  },
  createOnce(context) {
    const reported = new Set<Node>();
    return {
      Program() {
        reported.clear();
      },
      CallExpression(node) {
        const { sourceCode } = context;
        if (!isMutationCall(node)) return;
        const options = firstArgument(node);
        if (options === null) return;
        const violations = new Set<Node>();
        collectOptionsViolations(options, sourceCode, violations, new Set<Variable>());
        for (const violation of violations) {
          if (reported.has(violation)) continue;
          reported.add(violation);
          context.report({ node: violation, messageId: 'awaitedQueryInvalidation' });
        }
      },
    };
  },
});
