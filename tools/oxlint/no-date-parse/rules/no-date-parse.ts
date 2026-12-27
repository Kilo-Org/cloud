import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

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
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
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

function isDateParseCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  return (
    target.type === 'MemberExpression' &&
    memberPropertyName(target) === 'parse' &&
    isDateObject(target.object as ESTree.Expression)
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

function variableDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  for (const definition of variable.defs) {
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      return definition.node;
    }
  }
  return null;
}

function typeAnnotations(variable: Variable): ESTree.TSTypeAnnotation[] {
  return variable.identifiers.flatMap(identifier =>
    identifier.typeAnnotation == null ? [] : [identifier.typeAnnotation]
  );
}

type TypeShape = { stringish: boolean; numeric: boolean };

function classifyTypeNode(node: ESTree.TSType, seen = new Set<ESTree.TSType>()): TypeShape {
  if (seen.has(node)) return { stringish: false, numeric: false };
  seen.add(node);
  const type = node.type;
  if (type === 'TSStringKeyword') {
    return { stringish: true, numeric: false };
  }
  if (type === 'TSUnknownKeyword' || type === 'TSAnyKeyword') {
    return { stringish: true, numeric: false };
  }
  if (type === 'TSNumberKeyword' || type === 'TSBigIntKeyword') {
    return { stringish: false, numeric: true };
  }
  if (type === 'TSTypeReference') {
    const name = node.typeName.type === 'Identifier' ? node.typeName.name : null;
    if (name === 'Date' || name === 'Number' || name === 'String') {
      return { stringish: name === 'String', numeric: name !== 'String' };
    }
    return { stringish: false, numeric: false };
  }
  if (type === 'TSUnionType' || type === 'TSIntersectionType') {
    const shape = { stringish: false, numeric: false };
    for (const member of node.types) {
      const memberShape = classifyTypeNode(member, seen);
      shape.stringish = shape.stringish || memberShape.stringish;
      shape.numeric = shape.numeric || memberShape.numeric;
    }
    return shape;
  }
  if (type === 'TSParenthesizedType') {
    return classifyTypeNode(node.typeAnnotation, seen);
  }
  if (type === 'TSLiteralType') {
    const literal = node.literal;
    if (literal.type === 'Literal' && typeof literal.value === 'string') {
      return { stringish: true, numeric: false };
    }
    if (literal.type === 'Literal' && typeof literal.value === 'number') {
      return { stringish: false, numeric: true };
    }
    return { stringish: false, numeric: false };
  }
  if (type === 'TSNullKeyword' || type === 'TSUndefinedKeyword' || type === 'TSVoidKeyword') {
    return { stringish: false, numeric: false };
  }
  return { stringish: false, numeric: false };
}

/**
 * Backend timestamp fields end in `At` (camelCase) or `_at` (snake_case).
 * TanStack's numeric `dataUpdatedAt` and `errorUpdatedAt` cache markers are
 * not backend timestamps.
 */
function isTimestampName(name: string): boolean {
  if (name === 'dataUpdatedAt' || name === 'errorUpdatedAt') return false;
  if (name === 'timestamp') return true;
  return /[a-z0-9](?:At|_at|Timestamp|_timestamp)$/.test(name);
}

function isReplaceNormalization(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return false;
  const property = memberPropertyName(callee);
  return property === 'replace' || property === 'replaceAll';
}

function isNormalizedTemplate(node: ESTree.TemplateLiteral): boolean {
  if (node.expressions.length === 0) return false;
  const text = node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw ?? '').join('\u0000');
  return /T\d{2}:\d{2}/.test(text) || /(?:Z|[+-]\d{2}:\d{2})$/.test(text);
}

function isNormalizedFragmentLiteral(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Literal' || typeof target.value !== 'string') return false;
  return (
    target.value.length === 0 ||
    /T\d{2}:\d{2}/.test(target.value) ||
    /^(?:Z|[+-]\d{2}:\d{2})$/.test(target.value)
  );
}

function isNumericOrDateExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value !== 'string';
  }
  if (target.type === 'TemplateLiteral') {
    return false;
  }
  if (target.type === 'UnaryExpression') {
    return target.operator !== '!' && target.operator !== 'typeof' && target.operator !== 'void';
  }
  if (target.type === 'BinaryExpression') {
    if (target.operator !== '+') {
      return target.operator !== 'instanceof' && target.operator !== 'in';
    }
    return (
      isNumericOrDateExpression(sourceCode, target.left as ESTree.Expression, new Set(visited)) &&
      isNumericOrDateExpression(sourceCode, target.right as ESTree.Expression, new Set(visited))
    );
  }
  if (target.type === 'NewExpression') {
    return isDateObject(target.callee as ESTree.Expression);
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type === 'Identifier') {
      return (
        callee.name === 'parseTimestamp' ||
        callee.name === 'timestampMs' ||
        callee.name === 'Number' ||
        callee.name === 'parseInt' ||
        callee.name === 'parseFloat'
      );
    }
    if (callee.type === 'MemberExpression') {
      const property = memberPropertyName(callee);
      if (property === 'now' && isDateObject(callee.object as ESTree.Expression)) return true;
      if (property === 'getTime' || property === 'valueOf') return true;
      if (property === 'toISOString') return false;
    }
    return false;
  }
  if (target.type === 'ConditionalExpression') {
    return (
      isNumericOrDateExpression(sourceCode, target.consequent, new Set(visited)) &&
      isNumericOrDateExpression(sourceCode, target.alternate, new Set(visited))
    );
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&') {
      return isNumericOrDateExpression(sourceCode, target.right, new Set(visited));
    }
    return (
      isNumericOrDateExpression(sourceCode, target.left, new Set(visited)) &&
      isNumericOrDateExpression(sourceCode, target.right, new Set(visited))
    );
  }
  if (target.type === 'Identifier') {
    if (target.name === 'now' || target.name === 'ms' || target.name === 'at') return true;
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || visited.has(variable)) return false;
    visited.add(variable);
    const annotations = typeAnnotations(variable);
    if (annotations.some(annotation => classifyTypeNode(annotation.typeAnnotation).numeric)) {
      return true;
    }
    const declarator = variableDeclarator(variable);
    if (declarator?.init != null) {
      return isNumericOrDateExpression(sourceCode, declarator.init, visited);
    }
    return false;
  }
  return false;
}

type VariableClassification = 'raw' | 'numeric' | 'normalized' | 'unknown';
type RawVisit = Map<Variable, VariableClassification | 'visiting'>;

function variableClassification(
  sourceCode: SourceCode,
  variable: Variable,
  visited: RawVisit
): VariableClassification {
  const declarator = variableDeclarator(variable);
  if (declarator?.init != null) {
    if (isReplaceNormalization(declarator.init)) return 'normalized';
    const init = unwrap(declarator.init);
    if (init.type === 'TemplateLiteral' && isNormalizedTemplate(init)) {
      return 'normalized';
    }
  }
  const annotations = typeAnnotations(variable);
  for (const annotation of annotations) {
    const shape = classifyTypeNode(annotation.typeAnnotation);
    if (shape.stringish) return 'raw';
  }
  if (annotations.some(annotation => classifyTypeNode(annotation.typeAnnotation).numeric)) {
    return 'numeric';
  }
  if (declarator?.init != null) {
    if (isRawTimestamp(sourceCode, declarator.init, visited)) return 'raw';
    if (isNumericOrDateExpression(sourceCode, declarator.init)) return 'numeric';
  }
  return 'unknown';
}

function isRawTimestamp(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited: RawVisit = new Map()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string';
  }
  if (target.type === 'TemplateLiteral') {
    if (isNormalizedTemplate(target)) return false;
    if (target.expressions.length === 0) return true;
    return target.expressions.some(expression =>
      isRawTimestamp(sourceCode, expression as unknown as ESTree.Expression, new Map(visited))
    );
  }
  if (target.type === 'BinaryExpression') {
    if (target.operator !== '+') return false;
    const left = target.left as ESTree.Expression;
    const right = target.right as ESTree.Expression;
    const leftFragment = isNormalizedFragmentLiteral(left);
    const rightFragment = isNormalizedFragmentLiteral(right);
    if (rightFragment && !leftFragment) {
      return isRawTimestamp(sourceCode, left, new Map(visited));
    }
    if (leftFragment && !rightFragment) {
      return isRawTimestamp(sourceCode, right, new Map(visited));
    }
    return (
      isRawTimestamp(sourceCode, left, new Map(visited)) ||
      isRawTimestamp(sourceCode, right, new Map(visited))
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      isRawTimestamp(sourceCode, target.consequent, new Map(visited)) ||
      isRawTimestamp(sourceCode, target.alternate, new Map(visited))
    );
  }
  if (target.type === 'LogicalExpression') {
    if (target.operator === '&&') {
      return isRawTimestamp(sourceCode, target.right, new Map(visited));
    }
    return (
      isRawTimestamp(sourceCode, target.left, new Map(visited)) ||
      isRawTimestamp(sourceCode, target.right, new Map(visited))
    );
  }
  if (target.type === 'SequenceExpression') {
    const last = target.expressions[target.expressions.length - 1];
    return last !== undefined && isRawTimestamp(sourceCode, last, new Map(visited));
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null) {
      return isTimestampName(target.name);
    }
    const cached = visited.get(variable);
    if (cached !== undefined) {
      return cached === 'raw';
    }
    visited.set(variable, 'visiting');
    const classification = variableClassification(sourceCode, variable, visited);
    visited.set(variable, classification);
    if (classification === 'raw') return true;
    if (classification === 'numeric' || classification === 'normalized') return false;
    const init = variableDeclarator(variable)?.init;
    if (init != null) {
      const unwrappedInit = unwrap(init);
      if (unwrappedInit.type === 'BinaryExpression' && unwrappedInit.operator === '+') {
        return false;
      }
    }
    return isTimestampName(target.name);
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    return property !== null && isTimestampName(property);
  }
  return false;
}

function isDateConstructorCallee(callee: ESTree.Expression): boolean {
  return isDateObject(callee);
}

/**
 * Require backend and snapshot timestamps to be parsed through parseTimestamp()
 * or timestampMs() instead of calling Date.parse() or constructing a Date from
 * a raw timestamp string directly.
 */
export const noDateParseRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct Date.parse() calls and direct new Date(timestamp) construction in production code; use parseTimestamp() or timestampMs() so Hermes handles PostgreSQL timestamps and date-only strings.',
    },
    messages: {
      noDateParse:
        'Use parseTimestamp() from @/lib/utils or timestampMs() from @kilocode/app-shared/utils instead of calling Date.parse() directly; Hermes cannot reliably parse PostgreSQL timestamps or date-only strings.',
      rawTimestamp:
        'Use parseTimestamp() from @/lib/utils or timestampMs() from @kilocode/app-shared/utils instead of passing a backend timestamp string to new Date(); Hermes cannot reliably parse PostgreSQL timestamps or date-only strings.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isDateParseCallee(node.callee)) return;
        context.report({ node, messageId: 'noDateParse' });
      },
      NewExpression(node) {
        if (!isDateConstructorCallee(node.callee as ESTree.Expression)) return;
        if (node.arguments.length !== 1) return;
        const argument = node.arguments[0];
        if (argument === undefined || argument.type === 'SpreadElement') return;
        if (!isRawTimestamp(context.sourceCode, argument as ESTree.Expression)) return;
        context.report({ node, messageId: 'rawTimestamp' });
      },
    };
  },
});
