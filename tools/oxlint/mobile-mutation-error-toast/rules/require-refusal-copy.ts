import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Node = ESTree.Node;
type Expression = ESTree.Expression;

const TOAST_RECEIVERS = new Set(['toast', 'announcingToast']);
const MUTATION_HOOKS = new Set(['useMutation']);
const MUTATION_OPTION_METHODS = new Set(['mutationOptions']);

type ParameterTaint = 'error' | 'message';

type RawErrorBindings = {
  errorVariables: Set<Variable>;
  messageVariables: Set<Variable>;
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

function isTransparentWrapper(node: Node): boolean {
  return (
    node.type === 'ParenthesizedExpression' ||
    node.type === 'ChainExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSSatisfiesExpression'
  );
}

function parentOutsideWrappers(node: Node): Node | null {
  let parent: Node | null = node.parent;
  while (parent !== null && isTransparentWrapper(parent)) {
    parent = parent.parent;
  }
  return parent;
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

function functionVariable(fn: Node, sourceCode: SourceCode): Variable | null {
  if (fn.type === 'FunctionDeclaration') {
    return fn.id === null ? null : variableForDeclaration(sourceCode, fn.id);
  }
  const parent = parentOutsideWrappers(fn);
  if (
    parent?.type === 'VariableDeclarator' &&
    parent.id.type === 'Identifier' &&
    parent.init !== null &&
    unwrap(parent.init as Expression) === fn
  ) {
    return variableForDeclaration(sourceCode, parent.id);
  }
  return null;
}

function functionParams(fn: Node): readonly Node[] {
  return (fn as { params?: readonly Node[] }).params ?? [];
}

function enclosingFunction(node: Node): Node | null {
  let current: Node | null = node.parent;
  while (current !== null) {
    if (isFunctionNode(current)) return current;
    current = current.parent;
  }
  return null;
}

function isReferenceMutationBound(
  identifier: ESTree.Identifier,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  const parent = parentOutsideWrappers(identifier);
  if (parent?.type === 'CallExpression') {
    const first = parent.arguments[0];
    if (first !== undefined && isNode(first) && first.type !== 'SpreadElement') {
      return unwrap(first as Expression) === identifier && isMutationCall(parent);
    }
    return false;
  }
  if (parent?.type === 'SpreadElement' && parent.argument === identifier) {
    const object = parentOutsideWrappers(parent);
    if (object?.type === 'ObjectExpression') {
      return isMutationOptionsObject(object, sourceCode, visited);
    }
  }
  return false;
}

function isOptionsValueMutationBound(
  expression: Expression,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  if (visited.has(expression)) return false;
  visited.add(expression);
  const parent = parentOutsideWrappers(expression);
  if (parent?.type === 'CallExpression') {
    const first = parent.arguments[0];
    if (
      first !== undefined &&
      isNode(first) &&
      first.type !== 'SpreadElement' &&
      unwrap(first as Expression) === expression &&
      isMutationCall(parent)
    ) {
      return true;
    }
  }
  if (
    parent?.type === 'VariableDeclarator' &&
    parent.id.type === 'Identifier' &&
    parent.init !== null &&
    unwrap(parent.init as Expression) === expression
  ) {
    const variable = variableForDeclaration(sourceCode, parent.id);
    if (variable === null) return false;
    return variable.references.some(reference =>
      isReferenceMutationBound(
        reference.identifier as unknown as ESTree.Identifier,
        sourceCode,
        visited
      )
    );
  }
  if (parent?.type === 'SpreadElement' && parent.argument === expression) {
    const object = parentOutsideWrappers(parent);
    if (object?.type === 'ObjectExpression') {
      return isMutationOptionsObject(object, sourceCode, visited);
    }
  }
  return false;
}

function isFunctionResultMutationBound(
  fn: Node,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  if (visited.has(fn)) return false;
  visited.add(fn);
  const variable = functionVariable(fn, sourceCode);
  if (variable === null) return false;
  return variable.references.some(reference => {
    const identifier = reference.identifier as unknown as ESTree.Identifier;
    const call = parentOutsideWrappers(identifier);
    if (call?.type !== 'CallExpression' || call.callee !== identifier) return false;
    return isOptionsValueMutationBound(call, sourceCode, visited);
  });
}

function returnedExpressionOwnerFunction(expression: Expression): Node | null {
  const parent = parentOutsideWrappers(expression);
  if (parent?.type === 'ArrowFunctionExpression') {
    return isNode(parent.body) && unwrap(parent.body as Expression) === expression ? parent : null;
  }
  if (
    parent?.type === 'ReturnStatement' &&
    parent.argument !== null &&
    unwrap(parent.argument as Expression) === expression
  ) {
    return enclosingFunction(parent);
  }
  return null;
}

function isMutationOptionsObject(
  object: ESTree.ObjectExpression,
  sourceCode: SourceCode,
  visited: Set<object>
): boolean {
  if (visited.has(object)) return false;
  visited.add(object);
  const parent = parentOutsideWrappers(object);
  if (parent?.type === 'CallExpression') {
    const first = parent.arguments[0];
    if (
      first !== undefined &&
      isNode(first) &&
      first.type !== 'SpreadElement' &&
      unwrap(first as Expression) === object &&
      isMutationCall(parent)
    ) {
      return true;
    }
  }
  if (
    parent?.type === 'VariableDeclarator' &&
    parent.id.type === 'Identifier' &&
    parent.init !== null &&
    unwrap(parent.init as Expression) === object
  ) {
    const variable = variableForDeclaration(sourceCode, parent.id);
    if (variable === null) return false;
    return variable.references.some(reference =>
      isReferenceMutationBound(
        reference.identifier as unknown as ESTree.Identifier,
        sourceCode,
        visited
      )
    );
  }
  const owner = returnedExpressionOwnerFunction(object);
  if (owner !== null) {
    return isFunctionResultMutationBound(owner, sourceCode, visited);
  }
  return false;
}

function propertyValueMatches(property: ESTree.ObjectProperty, fn: Node): boolean {
  if (!isNode(property.value)) return false;
  return property.value === fn || unwrap(property.value as Expression) === fn;
}

function propertyValueIsReference(
  property: ESTree.ObjectProperty,
  identifier: ESTree.Identifier
): boolean {
  if (!isNode(property.value) || property.value.type !== 'Identifier') return false;
  return property.value === identifier || property.value.name === identifier.name;
}

function isDirectMutationHandler(fn: Node, sourceCode: SourceCode): boolean {
  const parent = parentOutsideWrappers(fn);
  if (parent?.type === 'Property') {
    const property = parent as ESTree.ObjectProperty;
    if (propertyKeyName(property) === 'onError' && propertyValueMatches(property, fn)) {
      const object = parentOutsideWrappers(property);
      if (object?.type === 'ObjectExpression') {
        return isMutationOptionsObject(object, sourceCode, new Set());
      }
    }
  }
  const variable = functionVariable(fn, sourceCode);
  if (variable === null) return false;
  return variable.references.some(reference => {
    const identifier = reference.identifier as unknown as ESTree.Identifier;
    const property = parentOutsideWrappers(identifier);
    if (property?.type !== 'Property') return false;
    const objectProperty = property as ESTree.ObjectProperty;
    if (propertyKeyName(objectProperty) !== 'onError') return false;
    if (!propertyValueIsReference(objectProperty, identifier)) return false;
    const object = parentOutsideWrappers(objectProperty);
    return (
      object?.type === 'ObjectExpression' && isMutationOptionsObject(object, sourceCode, new Set())
    );
  });
}

function patternContainsBinding(node: Node, target: Node): boolean {
  if (node === target) return true;
  switch (node.type) {
    case 'Identifier':
      return target.type === 'Identifier' && node.name === target.name;
    case 'AssignmentPattern':
      return patternContainsBinding(node.left, target);
    case 'RestElement':
      return patternContainsBinding(node.argument, target);
    case 'ObjectPattern':
      return node.properties.some(property =>
        property.type === 'Property'
          ? patternContainsBinding(property.value as Node, target)
          : patternContainsBinding(property.argument, target)
      );
    case 'ArrayPattern':
      return node.elements.some(element =>
        element === null ? false : patternContainsBinding(element, target)
      );
    default:
      return false;
  }
}

function objectPatternBindsMessage(pattern: ESTree.ObjectPattern, target: Node): boolean {
  return pattern.properties.some(property => {
    if (property.type !== 'Property') return false;
    if (propertyKeyName(property as ESTree.ObjectProperty) !== 'message') return false;
    return patternContainsBinding(property.value as Node, target);
  });
}

function bindParameterPattern(
  pattern: Node | undefined,
  kind: ParameterTaint,
  sourceCode: SourceCode,
  bindings: RawErrorBindings
): void {
  if (pattern === undefined) return;
  switch (pattern.type) {
    case 'AssignmentPattern': {
      bindParameterPattern(pattern.left, kind, sourceCode, bindings);
      return;
    }
    case 'Identifier': {
      const variable = variableForDeclaration(sourceCode, pattern);
      if (variable === null) return;
      if (kind === 'error') {
        bindings.errorVariables.add(variable);
      } else {
        bindings.messageVariables.add(variable);
      }
      return;
    }
    case 'ObjectPattern': {
      if (kind !== 'error') return;
      for (const property of pattern.properties) {
        if (property.type !== 'Property') continue;
        const objectProperty = property as ESTree.ObjectProperty;
        if (propertyKeyName(objectProperty) !== 'message') continue;
        bindParameterPattern(objectProperty.value as Node, 'message', sourceCode, bindings);
      }
      return;
    }
    default:
      return;
  }
}

function bindingsForParameters(
  fn: Node,
  tainted: Map<number, ParameterTaint>,
  sourceCode: SourceCode
): RawErrorBindings | null {
  const bindings: RawErrorBindings = {
    errorVariables: new Set(),
    messageVariables: new Set(),
  };
  const params = functionParams(fn);
  for (const [index, kind] of tainted) {
    bindParameterPattern(params[index], kind, sourceCode, bindings);
  }
  if (bindings.errorVariables.size === 0 && bindings.messageVariables.size === 0) {
    return null;
  }
  return bindings;
}

function isErrorReference(
  expression: Expression,
  sourceCode: SourceCode,
  bindings: RawErrorBindings,
  visited: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null) return false;
  if (bindings.errorVariables.has(variable)) return true;
  if (visited.has(variable)) return false;
  visited.add(variable);
  const initializer = stableLocalInitializer(
    target as unknown as ESTree.IdentifierReference,
    sourceCode
  );
  if (initializer === null) return false;
  return isErrorReference(initializer, sourceCode, bindings, visited);
}

function destructuredRawMessageVariable(
  variable: Variable,
  sourceCode: SourceCode,
  bindings: RawErrorBindings
): boolean {
  const defs = variable.defs;
  if (defs.length !== 1) return false;
  const definition = defs[0];
  if (
    definition === undefined ||
    definition.type !== 'Variable' ||
    definition.node.type !== 'VariableDeclarator'
  ) {
    return false;
  }
  const declarator = definition.node as ESTree.VariableDeclarator;
  if (
    declarator.id.type !== 'ObjectPattern' ||
    declarator.init === null ||
    declarator.parent.type !== 'VariableDeclaration' ||
    declarator.parent.kind !== 'const' ||
    !variable.references.every(reference => reference.init || !reference.isWrite())
  ) {
    return false;
  }
  const boundIdentifier = variable.identifiers[0];
  if (boundIdentifier === undefined) return false;
  if (!objectPatternBindsMessage(declarator.id, boundIdentifier)) return false;
  return isErrorReference(declarator.init, sourceCode, bindings, new Set());
}

function containsRawErrorMessage(
  expression: Expression,
  bindings: RawErrorBindings,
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
          bindings,
          sourceCode,
          visitedVariables
        );
      }
      return false;
    }
    case 'MemberExpression': {
      if (memberPropertyName(target) === 'message') {
        const receiver = unwrap(target.object as Expression);
        if (
          receiver.type === 'Identifier' &&
          isErrorReference(receiver, sourceCode, bindings, new Set())
        ) {
          return true;
        }
      }
      return containsRawErrorMessage(
        target.object as Expression,
        bindings,
        sourceCode,
        visitedVariables
      );
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null) return false;
      if (bindings.messageVariables.has(variable)) return true;
      if (visitedVariables.has(variable)) return false;
      visitedVariables.add(variable);
      if (destructuredRawMessageVariable(variable, sourceCode, bindings)) return true;
      const initializer = stableLocalInitializer(
        target as unknown as ESTree.IdentifierReference,
        sourceCode
      );
      if (initializer === null) return false;
      return containsRawErrorMessage(initializer, bindings, sourceCode, visitedVariables);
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
              containsRawErrorMessage(item as Expression, bindings, sourceCode, visitedVariables)
            ) {
              return true;
            }
          }
        } else if (
          isNode(child) &&
          containsRawErrorMessage(child as Expression, bindings, sourceCode, visitedVariables)
        ) {
          return true;
        }
      }
      return false;
    }
  }
}

function collectFunctionBindings(
  fn: Node,
  sourceCode: SourceCode,
  visited: Set<Node>
): RawErrorBindings | null {
  if (visited.has(fn)) return null;
  visited.add(fn);
  try {
    const tainted = new Map<number, ParameterTaint>();
    if (isDirectMutationHandler(fn, sourceCode)) {
      tainted.set(0, 'error');
    }
    const variable = functionVariable(fn, sourceCode);
    if (variable !== null) {
      for (const reference of variable.references) {
        const identifier = reference.identifier as unknown as ESTree.Identifier;
        const call = parentOutsideWrappers(identifier);
        if (call?.type !== 'CallExpression' || call.callee !== identifier) continue;
        const callerFn = enclosingFunction(call);
        if (callerFn === null || callerFn === fn) continue;
        const callerBindings = collectFunctionBindings(callerFn, sourceCode, visited);
        if (callerBindings === null) continue;
        const params = functionParams(fn);
        for (let index = 0; index < params.length; index += 1) {
          if (tainted.has(index)) continue;
          const argument = call.arguments[index];
          if (argument === undefined || !isNode(argument) || argument.type === 'SpreadElement') {
            continue;
          }
          if (isErrorReference(argument as Expression, sourceCode, callerBindings, new Set())) {
            tainted.set(index, 'error');
          } else if (containsRawErrorMessage(argument as Expression, callerBindings, sourceCode)) {
            tainted.set(index, 'message');
          }
        }
      }
    }
    if (tainted.size === 0) return null;
    return bindingsForParameters(fn, tainted, sourceCode);
  } finally {
    visited.delete(fn);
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
        let fn = enclosingFunction(node);
        while (fn !== null) {
          const bindings = collectFunctionBindings(fn, sourceCode, new Set());
          if (
            bindings !== null &&
            containsRawErrorMessage(first as Expression, bindings, sourceCode)
          ) {
            context.report({ node, messageId: 'rawErrorMessageToast' });
            return;
          }
          fn = enclosingFunction(fn);
        }
      },
    };
  },
});
