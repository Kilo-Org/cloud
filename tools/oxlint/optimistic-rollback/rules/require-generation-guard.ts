import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const GENERATION_GUARDS = new Set([
  'isLatestMutationGeneration',
  'isLatestMutationGenerationForAccount',
]);
const RESTORE_METHODS = new Set(['setQueryData', 'setQueriesData']);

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

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

function childNodes(node: ESTree.Node): ESTree.Node[] {
  const children: ESTree.Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) children.push(item);
      }
      continue;
    }
    if (isNode(value)) children.push(value);
  }
  return children;
}

function propertyKeyName(property: ESTree.Property): string | null {
  const key = property.key as ESTree.Node;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function memberPropertyName(node: ESTree.MemberExpression): string | null {
  if (node.computed) {
    return node.property.type === 'Literal' && typeof node.property.value === 'string'
      ? node.property.value
      : null;
  }
  return node.property.type === 'Identifier' ? node.property.name : null;
}

function patternNames(pattern: ESTree.Node | null, names: Set<string>): void {
  if (pattern === null) return;
  switch (pattern.type) {
    case 'VariableDeclaration':
      for (const declaration of pattern.declarations) {
        patternNames(declaration.id, names);
      }
      return;
    case 'Identifier':
      names.add(pattern.name);
      return;
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        patternNames(property.type === 'RestElement' ? property.argument : property.value, names);
      }
      return;
    case 'ArrayPattern':
      for (const element of pattern.elements) {
        patternNames(element, names);
      }
      return;
    case 'AssignmentPattern':
      patternNames(pattern.left, names);
      return;
    case 'RestElement':
      patternNames(pattern.argument, names);
      return;
    default:
      return;
  }
}

function isContextDerived(
  expression: ESTree.Expression,
  derivedNames: ReadonlySet<string>
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return derivedNames.has(target.name);
    case 'MemberExpression':
      return isContextDerived(target.object as ESTree.Expression, derivedNames);
    case 'LogicalExpression':
      return (
        isContextDerived(target.left, derivedNames) || isContextDerived(target.right, derivedNames)
      );
    case 'ConditionalExpression':
      return (
        isContextDerived(target.consequent, derivedNames) ||
        isContextDerived(target.alternate, derivedNames)
      );
    case 'SequenceExpression':
      return target.expressions.some(item => isContextDerived(item, derivedNames));
    default:
      return false;
  }
}

function isCallToGuard(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  if (callee.type === 'Identifier') return GENERATION_GUARDS.has(callee.name);
  if (callee.type === 'MemberExpression') {
    const name = memberPropertyName(callee);
    return name !== null && GENERATION_GUARDS.has(name);
  }
  return false;
}

function hasGenerationGuard(body: ESTree.Node): boolean {
  const pending: ESTree.Node[] = [body];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) continue;
    if (node.type === 'CallExpression' && isCallToGuard(node)) return true;
    pending.push(...childNodes(node));
  }
  return false;
}

function collectDerivedNames(body: ESTree.Node, contextNames: ReadonlySet<string>): Set<string> {
  const derivedNames = new Set(contextNames);
  let changed = true;
  while (changed) {
    changed = false;
    const pending: ESTree.Node[] = [body];
    while (pending.length > 0) {
      const node = pending.pop();
      if (node === undefined) continue;
      if (
        node.type === 'VariableDeclarator' &&
        node.id.type === 'Identifier' &&
        node.init !== null &&
        isContextDerived(node.init, derivedNames) &&
        !derivedNames.has(node.id.name)
      ) {
        derivedNames.add(node.id.name);
        changed = true;
      }
      if (node.type === 'ForOfStatement' && isContextDerived(node.right, derivedNames)) {
        const before = derivedNames.size;
        patternNames(node.left, derivedNames);
        if (derivedNames.size !== before) changed = true;
      }
      pending.push(...childNodes(node));
    }
  }
  return derivedNames;
}

function argumentIsDerived(
  argument: ESTree.Expression | ESTree.SpreadElement,
  derivedNames: ReadonlySet<string>
): boolean {
  if (argument.type === 'SpreadElement') {
    return isContextDerived(argument.argument, derivedNames);
  }
  return isContextDerived(argument, derivedNames);
}

function reportUnguardedRestores(
  body: ESTree.Node,
  derivedNames: ReadonlySet<string>,
  report: (node: ESTree.Node) => void
): void {
  const pending: ESTree.Node[] = [body];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) continue;
    if (node.type === 'CallExpression') {
      const callee = unwrap(node.callee);
      if (callee.type === 'MemberExpression') {
        const method = memberPropertyName(callee);
        if (
          method !== null &&
          RESTORE_METHODS.has(method) &&
          node.arguments.some(argument => argumentIsDerived(argument, derivedNames))
        ) {
          report(node);
        }
      }
    }
    pending.push(...childNodes(node));
  }
}

/** Require optimistic mutation rollbacks to check the cache generation first. */
export const requireGenerationGuardRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require optimistic cache rollbacks in onError handlers to check isLatestMutationGeneration or isLatestMutationGenerationForAccount before restoring a snapshot from the mutation context.',
    },
    messages: {
      requireGenerationGuard:
        'Guard this optimistic cache restore with isLatestMutationGeneration (or isLatestMutationGenerationForAccount) so a stale failure cannot overwrite newer cache state.',
    },
  },
  create(context) {
    const inspectHandler = (handler: ESTree.Node): void => {
      if (handler.type !== 'ArrowFunctionExpression' && handler.type !== 'FunctionExpression') {
        return;
      }
      if (hasGenerationGuard(handler.body)) return;
      const contextParam = handler.params[2] ?? null;
      if (contextParam === null) return;
      const contextNames = new Set<string>();
      patternNames(contextParam, contextNames);
      if (contextNames.size === 0) return;
      const derivedNames = collectDerivedNames(handler.body, contextNames);
      reportUnguardedRestores(handler.body, derivedNames, node => {
        context.report({ node, messageId: 'requireGenerationGuard' });
      });
    };
    return {
      Property(node) {
        if (propertyKeyName(node) !== 'onError') return;
        const value = unwrap(node.value as ESTree.Expression);
        inspectHandler(value);
      },
    };
  },
});
