import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const BODY_LIMIT_MODULE = 'hono/body-limit';
const HONO_MODULE = 'hono';

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

const ROUTE_HANDLER_START = new Map<string, number>([
  ['post', 1],
  ['put', 1],
  ['patch', 1],
  ['delete', 1],
  ['all', 1],
  ['on', 2],
]);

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

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function childNodes(node: ESTree.Node): ESTree.Node[] {
  const children: ESTree.Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'range' || key === 'loc') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) children.push(item);
      }
      continue;
    }
    if (isNode(value)) children.push(value);
  }
  return children;
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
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

type ImportBindingInfo = {
  readonly source: string;
  readonly imported: string | null;
  readonly namespace: boolean;
};

function importBindingInfos(variable: Variable): ImportBindingInfo[] {
  const infos: ImportBindingInfo[] = [];
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      continue;
    }
    const source = definition.parent.source.value;
    if (typeof source !== 'string') continue;
    const node = definition.node;
    if (node.type === 'ImportNamespaceSpecifier') {
      infos.push({ source, imported: null, namespace: true });
    } else if (node.type === 'ImportSpecifier') {
      const imported =
        node.imported.type === 'Identifier' ? node.imported.name : node.imported.value;
      infos.push({
        source,
        imported: typeof imported === 'string' ? imported : null,
        namespace: false,
      });
    } else if (node.type === 'ImportDefaultSpecifier') {
      infos.push({ source, imported: 'default', namespace: false });
    }
  }
  return infos;
}

function isBodyLimitImport(variable: Variable): boolean {
  return importBindingInfos(variable).some(
    info => info.source === BODY_LIMIT_MODULE && !info.namespace && info.imported === 'bodyLimit'
  );
}

function isBodyLimitNamespaceImport(variable: Variable): boolean {
  return importBindingInfos(variable).some(
    info => info.source === BODY_LIMIT_MODULE && info.namespace
  );
}

function isHonoImport(variable: Variable): boolean {
  return importBindingInfos(variable).some(
    info =>
      info.source === HONO_MODULE &&
      (info.namespace || info.imported === 'Hono' || info.imported === 'default')
  );
}

function isHonoNamespaceImport(variable: Variable): boolean {
  return importBindingInfos(variable).some(info => info.source === HONO_MODULE && info.namespace);
}

function isBodyLimitCallee(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    return variable !== null && isBodyLimitImport(variable);
  }
  if (target.type === 'MemberExpression') {
    if (memberPropertyName(target) !== 'bodyLimit') return false;
    const object = unwrap(target.object as ESTree.Expression);
    if (object.type !== 'Identifier') return false;
    const variable = resolveVariable(sourceCode, object as unknown as ESTree.IdentifierReference);
    return variable !== null && isBodyLimitNamespaceImport(variable);
  }
  return false;
}

function variableDeclarators(variable: Variable): ESTree.VariableDeclarator[] {
  const declarators: ESTree.VariableDeclarator[] = [];
  for (const definition of variable.defs) {
    if (definition.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
      declarators.push(definition.node);
    }
  }
  return declarators;
}

function isStableVariable(variable: Variable, declarator: ESTree.VariableDeclarator): boolean {
  return (
    variable.defs.length === 1 &&
    declarator.parent.type === 'VariableDeclaration' &&
    variable.references.every(reference => reference.init || !reference.isWrite())
  );
}

function arrayElementsProvideBodyLimit(
  sourceCode: SourceCode,
  elements: readonly (ESTree.Expression | ESTree.SpreadElement | null)[],
  seen: Set<Variable>
): boolean {
  return elements.some(element => {
    if (element === null) return false;
    if (element.type === 'SpreadElement') {
      return spreadArrayProvidesBodyLimit(sourceCode, element.argument, seen);
    }
    return expressionProvidesBodyLimit(sourceCode, element, seen);
  });
}

function spreadArrayProvidesBodyLimit(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'ArrayExpression') {
    return arrayElementsProvideBodyLimit(sourceCode, target.elements, seen);
  }
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || seen.has(variable)) return false;
  const declarators = variableDeclarators(variable);
  if (declarators.length !== 1) return false;
  const declarator = declarators[0];
  if (
    declarator === undefined ||
    declarator.init === null ||
    !isStableVariable(variable, declarator)
  ) {
    return false;
  }
  const nextSeen = new Set(seen);
  nextSeen.add(variable);
  return spreadArrayProvidesBodyLimit(sourceCode, declarator.init, nextSeen);
}

function expressionProvidesBodyLimit(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'CallExpression') {
    return isBodyLimitCallee(sourceCode, target.callee);
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(variable);
    const declarators = variableDeclarators(variable);
    if (declarators.length !== 1) return false;
    const declarator = declarators[0];
    if (
      declarator === undefined ||
      declarator.init === null ||
      !isStableVariable(variable, declarator)
    ) {
      return false;
    }
    return expressionProvidesBodyLimit(sourceCode, declarator.init, nextSeen);
  }
  if (target.type === 'ConditionalExpression') {
    return (
      expressionProvidesBodyLimit(sourceCode, target.consequent, seen) &&
      expressionProvidesBodyLimit(sourceCode, target.alternate, seen)
    );
  }
  if (target.type === 'LogicalExpression') {
    // `&&`, `||`, and `??` can each short-circuit to either operand, so the
    // expression guarantees middleware only when both operands do.
    return (
      expressionProvidesBodyLimit(sourceCode, target.left, seen) &&
      expressionProvidesBodyLimit(sourceCode, target.right, seen)
    );
  }
  return false;
}

function argumentProvidesBodyLimit(
  sourceCode: SourceCode,
  argument: ESTree.Expression | ESTree.SpreadElement,
  seen: Set<Variable>
): boolean {
  if (argument.type === 'SpreadElement') {
    return spreadArrayProvidesBodyLimit(sourceCode, argument.argument, seen);
  }
  return expressionProvidesBodyLimit(sourceCode, argument, seen);
}

function functionForRouteArgument(
  sourceCode: SourceCode,
  argument: ESTree.Expression | ESTree.SpreadElement,
  seen: Set<Variable>
): FunctionNode | null {
  if (argument.type === 'SpreadElement') return null;
  const target = unwrap(argument);
  if (isFunctionNode(target)) return target;
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || seen.has(variable)) return null;
  const nextSeen = new Set(seen);
  nextSeen.add(variable);
  for (const definition of variable.defs) {
    if (definition.type === 'FunctionName' && isNode(definition.node)) {
      if (isFunctionNode(definition.node)) return definition.node;
    }
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      const resolved = functionForRouteArgument(sourceCode, definition.node.init, nextSeen);
      if (resolved !== null) return resolved;
    }
  }
  return null;
}

function contextParameter(fn: FunctionNode): ESTree.Identifier | null {
  const parameter = fn.params[0];
  if (parameter === undefined) return null;
  const target = parameter.type === 'AssignmentPattern' ? parameter.left : parameter;
  return target.type === 'Identifier' ? target : null;
}

function isContextReqJsonCall(
  sourceCode: SourceCode,
  call: ESTree.CallExpression,
  fn: FunctionNode,
  parameter: ESTree.Identifier
): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'json') return false;
  const reqMember = unwrap(callee.object as ESTree.Expression);
  if (reqMember.type !== 'MemberExpression' || memberPropertyName(reqMember) !== 'req') {
    return false;
  }
  const receiver = unwrap(reqMember.object as ESTree.Expression);
  if (receiver.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, receiver as unknown as ESTree.IdentifierReference);
  if (variable === null || !variable.identifiers.includes(parameter)) return false;
  return variable.defs.some(
    definition => definition.type === 'Parameter' && definition.node === fn
  );
}

function collectMissingJsonReads(
  sourceCode: SourceCode,
  node: ESTree.Node,
  fn: FunctionNode,
  parameter: ESTree.Identifier,
  reported: Set<ESTree.CallExpression>,
  matches: ESTree.CallExpression[]
): void {
  if (
    node.type === 'CallExpression' &&
    isContextReqJsonCall(sourceCode, node, fn, parameter) &&
    !reported.has(node)
  ) {
    reported.add(node);
    matches.push(node);
  }
  for (const child of childNodes(node)) {
    collectMissingJsonReads(sourceCode, child, fn, parameter, reported, matches);
  }
}

function isHonoConstructor(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || variable.defs.length === 0) return target.name === 'Hono';
    return isHonoImport(variable);
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'Hono') {
    const object = unwrap(target.object as ESTree.Expression);
    if (object.type !== 'Identifier') return false;
    const variable = resolveVariable(sourceCode, object as unknown as ESTree.IdentifierReference);
    return variable !== null && isHonoNamespaceImport(variable);
  }
  return false;
}

function isHonoExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable> = new Set()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'NewExpression') {
    return isHonoConstructor(sourceCode, target.callee);
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(variable);
    for (const declarator of variableDeclarators(variable)) {
      if (declarator.init === null) continue;
      if (isHonoExpression(sourceCode, declarator.init, nextSeen)) return true;
    }
    return false;
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression') return false;
    return isHonoExpression(sourceCode, callee.object as ESTree.Expression, seen);
  }
  if (target.type === 'AssignmentExpression') {
    return isHonoExpression(sourceCode, target.right, seen);
  }
  return false;
}

type RouteCallInfo = {
  readonly handlerStart: number;
};

function routeCallInfo(sourceCode: SourceCode, call: ESTree.CallExpression): RouteCallInfo | null {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return null;
  const method = memberPropertyName(callee);
  if (method === null) return null;
  const handlerStart = ROUTE_HANDLER_START.get(method);
  if (handlerStart === undefined) return null;
  if (!isHonoExpression(sourceCode, callee.object as ESTree.Expression)) return null;
  return { handlerStart };
}

/**
 * Require Hono JSON request-body handlers to register `hono/body-limit`
 * `bodyLimit` middleware inline or through a local variable initialized with
 * `bodyLimit(...)`, so a route cannot buffer an unbounded request body.
 */
export const requireBodyLimitRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require bodyLimit middleware from hono/body-limit on Hono route handlers that parse JSON request bodies with c.req.json().',
    },
    messages: {
      requireBodyLimit:
        'Register hono/body-limit bodyLimit(...) middleware on this route before parsing its JSON request body with c.req.json().',
    },
  },
  createOnce(context) {
    const reported = new Set<ESTree.CallExpression>();
    return {
      CallExpression(node) {
        const info = routeCallInfo(context.sourceCode, node);
        if (info === null) return;
        if (node.arguments.length <= info.handlerStart) return;

        const matches: ESTree.CallExpression[] = [];
        let bodyLimitRegistered = false;
        for (let index = info.handlerStart; index < node.arguments.length; index += 1) {
          const argument = node.arguments[index];
          if (argument === undefined) continue;
          if (argumentProvidesBodyLimit(context.sourceCode, argument, new Set())) {
            bodyLimitRegistered = true;
            continue;
          }
          if (bodyLimitRegistered) continue;
          const handler = functionForRouteArgument(context.sourceCode, argument, new Set());
          if (handler === null) continue;
          const parameter = contextParameter(handler);
          if (parameter === null) continue;
          collectMissingJsonReads(
            context.sourceCode,
            handler.body,
            handler,
            parameter,
            reported,
            matches
          );
        }
        for (const match of matches) {
          context.report({ node: match, messageId: 'requireBodyLimit' });
        }
      },
    };
  },
});
