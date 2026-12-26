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

function variableMayBeReassigned(variable: Variable): boolean {
  return variable.references.some(reference => reference.isWrite() && !reference.init);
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
      const typeArguments = node.typeArguments as
        | { readonly params?: unknown; readonly typeParameters?: unknown }
        | undefined;
      const params = typeArguments?.params ?? typeArguments?.typeParameters;
      if (Array.isArray(params)) {
        for (const parameter of params) collectTypeNames(parameter, names);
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
  if (names.has('Response') || names.has('NextResponse')) return 'response';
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

function constructedMessageKind(name: string | null): HttpMessageKind | null {
  if (name === 'Request' || name === 'NextRequest') return 'request';
  if (name === 'Response' || name === 'NextResponse') return 'response';
  return null;
}

type VisitorKeys = Readonly<Record<string, readonly string[]>>;

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type?: unknown }).type === 'string'
  );
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function precedingStatements(node: ESTree.Node): ESTree.Node[] {
  const statements: ESTree.Node[] = [];
  let current: ESTree.Node = node;
  while (current.parent != null) {
    const parent: ESTree.Node = current.parent;
    if (parent.type === 'BlockStatement' || parent.type === 'Program') {
      const index = parent.body.indexOf(current as ESTree.Statement);
      if (index > 0) statements.unshift(...parent.body.slice(0, index));
    }
    current = parent;
  }
  return statements;
}

function collectAssignmentsToVariable(
  node: ESTree.Node,
  sourceCode: SourceCode,
  variable: Variable,
  assignments: ESTree.Expression[]
): void {
  if (isFunctionNode(node)) return;
  if (node.type === 'AssignmentExpression' && node.operator === '=') {
    if (node.left.type === 'Identifier' && resolveVariable(sourceCode, node.left) === variable) {
      assignments.push(node.right);
    }
  }
  const keys = sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) collectAssignmentsToVariable(item, sourceCode, variable, assignments);
      }
    } else if (isNode(child)) {
      collectAssignmentsToVariable(child, sourceCode, variable, assignments);
    }
  }
}

function precedingAssignmentsToVariable(
  sourceCode: SourceCode,
  variable: Variable,
  reference: ESTree.Node
): ESTree.Expression[] {
  const assignments: ESTree.Expression[] = [];
  for (const statement of precedingStatements(reference)) {
    collectAssignmentsToVariable(statement, sourceCode, variable, assignments);
  }
  return assignments;
}

function collectReturnExpressions(
  node: ESTree.Node,
  visitorKeys: VisitorKeys,
  returns: ESTree.Expression[]
): void {
  if (isFunctionNode(node)) return;
  if (node.type === 'ReturnStatement') {
    if (node.argument !== null) returns.push(node.argument);
    return;
  }
  const keys = visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) collectReturnExpressions(item, visitorKeys, returns);
      }
    } else if (isNode(child)) {
      collectReturnExpressions(child, visitorKeys, returns);
    }
  }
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
    const kind = classifyExpression(sourceCode, init, new Set(seen));
    if (kind !== null) return kind;
  }

  if (variableMayBeReassigned(variable)) {
    for (const assignment of precedingAssignmentsToVariable(sourceCode, variable, identifier)) {
      const kind = classifyExpression(sourceCode, assignment, new Set(seen));
      if (kind !== null) return kind;
    }
  }

  return nameKind(identifier.name);
}

function functionReturnKind(
  sourceCode: SourceCode,
  node: ESTree.Node,
  seen: Set<Variable>
): HttpMessageKind | null {
  const record = node as unknown as {
    readonly returnType?: unknown;
    readonly body?: unknown;
  };
  const annotated = annotationKind(record.returnType);
  if (annotated !== null) return annotated;
  const rawBody = record.body;
  if (!isNode(rawBody)) return null;
  const body = rawBody;
  if (body.type !== 'BlockStatement') {
    return classifyExpression(sourceCode, body as ESTree.Expression, new Set(seen));
  }
  const returns: ESTree.Expression[] = [];
  collectReturnExpressions(body, sourceCode.visitorKeys, returns);
  let inferred: HttpMessageKind | null = null;
  for (const returned of returns) {
    const kind = classifyExpression(sourceCode, returned, new Set(seen));
    if (kind === null) continue;
    if (inferred !== null && inferred !== kind) return null;
    inferred = kind;
  }
  return inferred;
}

type HelperCallKind = {
  readonly analyzed: boolean;
  readonly kind: HttpMessageKind | null;
};

function resolveHelperCall(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
  seen: Set<Variable>
): HelperCallKind {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return { analyzed: false, kind: null };
  if (seen.has(variable)) return { analyzed: true, kind: null };
  const innerSeen = new Set(seen);
  innerSeen.add(variable);
  let analyzed = false;
  for (const definition of variable.defs) {
    const definitionNode = isNode(definition.node) ? definition.node : null;
    if (definition.type === 'FunctionName' || definitionNode?.type === 'TSDeclareFunction') {
      if (definitionNode === null) continue;
      analyzed = true;
      const kind = functionReturnKind(sourceCode, definitionNode, innerSeen);
      if (kind !== null) return { analyzed: true, kind };
      continue;
    }
    if (definition.type !== 'Variable') continue;
    const declarator = definition.node;
    if (declarator.type !== 'VariableDeclarator') continue;
    const init = declarator.init;
    if (init === null) continue;
    const target = unwrap(init);
    if (!isFunctionNode(target)) continue;
    analyzed = true;
    const kind = functionReturnKind(sourceCode, target, innerSeen);
    if (kind !== null) return { analyzed: true, kind };
  }
  return { analyzed, kind: null };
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
    case 'NewExpression':
      return constructedMessageKind(constructedClassName(target.callee));
    case 'ConditionalExpression': {
      const consequent = classifyExpression(sourceCode, target.consequent, new Set(seen));
      const alternate = classifyExpression(sourceCode, target.alternate, new Set(seen));
      return consequent !== null && consequent === alternate ? consequent : null;
    }
    case 'LogicalExpression': {
      if (target.operator === '&&') {
        return classifyExpression(sourceCode, target.right, new Set(seen));
      }
      const left = classifyExpression(sourceCode, target.left, new Set(seen));
      const right = classifyExpression(sourceCode, target.right, new Set(seen));
      return left !== null && left === right ? left : null;
    }
    case 'AssignmentExpression':
      return target.operator === '='
        ? classifyExpression(sourceCode, target.right, new Set(seen))
        : null;
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type === 'Identifier') {
        if (callee.name === 'fetch') return 'response';
        const helper = resolveHelperCall(sourceCode, callee, seen);
        if (helper.kind !== null) return helper.kind;
        if (helper.analyzed) return null;
        return nameKind(callee.name);
      }
      if (callee.type === 'MemberExpression') {
        const property = memberPropertyName(callee);
        if (property === 'clone') {
          return classifyExpression(sourceCode, callee.object as ESTree.Expression, new Set(seen));
        }
        if (property === 'fetch') return 'response';
        const object = unwrap(callee.object as ESTree.Expression);
        if (
          object.type === 'Identifier' &&
          (object.name === 'Response' || object.name === 'NextResponse')
        ) {
          return 'response';
        }
        if (property !== null) {
          const memberKind = nameKind(property);
          if (memberKind !== null) return memberKind;
        }
      }
      return null;
    }
    default:
      return null;
  }
}

function isDefinitelyNullish(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') return target.value === null;
  return target.type === 'Identifier' && target.name === 'undefined';
}

function isDefinitelyFalsy(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Literal') return !target.value;
  return target.type === 'Identifier' && target.name === 'undefined';
}

function isCloneOfResponse(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (
        callee.type !== 'MemberExpression' ||
        memberPropertyName(callee) !== 'clone' ||
        target.arguments.length !== 0
      ) {
        return false;
      }
      const objectKind = classifyExpression(
        sourceCode,
        callee.object as ESTree.Expression,
        new Set()
      );
      return objectKind === 'response';
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null || seen.has(variable)) return false;
      seen.add(variable);
      for (const definition of variable.defs) {
        if (definition.type !== 'Variable') continue;
        if (definition.node.type !== 'VariableDeclarator') continue;
        const init = definition.node.init;
        if (init !== null && isCloneOfResponse(sourceCode, init, new Set(seen))) return true;
      }
      if (variableMayBeReassigned(variable)) {
        for (const assignment of precedingAssignmentsToVariable(sourceCode, variable, target)) {
          if (isCloneOfResponse(sourceCode, assignment, new Set(seen))) return true;
        }
      }
      return false;
    }
    case 'ConditionalExpression':
      return (
        isCloneOfResponse(sourceCode, target.consequent, new Set(seen)) &&
        isCloneOfResponse(sourceCode, target.alternate, new Set(seen))
      );
    case 'LogicalExpression': {
      if (target.operator === '&&') {
        return isCloneOfResponse(sourceCode, target.right, new Set(seen));
      }
      if (isCloneOfResponse(sourceCode, target.left, new Set(seen))) return true;
      if (target.operator === '||' && isDefinitelyFalsy(target.left)) {
        return isCloneOfResponse(sourceCode, target.right, new Set(seen));
      }
      if (target.operator === '??' && isDefinitelyNullish(target.left)) {
        return isCloneOfResponse(sourceCode, target.right, new Set(seen));
      }
      return false;
    }
    case 'AssignmentExpression':
      return target.operator === '='
        ? isCloneOfResponse(sourceCode, target.right, new Set(seen))
        : false;
    default:
      return false;
  }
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
