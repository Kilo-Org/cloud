import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const TANSTACK_QUERY_MODULE = '@tanstack/react-query';
const TERMINAL_CALLBACKS = new Set(['onSettled', 'onSuccess', 'onError']);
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

function propertyKeyName(property: ESTree.Property): string | null {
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

function isImportedFromTanStack(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode,
  importedName: string
): boolean {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return false;
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding') continue;
    if (definition.parent?.type !== 'ImportDeclaration') continue;
    if (definition.parent.source.value !== TANSTACK_QUERY_MODULE) continue;
    const declaration = definition.parent as { readonly importKind?: string };
    if (declaration.importKind === 'type') continue;
    const node = definition.node as Node;
    if (node.type === 'ImportNamespaceSpecifier') {
      if (importedName === '*') return true;
      continue;
    }
    if (node.type === 'ImportSpecifier') {
      if ((node as { readonly importKind?: string }).importKind === 'type') continue;
      const importedNode = node.imported;
      const imported =
        importedNode.type === 'Identifier'
          ? importedNode.name
          : typeof importedNode.value === 'string'
            ? importedNode.value
            : null;
      if (imported === importedName) return true;
    }
  }
  return false;
}

function isTanStackUseMutationCallee(callee: Expression, sourceCode: SourceCode): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    return isImportedFromTanStack(target, sourceCode, 'useMutation');
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'useMutation') {
    const object = unwrap(target.object as Expression);
    if (object.type !== 'Identifier') return false;
    return isImportedFromTanStack(object, sourceCode, '*');
  }
  return false;
}

function isMutationOptionsCallee(callee: Expression): boolean {
  const target = unwrap(callee);
  return target.type === 'MemberExpression' && memberPropertyName(target) === 'mutationOptions';
}

function firstArgument(call: ESTree.CallExpression): Expression | null {
  const first = call.arguments[0];
  if (first === undefined || first === null) return null;
  if (first.type === 'SpreadElement') return null;
  return first as Expression;
}

function isInvalidationHelperName(name: string): boolean {
  return name.startsWith('invalidate');
}

function isInvalidationCall(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type === 'Identifier') return isInvalidationHelperName(callee.name);
  if (callee.type === 'MemberExpression') {
    if (memberPropertyName(callee) === 'invalidateQueries') return true;
    const property = memberPropertyName(callee);
    if (property !== null && PROMISE_COMBINATORS.has(property)) {
      const object = unwrap(callee.object as Expression);
      if (object.type === 'Identifier' && object.name === 'Promise') {
        const first = target.arguments[0];
        if (first === undefined || first === null) return false;
        const unpackedFirst = unwrap(first as Expression);
        if (unpackedFirst.type === 'ArrayExpression') {
          return unpackedFirst.elements.some(element => {
            if (element === null || element.type === 'SpreadElement') return false;
            return isInvalidationCall(element as Expression);
          });
        }
        return target.arguments.some(argument => {
          if (!isNode(argument) || argument.type === 'SpreadElement') return false;
          return isInvalidationCall(argument as Expression);
        });
      }
    }
  }
  return false;
}

function callbackFunction(node: Node): Node | null {
  if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    return node;
  }
  return null;
}

function collectTerminalInvalidations(node: unknown, reports: Node[]): void {
  if (node === null || node === undefined || typeof node !== 'object') return;
  const current = node as { type?: string } & Record<string, unknown>;
  if (current.type === 'AwaitExpression') {
    const argument = (current as unknown as ESTree.AwaitExpression).argument;
    if (argument !== null && argument !== undefined) {
      const unwrapped = unwrap(argument as Expression);
      if (isInvalidationCall(unwrapped)) {
        reports.push(current as unknown as ESTree.AwaitExpression);
      }
    }
  } else if (current.type === 'ReturnStatement') {
    const argument = (current as unknown as { readonly argument?: unknown }).argument;
    if (argument !== null && argument !== undefined && isNode(argument)) {
      if (isInvalidationCall(unwrap(argument as Expression))) {
        reports.push(argument);
      }
    }
  }
  if (isNode(current) && isFunctionNode(current)) return;
  if (typeof current.type === 'string' && current.type.startsWith('TS')) {
    const expression = (current as { readonly expression?: unknown }).expression;
    if (expression !== undefined) collectTerminalInvalidations(expression, reports);
    return;
  }

  for (const [key, value] of Object.entries(current)) {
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
    if (Array.isArray(value)) {
      for (const item of value) collectTerminalInvalidations(item, reports);
    } else if (value !== null && typeof value === 'object') {
      collectTerminalInvalidations(value, reports);
    }
  }
}

function terminalInvalidationsInCallbacks(options: Expression): Node[] {
  const target = unwrap(options);
  if (target.type !== 'ObjectExpression') return [];
  const reports: Node[] = [];
  for (const property of target.properties) {
    if (property.type !== 'Property') continue;
    const name = propertyKeyName(property);
    if (name === null || !TERMINAL_CALLBACKS.has(name)) continue;
    const fn = callbackFunction(unwrap(property.value as Expression));
    if (fn === null) continue;
    const body = (fn as { body?: unknown }).body;
    if (body !== undefined && body !== null && isNode(body)) {
      if (fn.type === 'ArrowFunctionExpression' && body.type !== 'BlockStatement') {
        if (isInvalidationCall(unwrap(body as Expression))) {
          reports.push(body);
        }
      }
      collectTerminalInvalidations(body, reports);
    }
  }
  return reports;
}

/**
 * Disallow awaiting or returning query invalidation inside mutation terminal
 * callbacks (onSettled, onSuccess, onError). TanStack Query waits for returned
 * promises, so an awaited or returned invalidation blocks mutation settlement
 * until refetches finish.
 *
 * The rule is syntactic: it inspects inline callback bodies in inline options
 * objects and matches invalidation calls by name. Callbacks passed by reference,
 * options objects behind identifiers or spreads, and helpers aliased behind
 * unrelated names are intentionally outside its scope.
 */
export const noAwaitedInvalidationRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow awaiting or returning query invalidation (invalidateQueries, invalidate* helpers, or Promise.all/allSettled/race wrapping them) inside useMutation/mutationOptions terminal callbacks.',
    },
    messages: {
      awaitedInvalidation:
        'Do not await or return query invalidation inside a mutation terminal callback; fire-and-forget with void so the mutation settles while offline.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const { sourceCode } = context;
        if (
          !isTanStackUseMutationCallee(node.callee, sourceCode) &&
          !isMutationOptionsCallee(node.callee)
        ) {
          return;
        }
        const options = firstArgument(node);
        if (options === null) return;
        for (const reportNode of terminalInvalidationsInCallbacks(options)) {
          context.report({ node: reportNode, messageId: 'awaitedInvalidation' });
        }
      },
    };
  },
});
