import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const BODY_READ_METHODS = new Set(['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes']);

type HttpMessageKind = 'request' | 'response';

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
      case 'AwaitExpression':
        current = current.argument;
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

function requestLikeName(name: string): boolean {
  return /request/i.test(name) || /^req(?:$|[A-Z0-9_])/.test(name) || /_req(?:$|[0-9])/.test(name);
}

function responseLikeName(name: string): boolean {
  return /response/i.test(name) || /^res(?:$|[A-Z0-9_])/.test(name) || /_res(?:$|[0-9])/.test(name);
}

function nameKind(name: string): HttpMessageKind | null {
  if (requestLikeName(name)) return 'request';
  if (responseLikeName(name)) return 'response';
  return null;
}

function collectTypeNames(type: unknown, names: Set<string>): void {
  if (typeof type !== 'object' || type === null) return;
  const node = type as {
    readonly type?: unknown;
    readonly typeName?: unknown;
    readonly typeAnnotation?: unknown;
    readonly types?: unknown;
    readonly elementType?: unknown;
    readonly typeArguments?: unknown;
  };
  if (typeof node.type !== 'string') return;
  switch (node.type) {
    case 'TSTypeReference': {
      const typeName = node.typeName as
        | { readonly type?: unknown; readonly name?: unknown; readonly right?: unknown }
        | undefined;
      if (typeName?.type === 'Identifier' && typeof typeName.name === 'string') {
        names.add(typeName.name);
      } else if (typeName?.type === 'TSQualifiedName') {
        const right = typeName.right as
          | { readonly type?: unknown; readonly name?: unknown }
          | undefined;
        if (right?.type === 'Identifier' && typeof right.name === 'string') {
          names.add(right.name);
        }
      }
      break;
    }
    case 'TSParenthesizedType':
      collectTypeNames(node.typeAnnotation, names);
      break;
    case 'TSUnionType':
    case 'TSIntersectionType': {
      if (Array.isArray(node.types)) {
        for (const child of node.types) collectTypeNames(child, names);
      }
      break;
    }
    case 'TSArrayType':
      collectTypeNames(node.elementType, names);
      break;
    default:
      break;
  }
}

function annotationKind(annotation: unknown): HttpMessageKind | null {
  if (typeof annotation !== 'object' || annotation === null) return null;
  const node = annotation as { readonly type?: unknown; readonly typeAnnotation?: unknown };
  const typeNode = node.type === 'TSTypeAnnotation' ? node.typeAnnotation : annotation;
  const names = new Set<string>();
  collectTypeNames(typeNode, names);
  if (names.has('Request')) return 'request';
  if (names.has('Response')) return 'response';
  return null;
}

function variableAnnotationKind(variable: Variable): HttpMessageKind | null {
  for (const identifier of variable.identifiers) {
    const annotation = (identifier as unknown as { readonly typeAnnotation?: unknown })
      .typeAnnotation;
    const kind = annotationKind(annotation);
    if (kind !== null) return kind;
  }
  return null;
}

function constructedClassName(callee: ESTree.Expression): string | null {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return target.name;
  if (target.type === 'MemberExpression') return memberPropertyName(target);
  return null;
}

function classifyIdentifier(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
  seen: Set<Variable>
): HttpMessageKind | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return nameKind(identifier.name);
  if (seen.has(variable)) return null;
  seen.add(variable);

  const fromAnnotation = variableAnnotationKind(variable);
  if (fromAnnotation !== null) return fromAnnotation;

  for (const definition of variable.defs) {
    if (definition.type !== 'Variable') continue;
    if (definition.node.type !== 'VariableDeclarator') continue;
    const init = definition.node.init;
    if (init === null) continue;
    const kind = classifyExpression(sourceCode, init, seen);
    if (kind !== null) return kind;
  }

  return nameKind(identifier.name);
}

function classifyExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): HttpMessageKind | null {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return classifyIdentifier(sourceCode, target, seen);
    case 'MemberExpression':
      return nameKind(memberPropertyName(target) ?? '');
    case 'NewExpression': {
      const name = constructedClassName(target.callee);
      if (name === 'Request') return 'request';
      if (name === 'Response') return 'response';
      return null;
    }
    case 'ConditionalExpression': {
      const consequent = classifyExpression(sourceCode, target.consequent, new Set(seen));
      const alternate = classifyExpression(sourceCode, target.alternate, new Set(seen));
      return consequent !== null && consequent === alternate ? consequent : null;
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type === 'Identifier') {
        return callee.name === 'fetch' ? 'response' : null;
      }
      if (callee.type === 'MemberExpression') {
        const property = memberPropertyName(callee);
        if (property === 'clone') {
          return classifyExpression(sourceCode, callee.object as ESTree.Expression, seen);
        }
        if (property === 'fetch') return 'response';
      }
      return null;
    }
    default:
      return null;
  }
}

function isCloneOfResponse(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (
      callee.type === 'MemberExpression' &&
      memberPropertyName(callee) === 'clone' &&
      target.arguments.length === 0
    ) {
      const objectKind = classifyExpression(
        sourceCode,
        callee.object as ESTree.Expression,
        new Set()
      );
      return objectKind === 'response';
    }
    return false;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target);
    if (variable === null || seen.has(variable)) return false;
    seen.add(variable);
    for (const definition of variable.defs) {
      if (definition.type !== 'Variable') continue;
      if (definition.node.type !== 'VariableDeclarator') continue;
      const init = definition.node.init;
      if (init !== null && isCloneOfResponse(sourceCode, init, seen)) return true;
    }
  }
  return false;
}

/**
 * Require AI-gateway inspection paths to read cloned upstream responses through
 * readBoundedErrorBody() instead of unbounded Response body deserializers.
 */
export const requireBoundedReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow unbounded body-read calls on cloned upstream HTTP responses; use readBoundedErrorBody() so oversized or slow error bodies cannot buffer without limit.',
    },
    messages: {
      requireBoundedRead:
        'Use readBoundedErrorBody(response.clone()) instead of reading a cloned upstream response with an unbounded body-read method.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression') return;
        const method = memberPropertyName(callee);
        if (method === null || !BODY_READ_METHODS.has(method)) return;
        if (!isCloneOfResponse(context.sourceCode, callee.object as ESTree.Expression, new Set())) {
          return;
        }
        context.report({ node, messageId: 'requireBoundedRead' });
      },
    };
  },
});
