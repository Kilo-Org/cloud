import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const SAFE_HELPERS = new Set(['parseTimestamp', 'timestampMs', 'epochMsToDate']);
const SAFE_CALLS = new Set([
  'parseTimestamp',
  'timestampMs',
  'epochMsToDate',
  'Number',
  'parseFloat',
  'parseInt',
]);
const STRING_PRODUCING_METHODS = new Set([
  'toString',
  'toLocaleString',
  'trim',
  'trimStart',
  'trimEnd',
  'replace',
  'replaceAll',
  'slice',
  'substring',
  'substr',
  'concat',
  'toLowerCase',
  'toUpperCase',
  'padStart',
  'padEnd',
  'normalize',
  'repeat',
]);
const ISO_LITERAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const NUMERIC_BINARY_OPERATORS = new Set([
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '|',
  '&',
  '^',
  '<<',
  '>>',
  '>>>',
]);

type TypeKind = 'number' | 'date' | 'string' | 'unknown' | null;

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
        current = (current as { expression: ESTree.Expression }).expression;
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
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (
    member.property.type === 'TemplateLiteral' &&
    member.property.expressions.length === 0 &&
    member.property.quasis.length === 1
  ) {
    const quasi = member.property.quasis[0];
    const cooked = quasi?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function isDateObject(node: ESTree.Expression): boolean {
  const target = unwrap(node);
  if (target.type === 'Identifier') {
    return target.name === 'Date';
  }
  if (target.type !== 'MemberExpression') {
    return false;
  }
  if (memberPropertyName(target) !== 'Date') {
    return false;
  }
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isDateConstructor(callee: ESTree.Expression): boolean {
  return isDateObject(callee);
}

function isTimestampName(name: string): boolean {
  return (
    name.toLowerCase() === 'at' ||
    (/[a-z]At$/.test(name) && name.length > 2) ||
    /_at$/i.test(name) ||
    /timestamp/i.test(name)
  );
}

function propertyKeyName(property: ESTree.Property): string | null {
  const key = property.key;
  if (!property.computed && key.type === 'Identifier') {
    return key.name;
  }
  if (key.type === 'Literal' && typeof key.value === 'string') {
    return key.value;
  }
  if (key.type === 'TemplateLiteral' && key.expressions.length === 0 && key.quasis.length === 1) {
    const cooked = key.quasis[0]?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

type DestructuredBinding = {
  readonly propertyName: string | null;
  readonly pattern: ESTree.ObjectPattern;
};

function destructuredBinding(identifier: ESTree.Identifier): DestructuredBinding | null {
  let current: ESTree.Node = identifier;
  let property: ESTree.Property | null = null;
  for (;;) {
    const parent = current.parent;
    if (parent === null || parent === undefined) {
      return null;
    }
    if (parent.type === 'AssignmentPattern' && parent.left === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'Property' && parent.value === current) {
      property = parent;
      current = parent;
      continue;
    }
    if (
      parent.type === 'ObjectPattern' &&
      property !== null &&
      parent.properties.some(candidate => candidate === property)
    ) {
      return { propertyName: propertyKeyName(property), pattern: parent };
    }
    return null;
  }
}

function variableDestructuredBinding(variable: Variable): DestructuredBinding | null {
  for (const identifier of variable.identifiers) {
    const destructured = destructuredBinding(identifier);
    if (destructured !== null) {
      return destructured;
    }
  }
  return null;
}

function patternMemberAnnotation(
  pattern: ESTree.ObjectPattern,
  propertyName: string
): ESTree.TSTypeAnnotation | null {
  const annotation = (pattern as { typeAnnotation?: ESTree.TSTypeAnnotation | null })
    .typeAnnotation;
  let type = annotation?.typeAnnotation;
  while (type !== null && type !== undefined && type.type === 'TSParenthesizedType') {
    type = (type as { typeAnnotation: ESTree.Node }).typeAnnotation;
  }
  if (type === null || type === undefined || type.type !== 'TSTypeLiteral') {
    return null;
  }
  for (const member of type.members) {
    if (member.type !== 'TSPropertySignature') {
      continue;
    }
    const key = member.key;
    let name: string | null = null;
    if (!member.computed && key.type === 'Identifier') {
      name = key.name;
    } else if (key.type === 'Literal' && typeof key.value === 'string') {
      name = key.value;
    }
    if (name === propertyName) {
      return (member as { typeAnnotation?: ESTree.TSTypeAnnotation | null }).typeAnnotation ?? null;
    }
  }
  return null;
}

function objectExpressionPropertyValue(
  object: ESTree.ObjectExpression,
  name: string
): ESTree.Expression | null {
  for (let index = object.properties.length - 1; index >= 0; index -= 1) {
    const property = object.properties[index];
    if (property === undefined) {
      continue;
    }
    if (property.type === 'SpreadElement') {
      // A later spread may override the named property.
      return null;
    }
    if (propertyKeyName(property) !== name) {
      continue;
    }
    if (property.kind !== 'init' || property.method === true) {
      return null;
    }
    return property.value as ESTree.Expression;
  }
  return null;
}

function typeNodeKind(type: ESTree.Node | null | undefined): TypeKind {
  if (type === null || type === undefined) {
    return null;
  }
  switch (type.type) {
    case 'TSNumberKeyword':
      return 'number';
    case 'TSStringKeyword':
      return 'string';
    case 'TSUnknownKeyword':
    case 'TSAnyKeyword':
      return 'unknown';
    case 'TSParenthesizedType':
      return typeNodeKind((type as { typeAnnotation: ESTree.Node }).typeAnnotation);
    case 'TSTypeReference': {
      const name = (type as { typeName: ESTree.Node }).typeName;
      if (name.type === 'Identifier' && name.name === 'Date') {
        return 'date';
      }
      return null;
    }
    case 'TSUnionType': {
      let hasNumber = false;
      let hasDate = false;
      for (const member of (type as { types: readonly ESTree.Node[] }).types) {
        const kind = typeNodeKind(member);
        if (kind === 'unknown') return 'unknown';
        if (kind === 'string') return 'string';
        if (kind === 'number') hasNumber = true;
        if (kind === 'date') hasDate = true;
      }
      if (hasDate) return 'date';
      if (hasNumber) return 'number';
      return null;
    }
    default:
      return null;
  }
}

function annotationKind(annotation: ESTree.TSTypeAnnotation | null | undefined): TypeKind {
  if (annotation === null || annotation === undefined) {
    return null;
  }
  return typeNodeKind(annotation.typeAnnotation);
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) {
      return variable;
    }
    scope = scope.upper;
  }
  return null;
}

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  if (variable.defs.length !== 1) {
    return null;
  }
  const [definition] = variable.defs;
  return definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator'
    ? definition.node
    : null;
}

function isStableVariable(variable: Variable): boolean {
  return variable.references.every(reference => reference.init || !reference.isWrite());
}

function declaredAnnotationKind(variable: Variable): TypeKind {
  for (const identifier of variable.identifiers) {
    const annotation = (identifier as { typeAnnotation?: ESTree.TSTypeAnnotation | null })
      .typeAnnotation;
    const kind = annotationKind(annotation);
    if (kind !== null) {
      return kind;
    }
    const parent = identifier.parent;
    if (parent?.type === 'AssignmentPattern') {
      const parentKind = annotationKind(
        (parent as { typeAnnotation?: ESTree.TSTypeAnnotation | null }).typeAnnotation
      );
      if (parentKind !== null) {
        return parentKind;
      }
    }
    const destructured = destructuredBinding(identifier);
    if (destructured !== null && destructured.propertyName !== null) {
      const memberKind = annotationKind(
        patternMemberAnnotation(destructured.pattern, destructured.propertyName)
      );
      if (memberKind !== null) {
        return memberKind;
      }
    }
  }
  for (const definition of variable.defs) {
    if (definition.type !== 'Parameter') {
      continue;
    }
    const node = definition.node as ESTree.Node;
    if (node.type === 'AssignmentPattern') {
      const kind = annotationKind(
        (node as { typeAnnotation?: ESTree.TSTypeAnnotation | null }).typeAnnotation
      );
      if (kind !== null) {
        return kind;
      }
      const left = (node as { left: ESTree.Node }).left;
      const leftKind = annotationKind(
        (left as { typeAnnotation?: ESTree.TSTypeAnnotation | null }).typeAnnotation
      );
      if (leftKind !== null) {
        return leftKind;
      }
    }
    if (node.type === 'Identifier') {
      const kind = annotationKind(
        (node as { typeAnnotation?: ESTree.TSTypeAnnotation | null }).typeAnnotation
      );
      if (kind !== null) {
        return kind;
      }
    }
  }
  return null;
}

function parameterDefault(variable: Variable): ESTree.Expression | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'Parameter') {
      continue;
    }
    const node = definition.node as ESTree.Node;
    if (node.type === 'AssignmentPattern') {
      return (node as { right: ESTree.Expression }).right;
    }
  }
  for (const identifier of variable.identifiers) {
    const parent = identifier.parent;
    if (
      parent?.type === 'AssignmentPattern' &&
      (parent as { left: ESTree.Node }).left === identifier
    ) {
      return (parent as { right: ESTree.Expression }).right;
    }
  }
  return null;
}

function isNormalizedTemplate(node: ESTree.TemplateLiteral): boolean {
  const quasis = node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw ?? '');
  const staticText = quasis.join('');
  const last = quasis[quasis.length - 1] ?? '';
  const trimmed = last.trim();
  const hasTimeSeparator = staticText.includes('T') && /\d{2}:\d{2}:\d{2}/.test(staticText);
  const hasZone = trimmed.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(trimmed);
  return hasTimeSeparator && hasZone;
}

function callableReturnKindFromAnnotation(
  annotation: ESTree.TSTypeAnnotation | null | undefined
): TypeKind {
  const type = annotation?.typeAnnotation;
  if (type === null || type === undefined) {
    return null;
  }
  if (type.type !== 'TSFunctionType' && type.type !== 'TSConstructorType') {
    return null;
  }
  return annotationKind((type as { returnType?: ESTree.TSTypeAnnotation | null }).returnType);
}

const SKIPPED_CHILD_KEYS = new Set(['parent', 'loc', 'range', 'start', 'end', 'type']);

function isNode(value: unknown): value is ESTree.Node {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function returnExpressions(node: ESTree.Node): ESTree.Expression[] {
  const expressions: ESTree.Expression[] = [];
  const visit = (current: ESTree.Node) => {
    if (
      current.type === 'FunctionDeclaration' ||
      current.type === 'FunctionExpression' ||
      current.type === 'ArrowFunctionExpression'
    ) {
      return;
    }
    if (current.type === 'ReturnStatement') {
      const argument = (current as { argument?: ESTree.Expression | null }).argument;
      if (argument !== null && argument !== undefined) {
        expressions.push(argument);
      }
      return;
    }
    for (const [key, value] of Object.entries(current as unknown as Record<string, unknown>)) {
      if (SKIPPED_CHILD_KEYS.has(key)) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const child of value) {
          if (isNode(child)) visit(child);
        }
      } else if (isNode(value)) {
        visit(value);
      }
    }
  };
  visit(node);
  return expressions;
}

function expressionKind(sourceCode: SourceCode, expression: ESTree.Expression): TypeKind {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Literal':
      if (typeof target.value === 'number' || typeof target.value === 'bigint') {
        return 'number';
      }
      if (typeof target.value === 'string') {
        return 'string';
      }
      return null;
    case 'UnaryExpression':
      return target.operator === '+' || target.operator === '-' ? 'number' : null;
    case 'BinaryExpression':
      return NUMERIC_BINARY_OPERATORS.has(target.operator) ? 'number' : null;
    case 'NewExpression':
      return isDateConstructor(target.callee as ESTree.Expression) ? 'date' : null;
    case 'ConditionalExpression': {
      const consequent = expressionKind(sourceCode, target.consequent);
      const alternate = expressionKind(sourceCode, target.alternate);
      return consequent === alternate ? consequent : null;
    }
    case 'LogicalExpression': {
      const left = expressionKind(sourceCode, target.left);
      const right = expressionKind(sourceCode, target.right);
      return left === right ? left : null;
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      return variable === null ? null : declaredAnnotationKind(variable);
    }
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      return property !== null && isTimestampName(property) ? 'string' : null;
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type === 'Identifier') {
        if (callee.name === 'String') return 'string';
        if (
          callee.name === 'Number' ||
          callee.name === 'parseFloat' ||
          callee.name === 'parseInt' ||
          callee.name === 'timestampMs'
        ) {
          return 'number';
        }
        if (callee.name === 'parseTimestamp' || callee.name === 'epochMsToDate') return 'date';
        return null;
      }
      if (callee.type === 'MemberExpression') {
        const property = memberPropertyName(callee);
        if (property === null) return null;
        const object = unwrap(callee.object as ESTree.Expression);
        if (object.type === 'Identifier' && object.name === 'Date') {
          if (property === 'now' || property === 'UTC' || property === 'parse') return 'number';
        }
        if (property === 'getTime' || property === 'valueOf') return 'number';
        if (property === 'toString' || property === 'toLocaleString') return 'string';
        if (STRING_PRODUCING_METHODS.has(property)) return 'string';
      }
      return null;
    }
    default:
      return null;
  }
}

function inferFunctionReturnKind(sourceCode: SourceCode, node: ESTree.Node): TypeKind {
  const body = (node as { body?: ESTree.Node | null }).body;
  if (body === null || body === undefined) {
    return null;
  }
  const expressions =
    body.type === 'BlockStatement' ? returnExpressions(body) : [body as ESTree.Expression];
  if (expressions.length === 0) {
    return null;
  }
  const kinds = expressions.map(expression => expressionKind(sourceCode, expression));
  if (kinds.some(kind => kind === 'string')) return 'string';
  if (kinds.some(kind => kind === null || kind === 'unknown')) return 'unknown';
  const first = kinds[0];
  return kinds.every(kind => kind === first) ? (first ?? null) : null;
}

function callableReturnKind(sourceCode: SourceCode, identifier: ESTree.Identifier): TypeKind {
  const variable = resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference);
  if (variable === null || !isStableVariable(variable)) {
    return null;
  }
  for (const nameIdentifier of variable.identifiers) {
    const annotation = (nameIdentifier as { typeAnnotation?: ESTree.TSTypeAnnotation | null })
      .typeAnnotation;
    const kind = callableReturnKindFromAnnotation(annotation);
    if (kind !== null) {
      return kind;
    }
    const parent = nameIdentifier.parent;
    if (parent?.type === 'AssignmentPattern') {
      const parentKind = callableReturnKindFromAnnotation(
        (parent as { typeAnnotation?: ESTree.TSTypeAnnotation | null }).typeAnnotation
      );
      if (parentKind !== null) {
        return parentKind;
      }
    }
  }
  for (const definition of variable.defs) {
    const node = definition.node as ESTree.Node;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'TSDeclareFunction'
    ) {
      const kind = annotationKind(
        (node as { returnType?: ESTree.TSTypeAnnotation | null }).returnType
      );
      if (kind !== null) {
        return kind;
      }
      if (node.type !== 'TSDeclareFunction') {
        const inferred = inferFunctionReturnKind(sourceCode, node);
        if (inferred !== null) {
          return inferred;
        }
      }
    }
    if (definition.type === 'Variable' && node.type === 'VariableDeclarator') {
      const init = node.init;
      if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') {
        const kind = annotationKind(
          (init as { returnType?: ESTree.TSTypeAnnotation | null }).returnType
        );
        if (kind !== null) {
          return kind;
        }
        const inferred = inferFunctionReturnKind(sourceCode, init);
        if (inferred !== null) {
          return inferred;
        }
      }
    }
  }
  return null;
}

function hasUnsafeArgument(
  sourceCode: SourceCode,
  args: readonly (ESTree.Expression | ESTree.SpreadElement)[],
  visited: Set<Variable>
): boolean {
  return args.some(argument => {
    const expression =
      argument.type === 'SpreadElement' ? (argument.argument as ESTree.Expression) : argument;
    return isUnsafeTimestampExpression(sourceCode, expression, new Set(visited));
  });
}

function isSafeCall(
  sourceCode: SourceCode,
  node: ESTree.CallExpression,
  visited: Set<Variable>
): boolean {
  const callee = unwrap(node.callee);
  if (callee.type === 'Identifier') {
    if (SAFE_CALLS.has(callee.name)) {
      return true;
    }
    if (callee.name === 'String') {
      return false;
    }
    const variable = resolveVariable(sourceCode, callee as unknown as ESTree.IdentifierReference);
    if (variable !== null && !isStableVariable(variable)) {
      return false;
    }
    const kind = callableReturnKind(sourceCode, callee as ESTree.Identifier);
    if (kind === 'number' || kind === 'date') {
      return true;
    }
    if (kind === 'string' || kind === 'unknown') {
      return false;
    }
    if (hasUnsafeArgument(sourceCode, node.arguments, visited)) {
      return false;
    }
    // Unresolved helpers with timestamp-like names may still return a backend
    // timestamp string; otherwise keep unannotated numeric helpers safe.
    return !(isTimestampName(callee.name) || /time|date|clock|now/i.test(callee.name));
  }
  if (callee.type !== 'MemberExpression') {
    return true;
  }
  const property = memberPropertyName(callee);
  if (property === null) {
    return false;
  }
  if (SAFE_CALLS.has(property)) {
    return true;
  }
  if (isTimestampName(property)) {
    return false;
  }
  if (property === 'getTime' || property === 'valueOf') {
    return true;
  }
  const object = unwrap(callee.object as ESTree.Expression);
  if (object.type === 'Identifier' && object.name === 'Date') {
    return property === 'now' || property === 'UTC' || property === 'parse';
  }
  if (object.type === 'Identifier' && object.name === 'Math') {
    return true;
  }
  if (STRING_PRODUCING_METHODS.has(property)) {
    return false;
  }
  if (
    isUnsafeTimestampExpression(sourceCode, callee.object as ESTree.Expression, new Set(visited))
  ) {
    return false;
  }
  // Unknown methods on a safe receiver still receive backend timestamp values
  // as arguments (for example format(updatedAt)); only purely numeric projections
  // stay safe.
  return !hasUnsafeArgument(sourceCode, node.arguments, visited);
}

function isUnsafeTimestampExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Literal':
      if (typeof target.value === 'number') {
        return false;
      }
      if (typeof target.value === 'string') {
        return !ISO_LITERAL.test(target.value);
      }
      return false;
    case 'TemplateLiteral':
      return !isNormalizedTemplate(target);
    case 'UnaryExpression': {
      if (
        target.operator === 'typeof' ||
        target.operator === 'void' ||
        target.operator === 'delete'
      ) {
        return false;
      }
      return isUnsafeTimestampExpression(
        sourceCode,
        target.argument as ESTree.Expression,
        new Set(visited)
      );
    }
    case 'BinaryExpression': {
      if (!NUMERIC_BINARY_OPERATORS.has(target.operator)) {
        return false;
      }
      return (
        isUnsafeTimestampExpression(
          sourceCode,
          target.left as ESTree.Expression,
          new Set(visited)
        ) ||
        isUnsafeTimestampExpression(sourceCode, target.right as ESTree.Expression, new Set(visited))
      );
    }
    case 'ConditionalExpression':
      return (
        isUnsafeTimestampExpression(sourceCode, target.consequent, new Set(visited)) ||
        isUnsafeTimestampExpression(sourceCode, target.alternate, new Set(visited))
      );
    case 'LogicalExpression':
      return (
        isUnsafeTimestampExpression(sourceCode, target.left, new Set(visited)) ||
        isUnsafeTimestampExpression(sourceCode, target.right, new Set(visited))
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isUnsafeTimestampExpression(sourceCode, last, new Set(visited));
    }
    case 'AwaitExpression':
      return isUnsafeTimestampExpression(sourceCode, target.argument, new Set(visited));
    case 'AssignmentExpression':
      return isUnsafeTimestampExpression(sourceCode, target.right, new Set(visited));
    case 'CallExpression':
      return !isSafeCall(sourceCode, target, new Set(visited));
    case 'NewExpression':
      return false;
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      return property !== null && isTimestampName(property);
    }
    case 'Identifier': {
      if (target.name === 'Date') {
        return false;
      }
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      const destructured = variable === null ? null : variableDestructuredBinding(variable);
      const bindingName = destructured?.propertyName ?? target.name;
      if (variable !== null && !visited.has(variable)) {
        const kind = declaredAnnotationKind(variable);
        if (kind === 'number' || kind === 'date') {
          return false;
        }
        if (kind === 'string' || kind === 'unknown') {
          return true;
        }
        const nextVisited = new Set(visited);
        nextVisited.add(variable);
        const declarator = variableDeclarator(variable);
        if (declarator !== null && declarator.init !== null && isStableVariable(variable)) {
          if (destructured !== null) {
            const init = unwrap(declarator.init);
            if (
              init.type === 'ObjectExpression' &&
              bindingName !== null &&
              declarator.id.type === 'ObjectPattern' &&
              destructured.pattern === declarator.id
            ) {
              const value = objectExpressionPropertyValue(init, bindingName);
              if (value !== null) {
                return isUnsafeTimestampExpression(sourceCode, value, nextVisited);
              }
            }
          } else if (declarator.id.type === 'Identifier') {
            return isUnsafeTimestampExpression(sourceCode, declarator.init, nextVisited);
          }
        }
        const fallback = parameterDefault(variable);
        if (fallback !== null) {
          return isUnsafeTimestampExpression(sourceCode, fallback, nextVisited);
        }
      }
      return isTimestampName(bindingName) || isTimestampName(target.name);
    }
    default:
      return false;
  }
}

function functionNameFor(node: ESTree.Node): string | null {
  if (node.type === 'FunctionDeclaration') {
    return (node as { id?: ESTree.Identifier | null }).id?.name ?? null;
  }
  if (node.type !== 'ArrowFunctionExpression' && node.type !== 'FunctionExpression') {
    return null;
  }
  const functionNode = node as { id?: ESTree.Identifier | null };
  if (functionNode.id !== null && functionNode.id !== undefined) {
    return functionNode.id.name;
  }
  const parent = node.parent;
  if (parent?.type === 'VariableDeclarator') {
    const id = (parent as { id: ESTree.Node }).id;
    if (id.type === 'Identifier') {
      return id.name;
    }
  }
  if (parent?.type === 'Property') {
    const key = (parent as { key: ESTree.Node }).key;
    if (key.type === 'Identifier') {
      return key.name;
    }
  }
  return null;
}

function isInsideSafeHelper(node: ESTree.Node): boolean {
  let current: ESTree.Node | null = node.parent;
  while (current !== null && current.type !== 'Program') {
    if (
      current.type === 'ArrowFunctionExpression' ||
      current.type === 'FunctionDeclaration' ||
      current.type === 'FunctionExpression'
    ) {
      const name = functionNameFor(current);
      if (name !== null && SAFE_HELPERS.has(name)) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

/**
 * Require backend and snapshot timestamp strings to be parsed through
 * parseTimestamp() instead of constructing a Date directly. Hermes cannot
 * reliably parse PostgreSQL timestamps or date-only strings with new Date().
 */
export const requireParseTimestampRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct Date construction from backend timestamp strings; use parseTimestamp() (or epochMsToDate() for epoch-millisecond values).',
    },
    messages: {
      requireParseTimestamp:
        'Use parseTimestamp() from @/lib/utils or @kilocode/app-shared/utils for backend timestamp strings, or epochMsToDate() from @/lib/utils for epoch-millisecond values, instead of constructing a Date directly; Hermes cannot reliably parse PostgreSQL timestamps or date-only strings.',
    },
  },
  createOnce(context) {
    return {
      NewExpression(node) {
        if (!isDateConstructor(node.callee as ESTree.Expression)) {
          return;
        }
        if (node.arguments.length !== 1) {
          return;
        }
        if (isInsideSafeHelper(node)) {
          return;
        }
        const argument = node.arguments[0];
        if (argument === undefined || argument.type === 'SpreadElement') {
          return;
        }
        if (!isUnsafeTimestampExpression(context.sourceCode, argument)) {
          return;
        }
        context.report({ node, messageId: 'requireParseTimestamp' });
      },
    };
  },
});
