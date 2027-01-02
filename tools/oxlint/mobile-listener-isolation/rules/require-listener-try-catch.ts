import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Node = ESTree.Node;
type Expression = ESTree.Expression;
type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

const LISTENER_COLLECTION_NAME = /(?:listener|subscriber|observer)/i;
const LISTENER_BINDING_NAME = /(?:listener|subscriber|observer)$/i;
const EXPRESSION_WRAPPERS = new Set([
  'ParenthesizedExpression',
  'ChainExpression',
  'TSAsExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
]);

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

function unwrapExpression(expression: Expression): Expression {
  let current = expression;
  for (;;) {
    if (!EXPRESSION_WRAPPERS.has(current.type)) return current;
    current = (current as { readonly expression: Expression }).expression;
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

function expressionMatchesListenerCollection(expression: Expression): boolean {
  const target = unwrapExpression(expression);
  if (target.type === 'Identifier') {
    return LISTENER_COLLECTION_NAME.test(target.name);
  }
  if (target.type === 'MemberExpression') {
    const name = memberPropertyName(target);
    if (name !== null && LISTENER_COLLECTION_NAME.test(name)) return true;
    return expressionMatchesListenerCollection(target.object as Expression);
  }
  if (target.type === 'CallExpression' || target.type === 'NewExpression') {
    if (expressionMatchesListenerCollection(target.callee as Expression)) return true;
    return target.arguments.some(argument => expressionMatchesListenerCollection(argument));
  }
  if (target.type === 'SpreadElement') {
    return expressionMatchesListenerCollection(target.argument as Expression);
  }
  if (target.type === 'ArrayExpression') {
    return target.elements.some(element => {
      if (element === null || element === undefined) return false;
      if (element.type === 'SpreadElement') {
        return expressionMatchesListenerCollection(element.argument as Expression);
      }
      return expressionMatchesListenerCollection(element as Expression);
    });
  }
  if (target.type === 'LogicalExpression') {
    return (
      expressionMatchesListenerCollection(target.left) ||
      expressionMatchesListenerCollection(target.right)
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      expressionMatchesListenerCollection(target.test) ||
      expressionMatchesListenerCollection(target.consequent) ||
      expressionMatchesListenerCollection(target.alternate)
    );
  }
  if (target.type === 'SequenceExpression') {
    return target.expressions.some(expression => expressionMatchesListenerCollection(expression));
  }
  if (target.type === 'AwaitExpression') {
    return expressionMatchesListenerCollection(target.argument);
  }
  return false;
}

type Binding = {
  readonly identifier: ESTree.Identifier;
  readonly name: string;
};

function collectPatternBindings(pattern: Node, bindings: Binding[]): void {
  if (pattern.type === 'Identifier') {
    bindings.push({ identifier: pattern, name: pattern.name });
    return;
  }
  if (pattern.type === 'RestElement') {
    collectPatternBindings(pattern.argument as Node, bindings);
    return;
  }
  if (pattern.type === 'AssignmentPattern') {
    collectPatternBindings(pattern.left as Node, bindings);
    return;
  }
  if (pattern.type === 'ArrayPattern') {
    for (const element of pattern.elements) {
      if (element !== null && element !== undefined) {
        collectPatternBindings(element as Node, bindings);
      }
    }
    return;
  }
  if (pattern.type === 'ObjectPattern') {
    for (const property of pattern.properties) {
      if (property.type === 'RestElement') {
        collectPatternBindings(property.argument as Node, bindings);
      } else if (property.type === 'Property') {
        collectPatternBindings(property.value as Node, bindings);
      }
    }
  }
}

function collectLoopBindings(left: Node): Binding[] {
  const bindings: Binding[] = [];
  if (left.type === 'VariableDeclaration') {
    for (const declaration of left.declarations) {
      collectPatternBindings(declaration.id as Node, bindings);
    }
  } else {
    collectPatternBindings(left, bindings);
  }
  return bindings;
}

function collectCallbackBindings(params: readonly Node[]): Binding[] {
  const bindings: Binding[] = [];
  for (const param of params) {
    collectPatternBindings(param, bindings);
  }
  return bindings;
}

function resolveVariable(sourceCode: SourceCode, identifier: ESTree.Identifier): Variable | null {
  let scope: Scope | null = sourceCode.getScope(
    identifier as unknown as ESTree.IdentifierReference
  );
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function directCallForReference(
  reference: Variable['references'][number]
): ESTree.CallExpression | null {
  if (reference.init) return null;
  let current = reference.identifier as unknown as Node;
  for (;;) {
    const parent = current.parent as Node | null | undefined;
    if (parent === null || parent === undefined) break;
    if (
      EXPRESSION_WRAPPERS.has(parent.type) &&
      (parent as { readonly expression?: unknown }).expression === current
    ) {
      current = parent;
      continue;
    }
    break;
  }
  const parent = current.parent as Node | null | undefined;
  if (parent?.type === 'CallExpression' && parent.callee === current) {
    return parent;
  }
  return null;
}

type CallDisposition = 'deferred' | 'isolated' | 'unisolated';

function classifyCall(
  call: ESTree.CallExpression,
  stopNode: Node,
  rootFunction: FunctionNode | null
): CallDisposition {
  let child: Node = call;
  let cursor = call.parent as Node | null | undefined;
  while (cursor !== null && cursor !== undefined) {
    if (cursor === rootFunction) return 'unisolated';
    if (isFunctionNode(cursor)) return 'deferred';
    if (cursor.type === 'TryStatement') {
      if (child === cursor.block && cursor.handler !== null) return 'isolated';
    }
    if (cursor === stopNode) return 'unisolated';
    child = cursor;
    cursor = cursor.parent as Node | null | undefined;
  }
  return 'deferred';
}

function reportUnisolatedReferences(
  report: (call: ESTree.CallExpression) => void,
  sourceCode: SourceCode,
  bindings: readonly Binding[],
  stopNode: Node,
  rootFunction: FunctionNode | null
): void {
  const reportedCalls = new Set<Node>();
  for (const binding of bindings) {
    const variable = resolveVariable(sourceCode, binding.identifier);
    if (variable === null) continue;
    for (const reference of variable.references) {
      const call = directCallForReference(reference);
      if (call === null || reportedCalls.has(call)) continue;
      if (classifyCall(call, stopNode, rootFunction) !== 'unisolated') continue;
      reportedCalls.add(call);
      report(call);
    }
  }
}

/**
 * Require each synchronous listener/subscriber/observer invocation in a loop
 * or `.forEach` callback to run inside its own `try { ... } catch` block so one
 * throwing listener cannot skip the remaining notifications.
 */
export const requireListenerTryCatchRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require per-listener try/catch isolation for synchronous listener invocations in listener loops and forEach callbacks.',
    },
    messages: {
      requireTryCatch:
        'Wrap each listener invocation in try/catch inside the loop so one throwing listener cannot skip the remaining notifications.',
    },
  },
  createOnce(context) {
    const report = (call: ESTree.CallExpression): void => {
      context.report({ node: call, messageId: 'requireTryCatch' });
    };
    return {
      ForOfStatement(node: ESTree.ForOfStatement) {
        const bindings = collectLoopBindings(node.left as Node);
        if (bindings.length === 0) return;
        const collectionMatches = expressionMatchesListenerCollection(node.right as Expression);
        const listenerBindings = bindings.filter(
          binding => collectionMatches || LISTENER_BINDING_NAME.test(binding.name)
        );
        if (listenerBindings.length === 0) return;
        reportUnisolatedReferences(
          report,
          context.sourceCode,
          listenerBindings,
          node.body as Node,
          null
        );
      },
      CallExpression(node: ESTree.CallExpression) {
        const callee = unwrapExpression(node.callee as Expression);
        if (callee.type !== 'MemberExpression') return;
        if (memberPropertyName(callee) !== 'forEach') return;
        const callback = node.arguments[0];
        if (
          callback === undefined ||
          callback === null ||
          !isNode(callback) ||
          !isFunctionNode(callback)
        ) {
          return;
        }
        const bindings = collectCallbackBindings(callback.params as readonly Node[]);
        if (bindings.length === 0) return;
        const collectionMatches = expressionMatchesListenerCollection(callee.object as Expression);
        const listenerBindings = bindings.filter(
          binding => collectionMatches || LISTENER_BINDING_NAME.test(binding.name)
        );
        if (listenerBindings.length === 0) return;
        reportUnisolatedReferences(
          report,
          context.sourceCode,
          listenerBindings,
          callback,
          callback
        );
      },
    };
  },
});
