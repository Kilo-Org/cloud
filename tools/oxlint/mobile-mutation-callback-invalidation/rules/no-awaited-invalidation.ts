import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const TANSTACK_QUERY_MODULE = '@tanstack/react-query';
const RECONCILE_QUERY_MODULE = '@/lib/query/infinite-retention';
const TERMINAL_CALLBACK_KEYS = new Set(['onSuccess', 'onSettled', 'onError']);
const INVALIDATION_PROPERTIES = new Set([
  'invalidateQueries',
  'refetchQueries',
  'invalidate',
  'refetch',
  'reconcileFirstPage',
  'reconcile',
]);
const RECONCILE_IMPORTS = new Set(['reconcileFirstPage', 'reconcile']);
const PROMISE_AGGREGATE_METHODS = new Set(['all', 'allSettled', 'race', 'any']);
const RECONCILE_FUNCTION_NAME = 'reconcileFirstPage';

type Node = ESTree.Node;
type Expression = ESTree.Expression;
type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type ImportBinding = {
  source: string;
  imported: string;
  typeOnly: boolean;
};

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

function isFunctionNode(node: Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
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

function importBindingForVariable(variable: Variable): ImportBinding | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding') continue;
    if (definition.parent?.type !== 'ImportDeclaration') continue;
    const source = definition.parent.source.value;
    if (typeof source !== 'string') continue;
    const declaration = definition.parent as { readonly importKind?: string };
    const node = definition.node as ESTree.Node;
    let imported: string;
    let specifierTypeOnly = false;
    if (node.type === 'ImportSpecifier') {
      const importedNode = node.imported;
      if (importedNode.type === 'Identifier') {
        imported = importedNode.name;
      } else if (typeof importedNode.value === 'string') {
        imported = importedNode.value;
      } else {
        continue;
      }
      specifierTypeOnly = (node as { readonly importKind?: string }).importKind === 'type';
    } else if (node.type === 'ImportDefaultSpecifier') {
      imported = 'default';
    } else if (node.type === 'ImportNamespaceSpecifier') {
      imported = '*';
    } else {
      continue;
    }
    return {
      source,
      imported,
      typeOnly: declaration.importKind === 'type' || specifierTypeOnly,
    };
  }
  return null;
}

function isTanStackUseMutationCallee(callee: Expression, sourceCode: SourceCode): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target);
    if (variable === null) return false;
    const binding = importBindingForVariable(variable);
    return (
      binding !== null &&
      !binding.typeOnly &&
      binding.source === TANSTACK_QUERY_MODULE &&
      binding.imported === 'useMutation'
    );
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'useMutation') {
    const object = unwrap(target.object as Expression);
    if (object.type !== 'Identifier') return false;
    const variable = resolveVariable(sourceCode, object);
    if (variable === null) return false;
    const binding = importBindingForVariable(variable);
    return (
      binding !== null &&
      !binding.typeOnly &&
      binding.source === TANSTACK_QUERY_MODULE &&
      binding.imported === '*'
    );
  }
  return false;
}

function isMutationOptionsCall(call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  return callee.type === 'MemberExpression' && memberPropertyName(callee) === 'mutationOptions';
}

function firstArgument(call: { arguments?: readonly unknown[] }): Expression | null {
  const first = call.arguments?.[0];
  if (first === null || first === undefined || typeof first !== 'object') return null;
  if ((first as { type?: string }).type === 'SpreadElement') return null;
  return first as Expression;
}

function variableInitializer(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode
): Expression | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return null;
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.id.type === 'Identifier' &&
      definition.node.init !== null
    ) {
      return definition.node.init as Expression;
    }
  }
  return null;
}

function functionForVariable(variable: Variable): FunctionNode | null {
  for (const definition of variable.defs) {
    if (definition.type === 'FunctionName' && isNode(definition.node)) {
      if (isFunctionNode(definition.node)) return definition.node;
    }
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      const declarator = definition.node;
      if (declarator.id.type !== 'Identifier' || declarator.init === null) continue;
      const init = unwrap(declarator.init as Expression);
      if (isFunctionNode(init)) return init;
    }
  }
  return null;
}

function resolveFunctionExpression(
  expression: Expression,
  sourceCode: SourceCode,
  visited: Set<Variable>
): FunctionNode | null {
  const target = unwrap(expression);
  if (isFunctionNode(target)) return target;
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || visited.has(variable)) return null;
  visited.add(variable);
  try {
    const direct = functionForVariable(variable);
    if (direct !== null) return direct;
    for (const definition of variable.defs) {
      if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
        const declarator = definition.node;
        if (declarator.id.type !== 'Identifier' || declarator.init === null) continue;
        const resolved = resolveFunctionExpression(
          declarator.init as Expression,
          sourceCode,
          visited
        );
        if (resolved !== null) return resolved;
      }
    }
  } finally {
    visited.delete(variable);
  }
  return null;
}

function isQueryInvalidationIdentifierCall(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode
): boolean {
  if (identifier.name === RECONCILE_FUNCTION_NAME) return true;
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return false;
  const binding = importBindingForVariable(variable);
  return (
    binding !== null &&
    !binding.typeOnly &&
    binding.source === RECONCILE_QUERY_MODULE &&
    RECONCILE_IMPORTS.has(binding.imported)
  );
}

function isDirectQueryInvalidationCall(
  call: ESTree.CallExpression,
  sourceCode: SourceCode
): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === 'MemberExpression') {
    const property = memberPropertyName(callee);
    return property !== null && INVALIDATION_PROPERTIES.has(property);
  }
  if (callee.type === 'Identifier') {
    return isQueryInvalidationIdentifierCall(callee, sourceCode);
  }
  return false;
}

function isPromiseAggregateCall(call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  const property = memberPropertyName(callee);
  if (property === null || !PROMISE_AGGREGATE_METHODS.has(property)) return false;
  const object = unwrap(callee.object as Expression);
  return object.type === 'Identifier' && object.name === 'Promise';
}

function expressionContainsQueryInvalidation(
  expression: Expression,
  sourceCode: SourceCode,
  visitedFunctions: Set<object>,
  visitedExpressions: Set<object>
): boolean {
  const target = unwrap(expression);
  if (visitedExpressions.has(target)) return false;
  visitedExpressions.add(target);
  switch (target.type) {
    case 'CallExpression': {
      if (isDirectQueryInvalidationCall(target, sourceCode)) return true;
      if (isPromiseAggregateCall(target)) {
        return target.arguments.some(argument => {
          if (!isNode(argument)) return false;
          if (argument.type === 'SpreadElement') {
            return expressionContainsQueryInvalidation(
              argument.argument as Expression,
              sourceCode,
              visitedFunctions,
              visitedExpressions
            );
          }
          return expressionContainsQueryInvalidation(
            argument as Expression,
            sourceCode,
            visitedFunctions,
            visitedExpressions
          );
        });
      }
      const callee = unwrap(target.callee);
      const inlineFunction = isFunctionNode(callee)
        ? callee
        : resolveFunctionExpression(callee, sourceCode, new Set<Variable>());
      if (
        inlineFunction !== null &&
        functionAwaitsQueryInvalidation(inlineFunction, sourceCode, visitedFunctions)
      ) {
        return true;
      }
      return false;
    }
    case 'Identifier': {
      const init = variableInitializer(target, sourceCode);
      return (
        init !== null &&
        expressionContainsQueryInvalidation(init, sourceCode, visitedFunctions, visitedExpressions)
      );
    }
    case 'ArrayExpression':
      return target.elements.some(element => {
        if (element === null) return false;
        if (element.type === 'SpreadElement') {
          return expressionContainsQueryInvalidation(
            element.argument as Expression,
            sourceCode,
            visitedFunctions,
            visitedExpressions
          );
        }
        return expressionContainsQueryInvalidation(
          element as Expression,
          sourceCode,
          visitedFunctions,
          visitedExpressions
        );
      });
    case 'SpreadElement':
      return expressionContainsQueryInvalidation(
        target.argument as Expression,
        sourceCode,
        visitedFunctions,
        visitedExpressions
      );
    case 'ConditionalExpression':
      return (
        expressionContainsQueryInvalidation(
          target.consequent,
          sourceCode,
          visitedFunctions,
          visitedExpressions
        ) ||
        expressionContainsQueryInvalidation(
          target.alternate,
          sourceCode,
          visitedFunctions,
          visitedExpressions
        )
      );
    case 'LogicalExpression':
      return (
        expressionContainsQueryInvalidation(
          target.left,
          sourceCode,
          visitedFunctions,
          visitedExpressions
        ) ||
        expressionContainsQueryInvalidation(
          target.right,
          sourceCode,
          visitedFunctions,
          visitedExpressions
        )
      );
    case 'SequenceExpression':
      return target.expressions.some(expression =>
        expressionContainsQueryInvalidation(
          expression,
          sourceCode,
          visitedFunctions,
          visitedExpressions
        )
      );
    case 'AwaitExpression':
      return expressionContainsQueryInvalidation(
        target.argument as Expression,
        sourceCode,
        visitedFunctions,
        visitedExpressions
      );
    case 'UnaryExpression':
      if (target.operator === 'void') return false;
      return expressionContainsQueryInvalidation(
        target.argument as Expression,
        sourceCode,
        visitedFunctions,
        visitedExpressions
      );
    case 'AssignmentExpression':
      return expressionContainsQueryInvalidation(
        target.right as Expression,
        sourceCode,
        visitedFunctions,
        visitedExpressions
      );
    default:
      return false;
  }
}

function walkChildrenForInvalidation(
  node: Node,
  sourceCode: SourceCode,
  visitedFunctions: Set<object>
): boolean {
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item) && walkNodeForInvalidation(item, sourceCode, visitedFunctions)) {
          return true;
        }
      }
    } else if (isNode(value)) {
      if (walkNodeForInvalidation(value, sourceCode, visitedFunctions)) return true;
    }
  }
  return false;
}

function walkNodeForInvalidation(
  node: Node,
  sourceCode: SourceCode,
  visitedFunctions: Set<object>
): boolean {
  if (isFunctionNode(node) || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
    return false;
  }
  if (node.type === 'AwaitExpression') {
    if (
      expressionContainsQueryInvalidation(
        node.argument as Expression,
        sourceCode,
        visitedFunctions,
        new Set<object>()
      )
    ) {
      return true;
    }
    return walkChildrenForInvalidation(node, sourceCode, visitedFunctions);
  }
  if (node.type === 'ReturnStatement') {
    if (
      node.argument !== null &&
      expressionContainsQueryInvalidation(
        node.argument as Expression,
        sourceCode,
        visitedFunctions,
        new Set<object>()
      )
    ) {
      return true;
    }
    return walkChildrenForInvalidation(node, sourceCode, visitedFunctions);
  }
  return walkChildrenForInvalidation(node, sourceCode, visitedFunctions);
}

function functionAwaitsQueryInvalidation(
  fn: FunctionNode,
  sourceCode: SourceCode,
  visitedFunctions: Set<object>
): boolean {
  if (visitedFunctions.has(fn)) return false;
  visitedFunctions.add(fn);
  if (fn.type === 'ArrowFunctionExpression' && fn.body.type !== 'BlockStatement') {
    return expressionContainsQueryInvalidation(
      fn.body as Expression,
      sourceCode,
      visitedFunctions,
      new Set<object>()
    );
  }
  return walkNodeForInvalidation(fn.body, sourceCode, visitedFunctions);
}

function collectOptionsReports(
  expression: Expression,
  sourceCode: SourceCode,
  visitedObjects: Set<object>,
  reports: Node[]
): void {
  const target = unwrap(expression);
  if (visitedObjects.has(target)) return;
  visitedObjects.add(target);
  if (target.type === 'ObjectExpression') {
    for (const property of target.properties) {
      if (property.type === 'SpreadElement') {
        collectOptionsReports(property.argument as Expression, sourceCode, visitedObjects, reports);
        continue;
      }
      if (property.type !== 'Property') continue;
      const key = propertyKeyName(property as ESTree.ObjectProperty);
      if (key === null || !TERMINAL_CALLBACK_KEYS.has(key)) continue;
      const callback = resolveFunctionExpression(
        property.value as Expression,
        sourceCode,
        new Set<Variable>()
      );
      if (
        callback !== null &&
        functionAwaitsQueryInvalidation(callback, sourceCode, new Set<object>())
      ) {
        const reportNode = property as unknown as Node;
        if (!reports.includes(reportNode)) reports.push(reportNode);
      }
    }
    return;
  }
  if (target.type === 'Identifier') {
    const init = variableInitializer(target, sourceCode);
    if (init !== null) {
      collectOptionsReports(init, sourceCode, visitedObjects, reports);
    }
    return;
  }
  if (target.type === 'ConditionalExpression') {
    collectOptionsReports(target.consequent, sourceCode, visitedObjects, reports);
    collectOptionsReports(target.alternate, sourceCode, visitedObjects, reports);
    return;
  }
  if (target.type === 'LogicalExpression') {
    collectOptionsReports(target.left, sourceCode, visitedObjects, reports);
    collectOptionsReports(target.right, sourceCode, visitedObjects, reports);
  }
}

/**
 * Disallow awaiting or returning query invalidation/refetch/reconcile work from
 * mutation terminal callbacks so a mutation settles even while offline.
 */
export const noAwaitedInvalidationRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow mutation terminal callbacks (onSuccess/onSettled/onError) that await or return query invalidation, refetch, or reconcile work.',
    },
    messages: {
      awaitedInvalidation:
        'Do not await or return query invalidation, refetch, or reconcile work from a mutation terminal callback (onSuccess/onSettled/onError); start it fire-and-forget (for example with `void`) so the mutation settles while offline.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const { sourceCode } = context;
        if (!isTanStackUseMutationCallee(node.callee, sourceCode) && !isMutationOptionsCall(node)) {
          return;
        }
        const options = firstArgument(node);
        if (options === null) return;
        const reports: Node[] = [];
        collectOptionsReports(options, sourceCode, new Set<object>(), reports);
        for (const reportNode of reports) {
          context.report({ node: reportNode, messageId: 'awaitedInvalidation' });
        }
      },
    };
  },
});
