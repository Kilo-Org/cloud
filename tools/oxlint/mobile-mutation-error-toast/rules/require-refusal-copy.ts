import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Node = ESTree.Node;
type Expression = ESTree.Expression;

const TOAST_RECEIVERS = new Set(['toast', 'announcingToast']);
const MUTATION_HOOKS = new Set(['useMutation']);
const MUTATION_OPTION_METHODS = new Set(['mutationOptions']);

type TaintShape = {
  error: boolean;
  message: boolean;
  properties: Map<string, TaintShape>;
  elements: Map<number, TaintShape>;
  rest: TaintShape | null;
};

type RawErrorBindings = {
  variables: Map<Variable, TaintShape>;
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
    if (call?.type !== 'CallExpression' || unwrap(call.callee) !== identifier) return false;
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
  if (!isNode(property.value)) return false;
  const value = unwrap(property.value as Expression);
  if (value.type !== 'Identifier') return false;
  return value === identifier || value.name === identifier.name;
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

function emptyShape(): TaintShape {
  return {
    error: false,
    message: false,
    properties: new Map(),
    elements: new Map(),
    rest: null,
  };
}

function errorShape(): TaintShape {
  const shape = emptyShape();
  shape.error = true;
  return shape;
}

function messageShape(): TaintShape {
  const shape = emptyShape();
  shape.message = true;
  return shape;
}

function cloneShape(shape: TaintShape): TaintShape {
  const copy = emptyShape();
  copy.error = shape.error;
  copy.message = shape.message;
  for (const [key, child] of shape.properties) {
    copy.properties.set(key, cloneShape(child));
  }
  for (const [index, child] of shape.elements) {
    copy.elements.set(index, cloneShape(child));
  }
  copy.rest = shape.rest === null ? null : cloneShape(shape.rest);
  return copy;
}

function ownMessageIsRaw(shape: TaintShape): boolean {
  if (shape.message) return true;
  const propertyShape = shape.properties.get('message');
  if (propertyShape !== undefined) return shapeHasRawMessage(propertyShape);
  return shape.error;
}

function mergeShape(target: TaintShape, source: TaintShape): void {
  const rawMessage = ownMessageIsRaw(target) || ownMessageIsRaw(source);
  target.error = target.error || source.error;
  target.message = target.message || source.message;
  for (const [key, child] of source.properties) {
    const existing = target.properties.get(key);
    if (existing === undefined) {
      target.properties.set(key, cloneShape(child));
    } else {
      mergeShape(existing, child);
    }
  }
  if (rawMessage) {
    const messageProperty = target.properties.get('message');
    if (messageProperty !== undefined && !shapeHasRawMessage(messageProperty)) {
      mergeShape(messageProperty, messageShape());
    }
  }
  for (const [index, child] of source.elements) {
    const existing = target.elements.get(index);
    if (existing === undefined) {
      target.elements.set(index, cloneShape(child));
    } else {
      mergeShape(existing, child);
    }
  }
  if (source.rest !== null) {
    if (target.rest === null) {
      target.rest = cloneShape(source.rest);
    } else {
      mergeShape(target.rest, source.rest);
    }
  }
}

function isTaintFree(shape: TaintShape): boolean {
  if (shape.error || shape.message) return false;
  for (const child of shape.properties.values()) {
    if (!isTaintFree(child)) return false;
  }
  for (const child of shape.elements.values()) {
    if (!isTaintFree(child)) return false;
  }
  return shape.rest === null || isTaintFree(shape.rest);
}

function shapeHasRawMessage(shape: TaintShape): boolean {
  if (shape.message) return true;
  for (const child of shape.properties.values()) {
    if (shapeHasRawMessage(child)) return true;
  }
  for (const child of shape.elements.values()) {
    if (shapeHasRawMessage(child)) return true;
  }
  return shape.rest !== null && shapeHasRawMessage(shape.rest);
}

function shapeForObjectProperty(shape: TaintShape, key: string): TaintShape {
  const propertyShape = shape.properties.get(key);
  if (propertyShape !== undefined) return propertyShape;
  if (key === 'message' && shape.error) return messageShape();
  if (shape.rest !== null) return shape.rest;
  return emptyShape();
}

function shapeForObjectRest(shape: TaintShape, excludedKeys: ReadonlySet<string>): TaintShape {
  const result = emptyShape();
  for (const [key, child] of shape.properties) {
    if (!excludedKeys.has(key)) result.properties.set(key, cloneShape(child));
  }
  if (shape.error && !excludedKeys.has('message') && !result.properties.has('message')) {
    result.properties.set('message', messageShape());
  }
  if (shape.rest !== null) result.rest = cloneShape(shape.rest);
  return result;
}

function spreadShape(target: TaintShape, source: TaintShape): void {
  target.error = target.error || source.error;
  target.message = target.message || source.message;
  for (const [key, child] of source.properties) {
    target.properties.set(key, cloneShape(child));
  }
  if (source.error && !source.properties.has('message')) {
    target.properties.delete('message');
  }
  for (const [index, child] of source.elements) {
    target.elements.set(index, cloneShape(child));
  }
  if (source.rest !== null) {
    if (target.rest === null) {
      target.rest = cloneShape(source.rest);
    } else {
      mergeShape(target.rest, source.rest);
    }
  }
}

function shapeForArrayElement(shape: TaintShape, index: number): TaintShape {
  const elementShape = shape.elements.get(index);
  if (elementShape !== undefined) return elementShape;
  if (shape.rest !== null) return shape.rest;
  return emptyShape();
}

function shapeForArrayRest(shape: TaintShape, startIndex: number): TaintShape {
  const result = emptyShape();
  for (const [index, child] of shape.elements) {
    if (index >= startIndex) result.elements.set(index - startIndex, cloneShape(child));
  }
  if (shape.rest !== null) result.rest = cloneShape(shape.rest);
  return result;
}

function memberKey(member: ESTree.MemberExpression): string | number | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  if (member.property.type === 'Literal') {
    const value = member.property.value;
    if (typeof value === 'string' || typeof value === 'number') return value;
  }
  return null;
}

function shapeForMember(shape: TaintShape, key: string | number | null): TaintShape {
  if (shape.message) return messageShape();
  if (typeof key === 'string') {
    const propertyShape = shape.properties.get(key);
    if (propertyShape !== undefined) return propertyShape;
    if (key === 'message' && shape.error) return messageShape();
    if (/^(0|[1-9]\d*)$/.test(key)) {
      const elementShape = shape.elements.get(Number(key));
      if (elementShape !== undefined) return elementShape;
    }
    if (shape.rest !== null) return shape.rest;
    return emptyShape();
  }
  if (typeof key === 'number') {
    const elementShape = shape.elements.get(key);
    if (elementShape !== undefined) return elementShape;
    if (shape.rest !== null) return shape.rest;
    return emptyShape();
  }
  return emptyShape();
}

function bindVariableShape(
  variable: Variable,
  shape: TaintShape,
  bindings: RawErrorBindings
): void {
  if (isTaintFree(shape)) return;
  const existing = bindings.variables.get(variable);
  if (existing === undefined) {
    bindings.variables.set(variable, cloneShape(shape));
  } else {
    mergeShape(existing, shape);
  }
}

function objectPatternExplicitKeys(properties: readonly Node[]): Set<string> {
  const keys = new Set<string>();
  for (const property of properties) {
    if (property.type !== 'Property') continue;
    const key = propertyKeyName(property as unknown as ESTree.ObjectProperty);
    if (key !== null) keys.add(key);
  }
  return keys;
}

function bindParameterShape(
  pattern: Node | undefined,
  shape: TaintShape,
  sourceCode: SourceCode,
  bindings: RawErrorBindings
): void {
  if (pattern === undefined || isTaintFree(shape)) return;
  switch (pattern.type) {
    case 'AssignmentPattern':
      bindParameterShape(pattern.left, shape, sourceCode, bindings);
      return;
    case 'Identifier': {
      const variable = variableForDeclaration(sourceCode, pattern);
      if (variable !== null) bindVariableShape(variable, shape, bindings);
      return;
    }
    case 'ObjectPattern': {
      const explicitKeys = objectPatternExplicitKeys(pattern.properties as readonly Node[]);
      for (const property of pattern.properties) {
        if (property.type === 'RestElement') {
          bindParameterShape(
            property.argument,
            shapeForObjectRest(shape, explicitKeys),
            sourceCode,
            bindings
          );
          continue;
        }
        if (property.type !== 'Property') continue;
        const objectProperty = property as ESTree.ObjectProperty;
        const key = propertyKeyName(objectProperty);
        if (key === null) continue;
        bindParameterShape(
          objectProperty.value as Node,
          shapeForObjectProperty(shape, key),
          sourceCode,
          bindings
        );
      }
      return;
    }
    case 'ArrayPattern': {
      for (let index = 0; index < pattern.elements.length; index += 1) {
        const element = pattern.elements[index];
        if (element === undefined || element === null) continue;
        const elementNode = element as Node;
        if (elementNode.type === 'RestElement') {
          bindParameterShape(
            (elementNode as unknown as { argument: Node }).argument,
            shapeForArrayRest(shape, index),
            sourceCode,
            bindings
          );
          continue;
        }
        bindParameterShape(elementNode, shapeForArrayElement(shape, index), sourceCode, bindings);
      }
      return;
    }
    case 'RestElement':
      bindParameterShape(pattern.argument, shape, sourceCode, bindings);
      return;
    default:
      return;
  }
}

function patternBindingShape(pattern: Node, target: Node, shape: TaintShape): TaintShape {
  switch (pattern.type) {
    case 'Identifier':
      return pattern === target || (target.type === 'Identifier' && pattern.name === target.name)
        ? shape
        : emptyShape();
    case 'AssignmentPattern':
      return patternBindingShape(pattern.left, target, shape);
    case 'RestElement':
      return patternBindingShape(pattern.argument, target, shape);
    case 'ObjectPattern': {
      if (!patternContainsBinding(pattern, target)) return emptyShape();
      const explicitKeys = objectPatternExplicitKeys(pattern.properties as readonly Node[]);
      for (const property of pattern.properties) {
        if (property.type === 'RestElement') {
          if (!patternContainsBinding(property.argument, target)) continue;
          return patternBindingShape(
            property.argument,
            target,
            shapeForObjectRest(shape, explicitKeys)
          );
        }
        if (property.type !== 'Property') continue;
        const objectProperty = property as ESTree.ObjectProperty;
        if (!patternContainsBinding(objectProperty.value as Node, target)) continue;
        const key = propertyKeyName(objectProperty);
        if (key === null) return emptyShape();
        return patternBindingShape(
          objectProperty.value as Node,
          target,
          shapeForObjectProperty(shape, key)
        );
      }
      return emptyShape();
    }
    case 'ArrayPattern': {
      if (!patternContainsBinding(pattern, target)) return emptyShape();
      for (let index = 0; index < pattern.elements.length; index += 1) {
        const element = pattern.elements[index];
        if (element === undefined || element === null) continue;
        const elementNode = element as Node;
        if (!patternContainsBinding(elementNode, target)) continue;
        if (elementNode.type === 'RestElement') {
          return patternBindingShape(
            (elementNode as unknown as { argument: Node }).argument,
            target,
            shapeForArrayRest(shape, index)
          );
        }
        return patternBindingShape(elementNode, target, shapeForArrayElement(shape, index));
      }
      return emptyShape();
    }
    default:
      return emptyShape();
  }
}

function shapeForExpression(
  expression: Expression,
  bindings: RawErrorBindings,
  sourceCode: SourceCode,
  visitedVariables: Set<Variable> = new Set()
): TaintShape {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null) return emptyShape();
      const boundShape = bindings.variables.get(variable);
      if (boundShape !== undefined) return boundShape;
      if (visitedVariables.has(variable)) return emptyShape();
      visitedVariables.add(variable);
      try {
        const defs = variable.defs;
        if (defs.length !== 1) return emptyShape();
        const definition = defs[0];
        if (
          definition === undefined ||
          definition.type !== 'Variable' ||
          definition.node.type !== 'VariableDeclarator'
        ) {
          return emptyShape();
        }
        const declarator = definition.node as ESTree.VariableDeclarator;
        if (
          declarator.init === null ||
          declarator.parent.type !== 'VariableDeclaration' ||
          declarator.parent.kind !== 'const' ||
          !variable.references.every(reference => reference.init || !reference.isWrite())
        ) {
          return emptyShape();
        }
        const initShape = shapeForExpression(
          declarator.init,
          bindings,
          sourceCode,
          visitedVariables
        );
        if (declarator.id.type === 'Identifier') return initShape;
        if (declarator.id.type === 'ObjectPattern' || declarator.id.type === 'ArrayPattern') {
          const boundIdentifier = variable.identifiers[0];
          if (boundIdentifier === undefined) return emptyShape();
          return patternBindingShape(declarator.id, boundIdentifier as unknown as Node, initShape);
        }
        return emptyShape();
      } finally {
        visitedVariables.delete(variable);
      }
    }
    case 'ObjectExpression': {
      const shape = emptyShape();
      for (const property of target.properties) {
        if (property.type === 'SpreadElement') {
          spreadShape(
            shape,
            shapeForExpression(
              property.argument as Expression,
              bindings,
              sourceCode,
              visitedVariables
            )
          );
          continue;
        }
        if (property.type !== 'Property') continue;
        const objectProperty = property as ESTree.ObjectProperty;
        const key = propertyKeyName(objectProperty);
        if (key === null) continue;
        shape.properties.set(
          key,
          shapeForExpression(
            objectProperty.value as Expression,
            bindings,
            sourceCode,
            visitedVariables
          )
        );
      }
      return shape;
    }
    case 'ArrayExpression': {
      const shape = emptyShape();
      let nextIndex = 0;
      for (const element of target.elements) {
        if (element === null) {
          nextIndex += 1;
          continue;
        }
        if (element.type === 'SpreadElement') {
          const spreadShape = shapeForExpression(
            element.argument as Expression,
            bindings,
            sourceCode,
            visitedVariables
          );
          if (spreadShape.elements.size > 0) {
            let maxIndex = -1;
            for (const [index, child] of spreadShape.elements) {
              shape.elements.set(nextIndex + index, cloneShape(child));
              if (index > maxIndex) maxIndex = index;
            }
            nextIndex += maxIndex + 1;
          } else if (!isTaintFree(spreadShape)) {
            const rest = shape.rest ?? emptyShape();
            mergeShape(rest, spreadShape);
            shape.rest = rest;
          }
          continue;
        }
        shape.elements.set(
          nextIndex,
          shapeForExpression(element as Expression, bindings, sourceCode, visitedVariables)
        );
        nextIndex += 1;
      }
      return shape;
    }
    case 'MemberExpression':
      return shapeForMember(
        shapeForExpression(target.object as Expression, bindings, sourceCode, visitedVariables),
        memberKey(target)
      );
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      // A classifier or refusal helper takes the error (or its message) and
      // returns localized copy; a method call on the raw string does not.
      if (callee.type === 'MemberExpression') {
        return shapeForExpression(
          callee.object as Expression,
          bindings,
          sourceCode,
          visitedVariables
        );
      }
      return emptyShape();
    }
    case 'TemplateLiteral': {
      for (const expression of target.expressions as readonly Expression[]) {
        if (
          shapeHasRawMessage(shapeForExpression(expression, bindings, sourceCode, visitedVariables))
        ) {
          return messageShape();
        }
      }
      return emptyShape();
    }
    case 'ConditionalExpression': {
      const shape = emptyShape();
      mergeShape(
        shape,
        shapeForExpression(target.consequent as Expression, bindings, sourceCode, visitedVariables)
      );
      mergeShape(
        shape,
        shapeForExpression(target.alternate as Expression, bindings, sourceCode, visitedVariables)
      );
      return shape;
    }
    case 'LogicalExpression':
    case 'BinaryExpression': {
      const shape = emptyShape();
      mergeShape(
        shape,
        shapeForExpression(target.left as Expression, bindings, sourceCode, visitedVariables)
      );
      mergeShape(
        shape,
        shapeForExpression(target.right as Expression, bindings, sourceCode, visitedVariables)
      );
      return shape;
    }
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last === undefined
        ? emptyShape()
        : shapeForExpression(last as Expression, bindings, sourceCode, visitedVariables);
    }
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return emptyShape();
    default: {
      const keys = sourceCode.visitorKeys[target.type] ?? [];
      const record = target as unknown as Record<string, unknown>;
      const skipNonComputedKey =
        (target as Node).type === 'Property' &&
        !(target as unknown as ESTree.ObjectProperty).computed;
      const shape = emptyShape();
      for (const key of keys) {
        if (key === 'key' && skipNonComputedKey) continue;
        const child = record[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            if (isNode(item)) {
              mergeShape(
                shape,
                shapeForExpression(item as Expression, bindings, sourceCode, visitedVariables)
              );
            }
          }
        } else if (isNode(child)) {
          mergeShape(
            shape,
            shapeForExpression(child as Expression, bindings, sourceCode, visitedVariables)
          );
        }
      }
      return shape;
    }
  }
}

function containsRawErrorMessage(
  expression: Expression,
  bindings: RawErrorBindings,
  sourceCode: SourceCode,
  visitedVariables: Set<Variable> = new Set()
): boolean {
  return shapeHasRawMessage(shapeForExpression(expression, bindings, sourceCode, visitedVariables));
}

function collectFunctionBindings(
  fn: Node,
  sourceCode: SourceCode,
  visited: Set<Node>
): RawErrorBindings | null {
  if (visited.has(fn)) return null;
  visited.add(fn);
  try {
    const bindings: RawErrorBindings = { variables: new Map() };
    const params = functionParams(fn);
    if (isDirectMutationHandler(fn, sourceCode) && params[0] !== undefined) {
      if (params[0].type === 'RestElement') {
        const restShape = emptyShape();
        restShape.elements.set(0, errorShape());
        bindParameterShape(params[0], restShape, sourceCode, bindings);
      } else {
        bindParameterShape(params[0], errorShape(), sourceCode, bindings);
      }
    }
    const variable = functionVariable(fn, sourceCode);
    if (variable !== null) {
      for (const reference of variable.references) {
        const identifier = reference.identifier as unknown as ESTree.Identifier;
        const call = parentOutsideWrappers(identifier);
        if (call?.type !== 'CallExpression' || unwrap(call.callee) !== identifier) continue;
        const callerFn = enclosingFunction(call);
        if (callerFn === null || callerFn === fn) continue;
        const callerBindings = collectFunctionBindings(callerFn, sourceCode, visited);
        if (callerBindings === null) continue;
        for (let index = 0; index < params.length; index += 1) {
          const param = params[index];
          if (param === undefined) continue;
          if (param.type === 'RestElement') {
            const restShape = emptyShape();
            for (let argIndex = index; argIndex < call.arguments.length; argIndex += 1) {
              const argument = call.arguments[argIndex];
              if (
                argument === undefined ||
                !isNode(argument) ||
                argument.type === 'SpreadElement'
              ) {
                continue;
              }
              restShape.elements.set(
                argIndex - index,
                shapeForExpression(argument as Expression, callerBindings, sourceCode)
              );
            }
            bindParameterShape(param, restShape, sourceCode, bindings);
            break;
          }
          const argument = call.arguments[index];
          if (argument === undefined || !isNode(argument) || argument.type === 'SpreadElement') {
            continue;
          }
          const argumentShape = shapeForExpression(
            argument as Expression,
            callerBindings,
            sourceCode
          );
          bindParameterShape(param, argumentShape, sourceCode, bindings);
        }
      }
    }
    return bindings.variables.size === 0 ? null : bindings;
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
