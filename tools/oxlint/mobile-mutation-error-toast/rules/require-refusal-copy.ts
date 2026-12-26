import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Node = ESTree.Node;
type Expression = ESTree.Expression;

const TOAST_RECEIVERS = new Set(['toast', 'announcingToast']);
const MUTATION_HOOKS = new Set(['useMutation']);
const MUTATION_OPTION_METHODS = new Set(['mutationOptions']);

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
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionExpression' ||
    node.type === 'FunctionDeclaration'
  );
}

function isToastErrorCall(callee: Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'error') return false;
  const receiver = unwrap(target.object as Expression);
  return receiver.type === 'Identifier' && TOAST_RECEIVERS.has(receiver.name);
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

function variableForDeclaration(
  sourceCode: SourceCode,
  identifier: ESTree.Identifier
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier as unknown as Node);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function isReferenceMutationBound(identifier: ESTree.Identifier, sourceCode: SourceCode): boolean {
  const parent = identifier.parent;
  if (parent?.type === 'CallExpression') {
    return parent.arguments[0] === identifier && isMutationCall(parent);
  }
  if (parent?.type === 'SpreadElement' && parent.argument === identifier) {
    const object = parent.parent;
    if (object?.type === 'ObjectExpression') {
      return isMutationOptionsObject(object, sourceCode, new Set());
    }
  }
  return false;
}

function isMutationOptionsObject(
  object: ESTree.ObjectExpression,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  if (visited.has(object)) return false;
  visited.add(object);
  const parent = object.parent;
  if (parent?.type === 'CallExpression') {
    return parent.arguments[0] === object && isMutationCall(parent);
  }
  if (
    parent?.type === 'VariableDeclarator' &&
    parent.id.type === 'Identifier' &&
    parent.init === object
  ) {
    const variable = variableForDeclaration(sourceCode, parent.id);
    if (variable === null) return false;
    return variable.references.some(reference =>
      isReferenceMutationBound(reference.identifier as unknown as ESTree.Identifier, sourceCode)
    );
  }
  return false;
}

function enclosingOnErrorHandler(node: Node): ESTree.ObjectProperty | null {
  let current: Node = node;
  while (current.parent) {
    const parent = current.parent;
    if (isFunctionNode(parent)) {
      const property = parent.parent;
      if (
        property?.type === 'Property' &&
        property.value === parent &&
        propertyKeyName(property as ESTree.ObjectProperty) === 'onError'
      ) {
        return property as ESTree.ObjectProperty;
      }
    }
    current = parent;
  }
  return null;
}

function firstParameterName(node: ESTree.Node): string | null {
  const params = (node as { params?: readonly Node[] }).params;
  const first = params?.[0];
  if (first === undefined) return null;
  if (first.type === 'Identifier') return first.name;
  if (first.type === 'AssignmentPattern' && first.left.type === 'Identifier') {
    return first.left.name;
  }
  return null;
}

function stableLocalInitializer(
  identifier: ESTree.IdentifierReference,
  sourceCode: SourceCode
): Expression | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null || variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  if (
    definition === undefined ||
    definition.type !== 'Variable' ||
    definition.node.type !== 'VariableDeclarator'
  ) {
    return null;
  }
  const declarator = definition.node as ESTree.VariableDeclarator;
  if (
    declarator.id.type !== 'Identifier' ||
    declarator.init === null ||
    declarator.parent.type !== 'VariableDeclaration' ||
    declarator.parent.kind !== 'const' ||
    !variable.references.every(reference => reference.init || !reference.isWrite())
  ) {
    return null;
  }
  return declarator.init;
}

function containsRawErrorMessage(
  expression: Expression,
  errorName: string,
  sourceCode: SourceCode,
  visitedVariables: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      // A classifier or refusal helper takes the error (or its message) and
      // returns localized copy; a method call on the raw string does not.
      if (callee.type === 'MemberExpression') {
        return containsRawErrorMessage(
          callee.object as Expression,
          errorName,
          sourceCode,
          visitedVariables
        );
      }
      return false;
    }
    case 'MemberExpression': {
      if (memberPropertyName(target) === 'message') {
        const receiver = unwrap(target.object as Expression);
        if (receiver.type === 'Identifier' && receiver.name === errorName) {
          return true;
        }
      }
      return containsRawErrorMessage(
        target.object as Expression,
        errorName,
        sourceCode,
        visitedVariables
      );
    }
    case 'Identifier': {
      if (target.name === errorName) return false;
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || visitedVariables.has(variable)) return false;
      const initializer = stableLocalInitializer(
        target as unknown as ESTree.IdentifierReference,
        sourceCode
      );
      if (initializer === null) return false;
      visitedVariables.add(variable);
      return containsRawErrorMessage(initializer, errorName, sourceCode, visitedVariables);
    }
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return false;
    default: {
      const keys = sourceCode.visitorKeys[target.type] ?? [];
      const record = target as unknown as Record<string, unknown>;
      for (const key of keys) {
        const child = record[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            if (
              isNode(item) &&
              containsRawErrorMessage(item as Expression, errorName, sourceCode, visitedVariables)
            ) {
              return true;
            }
          }
        } else if (
          isNode(child) &&
          containsRawErrorMessage(child as Expression, errorName, sourceCode, visitedVariables)
        ) {
          return true;
        }
      }
      return false;
    }
  }
}

/**
 * Require mobile mutation onError handlers that toast a failure to route the
 * message through localized refusal copy instead of toasting the raw server
 * `error.message`.
 */
export const requireRefusalCopyRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow toasting raw error.message from mutation onError handlers; use knownServerErrorMessage()/organizationErrorMessage() or localized copy.',
    },
    messages: {
      rawErrorMessageToast:
        'Route mutation onError toast copy through knownServerErrorMessage()/organizationErrorMessage() or a localized message instead of toasting error.message, so raw server diagnostics never reach the screen.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const { sourceCode } = context;
        if (!isToastErrorCall(node.callee)) return;
        const first = node.arguments[0];
        if (first === undefined || !isNode(first) || first.type === 'SpreadElement') return;
        const property = enclosingOnErrorHandler(node);
        if (property === null) return;
        const options = property.parent;
        if (options?.type !== 'ObjectExpression') return;
        if (!isMutationOptionsObject(options, sourceCode, new Set())) return;
        const handler = property.value;
        if (!isNode(handler)) return;
        const errorName = firstParameterName(handler);
        if (errorName === null) return;
        if (!containsRawErrorMessage(first as Expression, errorName, sourceCode)) return;
        context.report({ node, messageId: 'rawErrorMessageToast' });
      },
    };
  },
});
