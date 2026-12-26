import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const TANSTACK_QUERY_MODULE = '@tanstack/react-query';
const SETTLE_WHILE_OFFLINE_MODULE = '@/lib/query/settle-while-offline';
const MUTATE_WHILE_OFFLINE = 'MUTATE_WHILE_OFFLINE';
const ONLINE_NETWORK_MODE = 'online';

type Node = ESTree.Node;
type Expression = ESTree.Expression;

type ImportBinding = {
  kind: 'import';
  source: string;
  imported: string;
  typeOnly: boolean;
};
type VariableBinding = { kind: 'variable'; init: Expression | null };
type FunctionBinding = { kind: 'function'; node: Node };
type OtherBinding = { kind: 'other' };
type Binding = ImportBinding | VariableBinding | FunctionBinding | OtherBinding;

const bindingCache = new WeakMap<object, Binding>();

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

function importBindingForVariable(variable: Variable): ImportBinding | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding') continue;
    if (definition.parent?.type !== 'ImportDeclaration') continue;
    const source = definition.parent.source.value;
    if (typeof source !== 'string') continue;
    const declaration = definition.parent as {
      readonly importKind?: string;
    };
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
      kind: 'import',
      source,
      imported,
      typeOnly: declaration.importKind === 'type' || specifierTypeOnly,
    };
  }
  return null;
}

function bindingForVariable(variable: Variable): Binding {
  const cached = bindingCache.get(variable);
  if (cached !== undefined) return cached;
  const imported = importBindingForVariable(variable);
  if (imported !== null) {
    bindingCache.set(variable, imported);
    return imported;
  }
  let binding: Binding = { kind: 'other' };
  for (const definition of variable.defs) {
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      const id = definition.node.id;
      binding =
        id.type === 'Identifier'
          ? { kind: 'variable', init: definition.node.init }
          : { kind: 'other' };
      break;
    }
    if (
      definition.type === 'FunctionName' &&
      isNode(definition.node) &&
      isFunctionNode(definition.node)
    ) {
      binding = { kind: 'function', node: definition.node };
      break;
    }
  }
  bindingCache.set(variable, binding);
  return binding;
}

function resolveBinding(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode
): Binding | null {
  const variable = resolveVariable(sourceCode, identifier);
  return variable === null ? null : bindingForVariable(variable);
}

function isTanStackUseMutationCallee(callee: Expression, sourceCode: SourceCode): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    const binding = resolveBinding(target, sourceCode);
    return (
      binding !== null &&
      binding.kind === 'import' &&
      !binding.typeOnly &&
      binding.source === TANSTACK_QUERY_MODULE &&
      binding.imported === 'useMutation'
    );
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'useMutation') {
    const object = unwrap(target.object as Expression);
    if (object.type !== 'Identifier') return false;
    const binding = resolveBinding(object, sourceCode);
    return (
      binding !== null &&
      binding.kind === 'import' &&
      !binding.typeOnly &&
      binding.source === TANSTACK_QUERY_MODULE &&
      binding.imported === '*'
    );
  }
  return false;
}

function firstArgument(call: { arguments?: readonly unknown[] }): Expression | null {
  const first = call.arguments?.[0];
  if (first === null || first === undefined || typeof first !== 'object') return null;
  if ((first as { type?: string }).type === 'SpreadElement') return null;
  return first as Expression;
}

function collectReturnStatements(node: unknown, returns: Node[]): void {
  if (node === null || node === undefined || typeof node !== 'object') return;
  const current = node as { type?: string } & Record<string, unknown>;
  if (current.type === 'ReturnStatement') {
    returns.push(current as unknown as Node);
    return;
  }
  if (isNode(current) && isFunctionNode(current)) return;
  if (typeof current.type === 'string' && current.type.startsWith('TS')) return;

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
      for (const item of value) collectReturnStatements(item, returns);
    } else if (value !== null && typeof value === 'object') {
      collectReturnStatements(value, returns);
    }
  }
}

function blockTerminates(statements: readonly unknown[]): boolean {
  for (const statement of statements) {
    if (isNode(statement) && statementTerminates(statement)) return true;
  }
  return false;
}

function statementTerminates(node: Node): boolean {
  switch (node.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
      return true;
    case 'BlockStatement':
      return blockTerminates(node.body);
    case 'IfStatement':
      return (
        node.alternate !== null &&
        node.alternate !== undefined &&
        statementTerminates(node.consequent) &&
        statementTerminates(node.alternate)
      );
    case 'LabeledStatement':
      return statementTerminates(node.body);
    case 'TryStatement': {
      if (node.finalizer !== null && statementTerminates(node.finalizer)) return true;
      if (!statementTerminates(node.block)) return false;
      return node.handler === null || statementTerminates(node.handler.body);
    }
    default:
      return false;
  }
}

function isExplicitNetworkModeValue(expression: Expression): boolean {
  const value = unwrap(expression);
  if (value.type === 'Identifier' && value.name === 'undefined') return false;
  if (value.type === 'Literal') {
    if (value.value === null || value.value === undefined) return false;
    if (value.value === ONLINE_NETWORK_MODE) return false;
    return true;
  }
  if (value.type === 'UnaryExpression' && value.operator === 'void') return false;
  if (value.type === 'ConditionalExpression') {
    return (
      isExplicitNetworkModeValue(value.consequent) && isExplicitNetworkModeValue(value.alternate)
    );
  }
  if (value.type === 'LogicalExpression' && (value.operator === '||' || value.operator === '??')) {
    return isExplicitNetworkModeValue(value.left) && isExplicitNetworkModeValue(value.right);
  }
  return true;
}

function functionReturnsNetworkMode(
  fn: Node,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  if (visited.has(fn)) return false;
  visited.add(fn);
  try {
    const body = (fn as { body?: unknown }).body;
    if (body === null || body === undefined || typeof body !== 'object') return false;
    const bodyNode = body as Node;
    if (bodyNode.type !== 'BlockStatement') {
      return suppliesNetworkMode(bodyNode as Expression, sourceCode, visited);
    }
    const returns: Node[] = [];
    collectReturnStatements(bodyNode, returns);
    if (returns.length === 0) return false;
    if (!blockTerminates(bodyNode.body)) return false;
    return returns.every(returned => {
      const argument = (returned as { argument?: unknown }).argument;
      return (
        argument !== null &&
        argument !== undefined &&
        typeof argument === 'object' &&
        suppliesNetworkMode(argument as Expression, sourceCode, visited)
      );
    });
  } finally {
    visited.delete(fn);
  }
}

function identifierSuppliesNetworkMode(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  if (identifier.name === 'undefined') return false;
  const binding = resolveBinding(identifier, sourceCode);
  if (binding === null) return false;
  if (binding.kind === 'import') {
    return (
      !binding.typeOnly &&
      binding.source === SETTLE_WHILE_OFFLINE_MODULE &&
      binding.imported === MUTATE_WHILE_OFFLINE
    );
  }
  if (binding.kind === 'variable' && binding.init !== null) {
    return suppliesNetworkMode(binding.init, sourceCode, visited);
  }
  return false;
}

function callSuppliesNetworkMode(
  call: ESTree.CallExpression,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === 'MemberExpression') {
    if (memberPropertyName(callee) === 'mutationOptions') {
      const options = firstArgument(call);
      return options !== null && suppliesNetworkMode(options, sourceCode, visited);
    }
  }
  if (callee.type === 'Identifier') {
    if (callee.name === 'withOrganization') {
      const options = firstArgument(call);
      return options !== null && suppliesNetworkMode(options, sourceCode, visited);
    }
    const binding = resolveBinding(callee, sourceCode);
    if (binding !== null && binding.kind === 'function') {
      return functionReturnsNetworkMode(binding.node, sourceCode, visited);
    }
    if (binding !== null && binding.kind === 'variable' && binding.init !== null) {
      const init = unwrap(binding.init);
      if (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression') {
        return functionReturnsNetworkMode(init, sourceCode, visited);
      }
    }
  }
  return false;
}

function networkModeAfterSpread(
  expression: Expression,
  supplied: boolean,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  const target = unwrap(expression);
  if (visited.has(target)) return false;
  visited.add(target);
  try {
    switch (target.type) {
      case 'ObjectExpression':
        return objectNetworkModeAfterSpread(target, supplied, sourceCode, visited);
      case 'Identifier': {
        const binding = resolveBinding(target, sourceCode);
        if (binding === null) return false;
        if (binding.kind === 'import') {
          return (
            !binding.typeOnly &&
            binding.source === SETTLE_WHILE_OFFLINE_MODULE &&
            binding.imported === MUTATE_WHILE_OFFLINE
          );
        }
        if (binding.kind === 'variable' && binding.init !== null) {
          return networkModeAfterSpread(binding.init, supplied, sourceCode, visited);
        }
        return false;
      }
      case 'ConditionalExpression':
        return (
          networkModeAfterSpread(target.consequent, supplied, sourceCode, visited) &&
          networkModeAfterSpread(target.alternate, supplied, sourceCode, visited)
        );
      case 'LogicalExpression':
        if (target.operator === '||' || target.operator === '??') {
          return (
            networkModeAfterSpread(target.left, supplied, sourceCode, visited) &&
            networkModeAfterSpread(target.right, supplied, sourceCode, visited)
          );
        }
        if (target.operator === '&&') {
          // A falsy left operand spreads nothing and preserves the current mode.
          if (!supplied) return false;
          return networkModeAfterSpread(target.right, supplied, sourceCode, visited);
        }
        return false;
      default:
        // Unknown spread expressions may override networkMode.
        return false;
    }
  } finally {
    visited.delete(target);
  }
}

function objectNetworkModeAfterSpread(
  object: ESTree.ObjectExpression,
  supplied: boolean,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  let current = supplied;
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      current = networkModeAfterSpread(property.argument, current, sourceCode, visited);
      continue;
    }
    if (property.type !== 'Property') continue;
    if (propertyKeyName(property) !== 'networkMode') continue;
    current = isExplicitNetworkModeValue(property.value as Expression);
  }
  return current;
}

function suppliesNetworkMode(
  expression: Expression,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  const target = unwrap(expression);
  if (visited.has(target)) return false;
  visited.add(target);
  try {
    switch (target.type) {
      case 'ObjectExpression':
        return objectNetworkModeAfterSpread(target, false, sourceCode, visited);
      case 'Identifier':
        return identifierSuppliesNetworkMode(target, sourceCode, visited);
      case 'ConditionalExpression':
        return (
          suppliesNetworkMode(target.consequent, sourceCode, visited) &&
          suppliesNetworkMode(target.alternate, sourceCode, visited)
        );
      case 'LogicalExpression':
        if (target.operator === '||' || target.operator === '??') {
          return (
            suppliesNetworkMode(target.left, sourceCode, visited) &&
            suppliesNetworkMode(target.right, sourceCode, visited)
          );
        }
        return false;
      case 'CallExpression':
        return callSuppliesNetworkMode(target, sourceCode, visited);
      default:
        return false;
    }
  } finally {
    visited.delete(target);
  }
}

/**
 * Require every useMutation() call in guarded mobile modules to configure an
 * explicit offline-settling networkMode (not null or 'online') so a write never
 * pauses indefinitely while the connectivity manager reports offline.
 */
export const requireNetworkModeRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        "Require an explicit offline-settling networkMode (not null or 'online') on useMutation() options in mobile modules; spread MUTATE_WHILE_OFFLINE or set networkMode directly.",
    },
    messages: {
      missingNetworkMode:
        "Set an explicit networkMode other than 'online' on this useMutation() call (for example spread MUTATE_WHILE_OFFLINE from @/lib/query/settle-while-offline) so the write settles while the device reports offline.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const { sourceCode } = context;
        if (!isTanStackUseMutationCallee(node.callee, sourceCode)) return;
        const options = firstArgument(node);
        if (options !== null && suppliesNetworkMode(options, sourceCode, new Set<object>())) return;
        context.report({ node, messageId: 'missingNetworkMode' });
      },
    };
  },
});
