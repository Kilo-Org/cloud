import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const TANSTACK_QUERY_MODULE = '@tanstack/react-query';
const SETTLE_WHILE_OFFLINE_MODULE = '@/lib/query/settle-while-offline';
const MUTATE_WHILE_OFFLINE = 'MUTATE_WHILE_OFFLINE';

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

const scopeCache = new WeakMap<object, Map<string, Binding>>();

function parentOf(node: Node): Node | null {
  return (node as { parent?: Node | null }).parent ?? null;
}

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

function isFunctionNode(node: Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function collectPatternNames(pattern: unknown, names: string[]): void {
  if (pattern === null || typeof pattern !== 'object') return;
  const node = pattern as { type?: string } & Record<string, unknown>;
  switch (node.type) {
    case 'Identifier':
      if (typeof node.name === 'string') names.push(node.name);
      return;
    case 'RestElement':
      collectPatternNames(node.argument, names);
      return;
    case 'AssignmentPattern':
      collectPatternNames(node.left, names);
      return;
    case 'ArrayPattern':
      if (Array.isArray(node.elements)) {
        for (const element of node.elements) collectPatternNames(element, names);
      }
      return;
    case 'ObjectPattern':
      if (Array.isArray(node.properties)) {
        for (const property of node.properties) {
          if (property === null || typeof property !== 'object') continue;
          const entry = property as { type?: string } & Record<string, unknown>;
          if (entry.type === 'RestElement') {
            collectPatternNames(entry.argument, names);
          } else {
            collectPatternNames(entry.value, names);
          }
        }
      }
      return;
    case 'TSParameterProperty':
      collectPatternNames(node.parameter, names);
      return;
    default:
      return;
  }
}

function collectStatementBindings(
  statements: readonly unknown[],
  bindings: Map<string, Binding>,
  includeImports: boolean
): void {
  for (const raw of statements) {
    if (raw === null || typeof raw !== 'object') continue;
    const statement = raw as { type?: string } & Record<string, unknown>;

    if (statement.type === 'ImportDeclaration' && includeImports) {
      const source = (statement.source as { value?: unknown } | undefined)?.value;
      if (typeof source !== 'string') continue;
      const declarationTypeOnly = statement.importKind === 'type';
      const specifiers = Array.isArray(statement.specifiers) ? statement.specifiers : [];
      for (const rawSpecifier of specifiers) {
        if (rawSpecifier === null || typeof rawSpecifier !== 'object') continue;
        const specifier = rawSpecifier as {
          type?: string;
          importKind?: string;
          local?: { name?: unknown };
          imported?: { type?: string; name?: unknown; value?: unknown };
        };
        const local = specifier.local?.name;
        if (typeof local !== 'string') continue;
        let imported = '';
        if (specifier.type === 'ImportSpecifier') {
          const importedNode = specifier.imported;
          if (importedNode?.type === 'Identifier' && typeof importedNode.name === 'string') {
            imported = importedNode.name;
          } else if (typeof importedNode?.value === 'string') {
            imported = importedNode.value;
          }
        } else if (specifier.type === 'ImportDefaultSpecifier') {
          imported = 'default';
        } else if (specifier.type === 'ImportNamespaceSpecifier') {
          imported = '*';
        }
        bindings.set(local, {
          kind: 'import',
          source,
          imported,
          typeOnly: declarationTypeOnly || specifier.importKind === 'type',
        });
      }
      continue;
    }

    let declaration = statement;
    if (statement.type === 'ExportNamedDeclaration') {
      const exported = statement.declaration;
      if (exported === null || exported === undefined || typeof exported !== 'object') continue;
      declaration = exported as typeof statement;
    }

    if (declaration.type === 'VariableDeclaration') {
      const declarations = Array.isArray(declaration.declarations) ? declaration.declarations : [];
      for (const rawDeclarator of declarations) {
        if (rawDeclarator === null || typeof rawDeclarator !== 'object') continue;
        const declarator = rawDeclarator as { id?: unknown; init?: Expression | null };
        const names: string[] = [];
        collectPatternNames(declarator.id, names);
        for (const name of names) {
          bindings.set(name, { kind: 'variable', init: declarator.init ?? null });
        }
      }
      continue;
    }

    if (declaration.type === 'FunctionDeclaration') {
      const id = declaration.id as { type?: string; name?: unknown } | null | undefined;
      if (id?.type === 'Identifier' && typeof id.name === 'string') {
        bindings.set(id.name, { kind: 'function', node: declaration as unknown as Node });
      }
      continue;
    }

    if (
      declaration.type === 'ClassDeclaration' ||
      declaration.type === 'TSEnumDeclaration' ||
      declaration.type === 'TSInterfaceDeclaration' ||
      declaration.type === 'TSTypeAliasDeclaration'
    ) {
      const id = declaration.id as { type?: string; name?: unknown } | null | undefined;
      if (id?.type === 'Identifier' && typeof id.name === 'string') {
        bindings.set(id.name, { kind: 'other' });
      }
    }
  }
}

function collectScopeBindings(scope: Node): Map<string, Binding> {
  const cached = scopeCache.get(scope);
  if (cached !== undefined) return cached;
  const bindings = new Map<string, Binding>();
  if (scope.type === 'Program') {
    collectStatementBindings(scope.body, bindings, true);
  } else if (scope.type === 'BlockStatement') {
    collectStatementBindings(scope.body, bindings, false);
  }
  scopeCache.set(scope, bindings);
  return bindings;
}

function functionHasParam(node: Node, name: string): boolean {
  const params = (node as { params?: unknown[] }).params;
  if (!Array.isArray(params)) return false;
  const names: string[] = [];
  for (const param of params) collectPatternNames(param, names);
  return names.includes(name);
}

function resolveBinding(name: string, node: Node): Binding | null {
  let current = parentOf(node);
  while (current !== null) {
    if (current.type === 'Program' || current.type === 'BlockStatement') {
      const binding = collectScopeBindings(current).get(name);
      if (binding !== undefined) return binding;
    } else if (isFunctionNode(current) && functionHasParam(current, name)) {
      return { kind: 'other' };
    }
    current = parentOf(current);
  }
  return null;
}

function isTanStackUseMutationCallee(callee: Expression, call: Node): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    const binding = resolveBinding(target.name, call);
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
    const binding = resolveBinding(object.name, call);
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
  if (isFunctionNode(current as unknown as Node)) return;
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

function isExplicitNetworkModeValue(expression: Expression): boolean {
  const value = unwrap(expression);
  if (value.type === 'Identifier' && value.name === 'undefined') return false;
  if (value.type === 'Literal' && (value.value === null || value.value === undefined)) return false;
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

function functionReturnsNetworkMode(fn: Node, visited: Set<object>): boolean {
  if (visited.has(fn)) return false;
  visited.add(fn);
  try {
    const body = (fn as { body?: unknown }).body;
    if (body === null || body === undefined || typeof body !== 'object') return false;
    const bodyNode = body as Node;
    if (bodyNode.type !== 'BlockStatement') {
      return suppliesNetworkMode(bodyNode as Expression, visited);
    }
    const returns: Node[] = [];
    collectReturnStatements(bodyNode, returns);
    if (returns.length === 0) return false;
    return returns.every(returned => {
      const argument = (returned as { argument?: unknown }).argument;
      return (
        argument !== null &&
        argument !== undefined &&
        typeof argument === 'object' &&
        suppliesNetworkMode(argument as Expression, visited)
      );
    });
  } finally {
    visited.delete(fn);
  }
}

function identifierSuppliesNetworkMode(
  identifier: ESTree.Identifier,
  visited: Set<object>
): boolean {
  if (identifier.name === 'undefined') return false;
  const binding = resolveBinding(identifier.name, identifier);
  if (binding === null) return false;
  if (binding.kind === 'import') {
    return (
      !binding.typeOnly &&
      binding.source === SETTLE_WHILE_OFFLINE_MODULE &&
      binding.imported === MUTATE_WHILE_OFFLINE
    );
  }
  if (binding.kind === 'variable' && binding.init !== null) {
    return suppliesNetworkMode(binding.init, visited);
  }
  return false;
}

function callSuppliesNetworkMode(call: ESTree.CallExpression, visited: Set<object>): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === 'MemberExpression') {
    if (memberPropertyName(callee) === 'mutationOptions') {
      const options = firstArgument(call);
      return options !== null && suppliesNetworkMode(options, visited);
    }
  }
  if (callee.type === 'Identifier') {
    if (callee.name === 'withOrganization') {
      const options = firstArgument(call);
      return options !== null && suppliesNetworkMode(options, visited);
    }
    const binding = resolveBinding(callee.name, callee);
    if (binding !== null && binding.kind === 'function') {
      return functionReturnsNetworkMode(binding.node, visited);
    }
    if (binding !== null && binding.kind === 'variable' && binding.init !== null) {
      const init = unwrap(binding.init);
      if (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression') {
        return functionReturnsNetworkMode(init, visited);
      }
    }
  }
  return false;
}

function suppliesNetworkMode(expression: Expression, visited: Set<object>): boolean {
  const target = unwrap(expression);
  if (visited.has(target)) return false;
  visited.add(target);
  try {
    switch (target.type) {
      case 'ObjectExpression': {
        let supplied = false;
        for (const property of target.properties) {
          if (property.type === 'SpreadElement') {
            supplied = suppliesNetworkMode(property.argument, visited);
            continue;
          }
          if (property.type !== 'Property') continue;
          if (propertyKeyName(property) !== 'networkMode') continue;
          supplied = isExplicitNetworkModeValue(property.value as Expression);
        }
        return supplied;
      }
      case 'Identifier':
        return identifierSuppliesNetworkMode(target, visited);
      case 'ConditionalExpression':
        return (
          suppliesNetworkMode(target.consequent, visited) &&
          suppliesNetworkMode(target.alternate, visited)
        );
      case 'LogicalExpression':
        if (target.operator === '||' || target.operator === '??') {
          return (
            suppliesNetworkMode(target.left, visited) && suppliesNetworkMode(target.right, visited)
          );
        }
        return false;
      case 'CallExpression':
        return callSuppliesNetworkMode(target, visited);
      default:
        return false;
    }
  } finally {
    visited.delete(target);
  }
}

/**
 * Require every useMutation() call in guarded mobile modules to configure an
 * explicit non-null networkMode so a write never pauses indefinitely while the
 * connectivity manager reports offline.
 */
export const requireNetworkModeRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require explicit networkMode on useMutation() options in mobile modules; spread MUTATE_WHILE_OFFLINE or set networkMode directly.',
    },
    messages: {
      missingNetworkMode:
        'Set an explicit networkMode on this useMutation() call (for example spread MUTATE_WHILE_OFFLINE from @/lib/query/settle-while-offline) so the write settles while the device reports offline.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isTanStackUseMutationCallee(node.callee, node)) return;
        const options = firstArgument(node);
        if (options !== null && suppliesNetworkMode(options, new Set<object>())) return;
        context.report({ node, messageId: 'missingNetworkMode' });
      },
    };
  },
});
