import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const UNBOUNDED_BODY_READ_METHODS = new Set([
  'json',
  'text',
  'arrayBuffer',
  'blob',
  'formData',
  'bytes',
]);

const REQUEST_TYPE_NAMES = new Set(['Request', 'HonoRequest']);
const CONTEXT_TYPE_NAMES = new Set(['Context', 'HonoContext']);
const REQUEST_IDENTIFIER_NAMES = new Set(['request', 'req']);
const CONTEXT_IDENTIFIER_NAMES = new Set(['c', 'ctx', 'context']);

const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
]);

type SeenSet = Set<Variable>;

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

function transparentExpression(node: ESTree.Node): ESTree.Expression | null {
  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
      return node.expression;
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return (node as { expression: ESTree.Expression }).expression;
    default:
      return null;
  }
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (member.property.type === 'TemplateLiteral') {
    return member.property.expressions.length === 0 && member.property.quasis.length === 1
      ? (member.property.quasis[0]?.value.cooked ?? null)
      : null;
  }
  return null;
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

function hasUserDefinition(variable: Variable): boolean {
  return variable.defs.some(definition =>
    USER_DEFINITION_TYPES.has((definition as { type: string }).type)
  );
}

function isGlobalIdentifier(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== name) return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  return variable === null || !hasUserDefinition(variable);
}

function collectionBindingIdentifiers(variable: Variable): ESTree.Node[] {
  const identifiers: ESTree.Node[] = [];
  for (const identifier of variable.identifiers) {
    identifiers.push(identifier as unknown as ESTree.Node);
  }
  for (const definition of variable.defs) {
    const name = (definition as { name?: unknown }).name;
    if (isNode(name)) identifiers.push(name);
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      identifiers.push(definition.node.id as unknown as ESTree.Node);
    }
  }
  return identifiers;
}

function collectTypeAnnotation(node: ESTree.Node | undefined, annotations: ESTree.TSType[]): void {
  if (node === undefined) return;
  const record = node as { typeAnnotation?: { typeAnnotation?: ESTree.TSType } };
  if (record.typeAnnotation?.typeAnnotation !== undefined) {
    annotations.push(record.typeAnnotation.typeAnnotation);
  }
  if (node.type === 'AssignmentPattern') {
    collectTypeAnnotation(node.left as unknown as ESTree.Node, annotations);
  } else if (node.type === 'RestElement') {
    collectTypeAnnotation(node.argument as unknown as ESTree.Node, annotations);
  }
}

function variableTypeAnnotations(variable: Variable): ESTree.TSType[] {
  const annotations: ESTree.TSType[] = [];
  for (const identifier of collectionBindingIdentifiers(variable)) {
    collectTypeAnnotation(identifier, annotations);
  }
  return annotations;
}

function typeReferenceName(type: ESTree.TSType): string | null {
  if (type.type !== 'TSTypeReference') return null;
  const typeName = type.typeName as { type?: unknown; name?: unknown; right?: unknown };
  if (typeName.type === 'Identifier') {
    return typeof typeName.name === 'string' ? typeName.name : null;
  }
  if (typeName.type === 'TSQualifiedName') {
    const right = typeName.right as { name?: unknown } | undefined;
    return typeof right?.name === 'string' ? right.name : null;
  }
  return null;
}

function typeAllowsOneOf(type: ESTree.TSType, names: Set<string>): boolean {
  let current = type;
  while (current.type === 'TSParenthesizedType') {
    current = (current as unknown as { typeAnnotation: ESTree.TSType }).typeAnnotation;
  }
  switch (current.type) {
    case 'TSUnionType':
    case 'TSIntersectionType': {
      const members = (current as unknown as { types?: unknown }).types;
      return (
        Array.isArray(members) &&
        members.some(member => isNode(member) && typeAllowsOneOf(member as ESTree.TSType, names))
      );
    }
    case 'TSTypeReference': {
      const name = typeReferenceName(current);
      return name !== null && names.has(name);
    }
    default:
      return false;
  }
}

function variableWriteExpressions(variable: Variable): ESTree.Expression[] {
  const expressions: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      expressions.push(definition.node.init);
    }
  }
  for (const reference of variable.references) {
    if (!reference.isWrite() || reference.init) continue;
    const identifier = reference.identifier as ESTree.Node;
    const parent = identifier.parent;
    if (
      parent?.type === 'AssignmentExpression' &&
      parent.operator === '=' &&
      parent.left === identifier
    ) {
      expressions.push(parent.right);
    }
  }
  return expressions;
}

function isLocalLiteralExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return target.type === 'ObjectExpression' || target.type === 'ArrayExpression';
}

function patternHasLocalLiteralDefault(node: unknown): boolean {
  if (!isNode(node)) return false;
  if (node.type !== 'AssignmentPattern') return false;
  if (isLocalLiteralExpression(node.right as ESTree.Expression)) return true;
  return patternHasLocalLiteralDefault(node.left as unknown as ESTree.Node);
}

function patternBindsName(node: unknown, name: string): boolean {
  if (!isNode(node)) return false;
  if (node.type === 'Identifier') return node.name === name;
  if (node.type === 'AssignmentPattern') {
    return patternBindsName(node.left as unknown as ESTree.Node, name);
  }
  if (node.type === 'RestElement') {
    return patternBindsName(node.argument as unknown as ESTree.Node, name);
  }
  return false;
}

function parameterDefaultIsLocalLiteral(variable: Variable): boolean {
  for (const identifier of variable.identifiers) {
    const node = identifier as unknown as ESTree.Node;
    if (patternHasLocalLiteralDefault(node.parent)) return true;
  }
  for (const definition of variable.defs) {
    if (patternHasLocalLiteralDefault((definition as { name?: unknown }).name)) return true;
    if (definition.type !== 'Parameter' || !isNode(definition.node)) continue;
    const params = (definition.node as unknown as { params?: unknown }).params;
    if (!Array.isArray(params)) continue;
    for (const parameter of params) {
      if (patternHasLocalLiteralDefault(parameter) && patternBindsName(parameter, variable.name)) {
        return true;
      }
    }
  }
  return false;
}

function hasDisallowingType(variable: Variable, names: Set<string>): boolean {
  const annotations = variableTypeAnnotations(variable);
  return (
    annotations.length > 0 && !annotations.some(annotation => typeAllowsOneOf(annotation, names))
  );
}

function isContextExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      if (hasDisallowingType(variable, CONTEXT_TYPE_NAMES)) return false;
      const annotations = variableTypeAnnotations(variable);
      const writes = variableWriteExpressions(variable);
      const seedName = CONTEXT_IDENTIFIER_NAMES.has(target.name);
      if (seedName) {
        if (annotations.length > 0) return true;
        if (
          writes.every(isLocalLiteralExpression) &&
          (writes.length > 0 || parameterDefaultIsLocalLiteral(variable))
        ) {
          return false;
        }
        return true;
      }
      if (annotations.length > 0) return true;
      return writes.some(candidate => isContextExpression(sourceCode, candidate, nextSeen));
    }
    case 'AssignmentExpression':
      return isContextExpression(sourceCode, target.right, seen);
    case 'LogicalExpression':
      if (target.operator === '&&') {
        return isContextExpression(sourceCode, target.right, seen);
      }
      return (
        isContextExpression(sourceCode, target.left, seen) ||
        isContextExpression(sourceCode, target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        isContextExpression(sourceCode, target.consequent, seen) ||
        isContextExpression(sourceCode, target.alternate, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isContextExpression(sourceCode, last, seen);
    }
    default:
      return false;
  }
}

function isRequestConstructorExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return isGlobalIdentifier(sourceCode, target, 'Request');
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'Request') {
    return isGlobalIdentifier(sourceCode, target.object as ESTree.Expression, 'globalThis');
  }
  return false;
}

function isRequestExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      if (hasDisallowingType(variable, REQUEST_TYPE_NAMES)) return false;
      const annotations = variableTypeAnnotations(variable);
      const writes = variableWriteExpressions(variable);
      const seedName = REQUEST_IDENTIFIER_NAMES.has(target.name);
      if (seedName) {
        if (annotations.length > 0) return true;
        if (
          writes.every(isLocalLiteralExpression) &&
          (writes.length > 0 || parameterDefaultIsLocalLiteral(variable))
        ) {
          return false;
        }
        return true;
      }
      if (annotations.length > 0) return true;
      return writes.some(candidate => isRequestExpression(sourceCode, candidate, nextSeen));
    }
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      if (property === 'req') {
        return isContextExpression(sourceCode, target.object as ESTree.Expression, seen);
      }
      if (property === 'raw') {
        return isRequestExpression(sourceCode, target.object as ESTree.Expression, seen);
      }
      return false;
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type !== 'MemberExpression') return false;
      if (memberPropertyName(callee) !== 'clone') return false;
      return isRequestExpression(sourceCode, callee.object as ESTree.Expression, seen);
    }
    case 'NewExpression':
      return isRequestConstructorExpression(sourceCode, target.callee);
    case 'AssignmentExpression':
      return isRequestExpression(sourceCode, target.right, seen);
    case 'LogicalExpression':
      if (target.operator === '&&') {
        return isRequestExpression(sourceCode, target.right, seen);
      }
      return (
        isRequestExpression(sourceCode, target.left, seen) ||
        isRequestExpression(sourceCode, target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        isRequestExpression(sourceCode, target.consequent, seen) ||
        isRequestExpression(sourceCode, target.alternate, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isRequestExpression(sourceCode, last, seen);
    }
    default:
      return false;
  }
}

function isCalleeOfCall(member: ESTree.MemberExpression): boolean {
  let current: ESTree.Node = member;
  for (;;) {
    const parent = current.parent;
    if (parent == null) return false;
    if (transparentExpression(parent) === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'CallExpression') return parent.callee === current;
    return false;
  }
}

/**
 * Forbid unbounded whole-body reads (`json`, `text`, `arrayBuffer`, `blob`,
 * `formData`, `bytes`) on incoming HTTP request objects and their clones; read
 * `request.body` through bounded helpers such as
 * `readBoundedRequestBodyBytes`, `consumeBoundedRequestBodyBytes`,
 * `readBoundedBody`, `readBoundedBytes`, or `readBoundedStream` instead so an
 * unbounded request body cannot buffer arbitrary bytes.
 */
export const noUnboundedRequestBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded whole-body reads on incoming HTTP request objects; read request.body with bounded helpers instead.',
    },
    messages: {
      noUnboundedRequestBodyRead:
        'Reading an incoming request with .{{method}}() buffers an unbounded body; read request.body with readBoundedRequestBodyBytes, consumeBoundedRequestBodyBytes, readBoundedBody, readBoundedBytes, or readBoundedStream instead.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const method = memberPropertyName(node);
        if (method === null || !UNBOUNDED_BODY_READ_METHODS.has(method)) return;
        if (!isCalleeOfCall(node)) return;
        if (!isRequestExpression(context.sourceCode, node.object as ESTree.Expression)) return;
        context.report({
          node,
          messageId: 'noUnboundedRequestBodyRead',
          data: { method },
        });
      },
    };
  },
});
