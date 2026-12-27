import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const TANSTACK_QUERY_MODULE = '@tanstack/react-query';
const TERMINAL_CALLBACKS = new Set(['onSuccess', 'onError', 'onSettled']);
const INVALIDATION_METHODS = new Set(['invalidateQueries', 'refetchQueries', 'resetQueries']);
const PROMISE_COMBINATORS = new Set(['all', 'allSettled', 'race']);

type Node = ESTree.Node;
type Expression = ESTree.Expression;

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
    const key = property.key;
    return key.type === 'Literal' && typeof key.value === 'string' ? key.value : null;
  }
  if (property.key.type === 'Identifier') return property.key.name;
  if (property.key.type === 'Literal' && typeof property.key.value === 'string') {
    return property.key.value;
  }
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

function isGlobalIdentifier(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode
): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  return variable === null || variable.defs.length === 0;
}

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  if (variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  return definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator'
    ? definition.node
    : null;
}

function variableInit(identifier: ESTree.IdentifierReference, sourceCode: SourceCode) {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return null;
  const declarator = variableDeclarator(variable);
  if (declarator === null || declarator.id.type !== 'Identifier' || declarator.init === null) {
    return null;
  }
  return declarator.init;
}

function resolveFunctionNode(
  expression: Expression,
  sourceCode: SourceCode,
  visited: Set<object>
): Node | null {
  const target = unwrap(expression);
  if (isFunctionNode(target)) return target;
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || visited.has(variable)) return null;
  visited.add(variable);
  try {
    for (const definition of variable.defs) {
      if (
        definition.type === 'FunctionName' &&
        definition.node !== null &&
        isFunctionNode(definition.node)
      ) {
        return definition.node;
      }
    }
    const declarator = variableDeclarator(variable);
    if (declarator === null || declarator.init === null) return null;
    return resolveFunctionNode(declarator.init, sourceCode, visited);
  } finally {
    visited.delete(variable);
  }
}

function isTanStackUseMutationCallee(callee: Expression, sourceCode: SourceCode): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target);
    if (variable === null) return false;
    for (const definition of variable.defs) {
      if (definition.type !== 'ImportBinding') continue;
      if (definition.parent?.type !== 'ImportDeclaration') continue;
      if (definition.parent.importKind === 'type') continue;
      if (definition.parent.source.value !== TANSTACK_QUERY_MODULE) continue;
      const node = definition.node;
      if (node.type !== 'ImportSpecifier' || node.importKind === 'type') continue;
      const imported = node.imported;
      const name = imported.type === 'Identifier' ? imported.name : imported.value;
      if (name === 'useMutation') return true;
    }
    return false;
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'useMutation') {
    const object = unwrap(target.object as Expression);
    if (object.type !== 'Identifier') return false;
    const variable = resolveVariable(sourceCode, object);
    if (variable === null) return false;
    for (const definition of variable.defs) {
      if (definition.type !== 'ImportBinding') continue;
      if (definition.parent?.type !== 'ImportDeclaration') continue;
      if (definition.parent.importKind === 'type') continue;
      if (definition.parent.source.value !== TANSTACK_QUERY_MODULE) continue;
      if (definition.node.type === 'ImportNamespaceSpecifier') return true;
    }
  }
  return false;
}

function isPromiseCombinator(callee: Expression, sourceCode: SourceCode): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  const name = memberPropertyName(target);
  if (name === null || !PROMISE_COMBINATORS.has(name)) return false;
  const object = unwrap(target.object as Expression);
  return (
    object.type === 'Identifier' &&
    object.name === 'Promise' &&
    isGlobalIdentifier(object, sourceCode)
  );
}

function isInvalidationMethodCall(callee: Expression, sourceCode: SourceCode): boolean {
  const target = unwrap(callee);
  if (target.type === 'MemberExpression') {
    const name = memberPropertyName(target);
    return name !== null && INVALIDATION_METHODS.has(name);
  }
  if (target.type === 'Identifier') {
    const init = variableInit(target, sourceCode);
    if (init === null) return false;
    const unwrappedInit = unwrap(init);
    if (unwrappedInit.type !== 'MemberExpression') return false;
    const name = memberPropertyName(unwrappedInit);
    return name !== null && INVALIDATION_METHODS.has(name);
  }
  return false;
}

function containsReturnedInvalidation(
  expression: Expression,
  sourceCode: SourceCode,
  visitedExpressions: Set<object>,
  visitedFunctions: Set<object>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'ArrayExpression') {
    return target.elements.some(element => {
      if (element === null) return false;
      if (element.type === 'SpreadElement') {
        return containsReturnedInvalidation(
          element.argument,
          sourceCode,
          visitedExpressions,
          visitedFunctions
        );
      }
      return containsReturnedInvalidation(
        element as Expression,
        sourceCode,
        visitedExpressions,
        visitedFunctions
      );
    });
  }
  return expressionMayAwaitInvalidation(target, sourceCode, visitedExpressions, visitedFunctions);
}

function expressionMayAwaitInvalidation(
  expression: Expression,
  sourceCode: SourceCode,
  visitedExpressions: Set<object>,
  visitedFunctions: Set<object>
): boolean {
  const target = unwrap(expression);
  if (visitedExpressions.has(target)) return false;
  visitedExpressions.add(target);
  try {
    switch (target.type) {
      case 'AwaitExpression': {
        const argument = target.argument;
        return (
          argument !== null &&
          argument !== undefined &&
          expressionMayAwaitInvalidation(
            argument as Expression,
            sourceCode,
            visitedExpressions,
            visitedFunctions
          )
        );
      }
      case 'Identifier': {
        const init = variableInit(target, sourceCode);
        if (init === null) return false;
        return expressionMayAwaitInvalidation(
          init,
          sourceCode,
          visitedExpressions,
          visitedFunctions
        );
      }
      case 'CallExpression': {
        if (isInvalidationMethodCall(target.callee, sourceCode)) return true;
        if (isPromiseCombinator(target.callee, sourceCode)) {
          return (target.arguments ?? []).some(argument => {
            if (argument.type === 'SpreadElement') {
              return containsReturnedInvalidation(
                argument.argument,
                sourceCode,
                visitedExpressions,
                visitedFunctions
              );
            }
            return containsReturnedInvalidation(
              argument as Expression,
              sourceCode,
              visitedExpressions,
              visitedFunctions
            );
          });
        }
        const callee = unwrap(target.callee);
        if (callee.type === 'Identifier') {
          const fn = resolveFunctionNode(callee, sourceCode, new Set<object>());
          if (fn !== null && findFunctionOffense(fn, sourceCode, visitedFunctions) !== null) {
            return true;
          }
        }
        return false;
      }
      case 'ConditionalExpression':
        return (
          expressionMayAwaitInvalidation(
            target.consequent,
            sourceCode,
            visitedExpressions,
            visitedFunctions
          ) ||
          expressionMayAwaitInvalidation(
            target.alternate,
            sourceCode,
            visitedExpressions,
            visitedFunctions
          )
        );
      case 'LogicalExpression':
        return (
          expressionMayAwaitInvalidation(
            target.left,
            sourceCode,
            visitedExpressions,
            visitedFunctions
          ) ||
          expressionMayAwaitInvalidation(
            target.right,
            sourceCode,
            visitedExpressions,
            visitedFunctions
          )
        );
      case 'SequenceExpression': {
        const last = target.expressions[target.expressions.length - 1];
        return (
          last !== undefined &&
          expressionMayAwaitInvalidation(last, sourceCode, visitedExpressions, visitedFunctions)
        );
      }
      default:
        return false;
    }
  } finally {
    visitedExpressions.delete(target);
  }
}

function findFunctionOffense(
  fn: Node,
  sourceCode: SourceCode,
  visitedFunctions: Set<object>
): Node | null {
  if (visitedFunctions.has(fn)) return null;
  visitedFunctions.add(fn);
  try {
    const body = (fn as { body?: Node | null }).body;
    if (body === null || body === undefined) return null;
    const mayInvalidate = (expression: Expression): boolean =>
      expressionMayAwaitInvalidation(expression, sourceCode, new Set<object>(), visitedFunctions);

    if (body.type !== 'BlockStatement') {
      const expression = unwrap(body as Expression);
      if (expression.type === 'AwaitExpression') {
        const argument = expression.argument as Expression | null | undefined;
        if (argument !== null && argument !== undefined && mayInvalidate(argument)) {
          return expression;
        }
      }
      return mayInvalidate(expression) ? expression : null;
    }

    let offense: Node | null = null;
    const walk = (value: unknown): void => {
      if (offense !== null || value === null || value === undefined || typeof value !== 'object') {
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          walk(item);
          if (offense !== null) return;
        }
        return;
      }
      const current = value as { type?: string } & Record<string, unknown>;
      const type = current.type;
      if (typeof type !== 'string') return;
      if (isFunctionNode(current as unknown as Node) && current !== fn) return;
      if (type === 'AwaitExpression') {
        const argument = current.argument as Expression | null | undefined;
        if (argument !== null && argument !== undefined && mayInvalidate(argument)) {
          offense = current as unknown as Node;
          return;
        }
      }
      if (type === 'ReturnStatement') {
        const argument = current.argument as Expression | null | undefined;
        if (argument !== null && argument !== undefined && mayInvalidate(argument)) {
          offense = argument;
          return;
        }
      }
      for (const [key, child] of Object.entries(current)) {
        if (
          key === 'parent' ||
          key === 'loc' ||
          key === 'range' ||
          key === 'start' ||
          key === 'end' ||
          key === 'type' ||
          key === 'typeAnnotation' ||
          key === 'typeArguments' ||
          key === 'typeParameters' ||
          key === 'returnType'
        ) {
          continue;
        }
        walk(child);
        if (offense !== null) return;
      }
    };
    walk(body);
    return offense;
  } finally {
    visitedFunctions.delete(fn);
  }
}

function collectCallbackExpressions(
  expression: Expression,
  sourceCode: SourceCode,
  visited: Set<object>
): Expression[] {
  const target = unwrap(expression);
  if (visited.has(target)) return [];
  visited.add(target);
  try {
    switch (target.type) {
      case 'ObjectExpression': {
        const callbacks: Expression[] = [];
        for (const property of target.properties) {
          if (property.type === 'SpreadElement') {
            callbacks.push(...collectCallbackExpressions(property.argument, sourceCode, visited));
            continue;
          }
          if (property.type !== 'Property') continue;
          const key = propertyKeyName(property);
          if (key === null || !TERMINAL_CALLBACKS.has(key)) continue;
          callbacks.push(property.value as Expression);
        }
        return callbacks;
      }
      case 'Identifier': {
        const init = variableInit(target, sourceCode);
        if (init === null) return [];
        return collectCallbackExpressions(init, sourceCode, visited);
      }
      case 'ConditionalExpression':
        return [
          ...collectCallbackExpressions(target.consequent, sourceCode, visited),
          ...collectCallbackExpressions(target.alternate, sourceCode, visited),
        ];
      case 'LogicalExpression':
        return [
          ...collectCallbackExpressions(target.left, sourceCode, visited),
          ...collectCallbackExpressions(target.right, sourceCode, visited),
        ];
      case 'CallExpression': {
        const callee = unwrap(target.callee);
        const isOptionsWrapper =
          (callee.type === 'MemberExpression' &&
            (memberPropertyName(callee) === 'mutationOptions' ||
              memberPropertyName(callee) === 'withOrganization')) ||
          (callee.type === 'Identifier' && callee.name === 'withOrganization');
        if (!isOptionsWrapper) return [];
        const first = target.arguments?.[0];
        if (first === undefined || first === null || first.type === 'SpreadElement') return [];
        return collectCallbackExpressions(first as Expression, sourceCode, visited);
      }
      default:
        return [];
    }
  } finally {
    visited.delete(target);
  }
}

function analyzeCallback(
  callback: Expression,
  sourceCode: SourceCode,
  report: (node: Node) => void
): void {
  const target = unwrap(callback);
  if (target.type === 'Identifier') {
    const fn = resolveFunctionNode(target, sourceCode, new Set<object>());
    if (fn === null) return;
    if (findFunctionOffense(fn, sourceCode, new Set<object>()) !== null) {
      report(target);
    }
    return;
  }
  if (!isFunctionNode(target)) return;
  const offense = findFunctionOffense(target, sourceCode, new Set<object>());
  if (offense !== null) report(offense);
}

/**
 * Disallow awaiting or returning query invalidation, refetch, or reset work in
 * TanStack mutation terminal callbacks; a paused offline refetch would keep the
 * mutation pending instead of settling.
 */
export const noAwaitedInvalidationRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow awaiting or returning query invalidation/refetch/reset work in useMutation() onSuccess/onError/onSettled callbacks; start the refresh fire-and-forget with void so an offline-paused refetch cannot stall mutation settlement.',
    },
    messages: {
      awaitedInvalidation:
        'Start query invalidation/refetch/reset work fire-and-forget with `void` (or without await/return) in a mutation terminal callback so an offline-paused refetch cannot keep the mutation pending.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const { sourceCode } = context;
        if (!isTanStackUseMutationCallee(node.callee, sourceCode)) return;
        const first = node.arguments?.[0];
        if (first === undefined || first === null || first.type === 'SpreadElement') return;
        const callbacks = collectCallbackExpressions(
          first as Expression,
          sourceCode,
          new Set<object>()
        );
        for (const callback of callbacks) {
          analyzeCallback(callback, sourceCode, reported => {
            context.report({ node: reported, messageId: 'awaitedInvalidation' });
          });
        }
      },
    };
  },
});
