import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const SAFE_HELPERS = new Set(['parseTimestamp', 'timestampMs', 'epochMsToDate']);
const SAFE_CALLS = new Set([
  'parseTimestamp',
  'timestampMs',
  'epochMsToDate',
  'Number',
  'parseFloat',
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
    (/[a-z]At$/.test(name) && name.length > 2) || /_at$/i.test(name) || /timestamp/i.test(name)
  );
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

function isSafeCall(node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  if (callee.type === 'Identifier') {
    if (SAFE_CALLS.has(callee.name)) {
      return true;
    }
    return !isTimestampName(callee.name);
  }
  if (callee.type !== 'MemberExpression') {
    return true;
  }
  const property = memberPropertyName(callee);
  if (property === null) {
    return true;
  }
  if (SAFE_CALLS.has(property)) {
    return true;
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
  return !isTimestampName(property);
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
      return isUnsafeTimestampExpression(sourceCode, target.argument as ESTree.Expression, visited);
    }
    case 'BinaryExpression': {
      if (!NUMERIC_BINARY_OPERATORS.has(target.operator)) {
        return false;
      }
      return (
        isUnsafeTimestampExpression(sourceCode, target.left as ESTree.Expression, visited) ||
        isUnsafeTimestampExpression(sourceCode, target.right as ESTree.Expression, visited)
      );
    }
    case 'ConditionalExpression':
      return (
        isUnsafeTimestampExpression(sourceCode, target.consequent, visited) ||
        isUnsafeTimestampExpression(sourceCode, target.alternate, visited)
      );
    case 'LogicalExpression':
      return (
        isUnsafeTimestampExpression(sourceCode, target.left, visited) ||
        isUnsafeTimestampExpression(sourceCode, target.right, visited)
      );
    case 'CallExpression':
      return !isSafeCall(target);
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
      if (variable !== null && !visited.has(variable)) {
        const kind = declaredAnnotationKind(variable);
        if (kind === 'number' || kind === 'date') {
          return false;
        }
        if (kind === 'string' || kind === 'unknown') {
          return true;
        }
        visited.add(variable);
        const declarator = variableDeclarator(variable);
        if (declarator !== null && declarator.init !== null) {
          return isUnsafeTimestampExpression(sourceCode, declarator.init, visited);
        }
        const fallback = parameterDefault(variable);
        if (fallback !== null) {
          return isUnsafeTimestampExpression(sourceCode, fallback, visited);
        }
      }
      return isTimestampName(target.name);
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
