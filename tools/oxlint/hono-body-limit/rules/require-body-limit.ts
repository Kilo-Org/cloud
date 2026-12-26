import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const BODY_LIMIT_MODULE = 'hono/body-limit';
const HONO_MODULE = 'hono';
const HONO_VALIDATOR_MODULE = 'hono/validator';
const WORKER_UTILS_MODULE = '@kilocode/worker-utils';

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

function nodeStart(node: ESTree.Node): number {
  return (node as { readonly start?: number }).start ?? 0;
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

function isNamedImportFrom(variable: Variable, source: string, imported: string): boolean {
  return importBindingInfos(variable).some(
    info => info.source === source && !info.namespace && info.imported === imported
  );
}

function isNamespaceImportFrom(variable: Variable, source: string): boolean {
  return importBindingInfos(variable).some(info => info.source === source && info.namespace);
}

function isBodyLimitImport(variable: Variable): boolean {
  return isNamedImportFrom(variable, BODY_LIMIT_MODULE, 'bodyLimit');
}

function isBodyLimitNamespaceImport(variable: Variable): boolean {
  return isNamespaceImportFrom(variable, BODY_LIMIT_MODULE);
}

function isHonoImport(variable: Variable): boolean {
  return importBindingInfos(variable).some(
    info =>
      info.source === HONO_MODULE &&
      (info.namespace || info.imported === 'Hono' || info.imported === 'default')
  );
}

function isHonoNamespaceImport(variable: Variable): boolean {
  return isNamespaceImportFrom(variable, HONO_MODULE);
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

function patternBindingName(pattern: ESTree.Pattern): string | null {
  switch (pattern.type) {
    case 'Identifier':
      return pattern.name;
    case 'AssignmentPattern':
      return patternBindingName(pattern.left);
    case 'RestElement':
      return patternBindingName(pattern.argument);
    default:
      return null;
  }
}

function patternElementInitializer(
  pattern: ESTree.Pattern,
  initializer: ESTree.Expression,
  variableName: string
): ESTree.Expression | null {
  if (pattern.type !== 'ArrayPattern') return null;
  const index = pattern.elements.findIndex(
    element => element !== null && patternBindingName(element) === variableName
  );
  if (index === -1) return null;
  const target = unwrap(initializer);
  if (target.type !== 'ArrayExpression') return null;
  const element = target.elements[index];
  if (element === undefined || element === null || element.type === 'SpreadElement') return null;
  return element;
}

function declaratorInitializerExpression(
  declarator: ESTree.VariableDeclarator,
  variableName: string
): ESTree.Expression | null {
  if (declarator.id.type === 'Identifier') {
    if (declarator.id.name !== variableName) return null;
    return declarator.init;
  }
  if (declarator.init === null) return null;
  return patternElementInitializer(declarator.id, declarator.init, variableName);
}

type VariableReference = Variable['references'][number];

function assignedExpressionForWrite(reference: VariableReference): ESTree.Expression | null {
  if (!reference.isWrite() || reference.init) return null;
  const identifier = reference.identifier as ESTree.Node;
  const parent = identifier.parent;
  if (
    parent?.type !== 'AssignmentExpression' ||
    parent.operator !== '=' ||
    parent.left !== identifier
  ) {
    return null;
  }
  return parent.right;
}

function writesBeforeUse(variable: Variable, usageStart: number): VariableReference[] {
  const writes: VariableReference[] = [];
  for (const reference of variable.references) {
    if (!reference.isWrite() || reference.init) continue;
    if (nodeStart(reference.identifier as ESTree.Node) >= usageStart) continue;
    writes.push(reference);
  }
  return writes;
}

function stableVariableInitializer(variable: Variable): ESTree.Expression | null {
  if (variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  if (definition?.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') return null;
  const declarator = definition.node;
  if (
    declarator.parent.type !== 'VariableDeclaration' ||
    variable.references.some(reference => reference.isWrite() && !reference.init)
  ) {
    return null;
  }
  return declaratorInitializerExpression(declarator, variable.name);
}

function variableValueAtUse(variable: Variable, usageStart: number): ESTree.Expression | null {
  if (variable.defs.length !== 1) return null;
  const [definition] = variable.defs;
  if (definition?.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') return null;
  const declarator = definition.node;
  if (declarator.parent.type !== 'VariableDeclaration') return null;
  const initializer = declaratorInitializerExpression(declarator, variable.name);
  const writes = writesBeforeUse(variable, usageStart);
  if (writes.length === 0) return initializer;
  if (writes.length > 1) return null;
  const write = writes[0];
  return write === undefined ? null : assignedExpressionForWrite(write);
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
  const initializer = stableVariableInitializer(variable);
  if (initializer === null) return false;
  const nextSeen = new Set(seen);
  nextSeen.add(variable);
  return spreadArrayProvidesBodyLimit(sourceCode, initializer, nextSeen);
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
    const initializer = stableVariableInitializer(variable);
    if (initializer === null) return false;
    return expressionProvidesBodyLimit(sourceCode, initializer, nextSeen);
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
  if (variable.defs.length === 1) {
    const [definition] = variable.defs;
    if (
      definition?.type === 'FunctionName' &&
      isNode(definition.node) &&
      isFunctionNode(definition.node)
    ) {
      const writes = writesBeforeUse(variable, nodeStart(target));
      if (writes.length === 0) return definition.node;
      if (writes.length > 1) return null;
      const write = writes[0];
      const assigned = write === undefined ? null : assignedExpressionForWrite(write);
      return assigned === null ? null : functionForRouteArgument(sourceCode, assigned, nextSeen);
    }
  }
  const initializer = variableValueAtUse(variable, nodeStart(target));
  if (initializer === null) return null;
  return functionForRouteArgument(sourceCode, initializer, nextSeen);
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
  if (callee.type !== 'MemberExpression') return false;
  const property = memberPropertyName(callee);
  const isJsonRead =
    property === 'json' || (property === 'valid' && isJsonLiteralArgument(call.arguments[0]));
  if (!isJsonRead) return false;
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

function isJsonLiteralArgument(
  argument: ESTree.Expression | ESTree.SpreadElement | undefined
): boolean {
  if (argument === undefined || argument.type === 'SpreadElement') return false;
  const target = unwrap(argument);
  if (target.type === 'Literal') return target.value === 'json';
  if (target.type === 'TemplateLiteral') {
    return (
      target.expressions.length === 0 &&
      target.quasis.length === 1 &&
      target.quasis[0]?.value.cooked === 'json'
    );
  }
  return false;
}

function isJsonBodyValidatorCall(sourceCode: SourceCode, call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, callee as unknown as ESTree.IdentifierReference);
    if (variable === null) return false;
    if (isNamedImportFrom(variable, WORKER_UTILS_MODULE, 'zodJsonValidator')) return true;
    return (
      isNamedImportFrom(variable, HONO_VALIDATOR_MODULE, 'validator') &&
      isJsonLiteralArgument(call.arguments[0])
    );
  }
  if (callee.type === 'MemberExpression') {
    const property = memberPropertyName(callee);
    const object = unwrap(callee.object as ESTree.Expression);
    if (object.type !== 'Identifier') return false;
    const variable = resolveVariable(sourceCode, object as unknown as ESTree.IdentifierReference);
    if (variable === null) return false;
    if (property === 'zodJsonValidator') {
      return isNamespaceImportFrom(variable, WORKER_UTILS_MODULE);
    }
    if (property === 'validator') {
      return (
        isNamespaceImportFrom(variable, HONO_VALIDATOR_MODULE) &&
        isJsonLiteralArgument(call.arguments[0])
      );
    }
  }
  return false;
}

function jsonValidatorCallForArgument(
  sourceCode: SourceCode,
  argument: ESTree.Expression | ESTree.SpreadElement,
  seen: Set<Variable>
): ESTree.CallExpression | null {
  if (argument.type === 'SpreadElement') return null;
  const target = unwrap(argument);
  if (target.type === 'CallExpression') {
    return isJsonBodyValidatorCall(sourceCode, target) ? target : null;
  }
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || seen.has(variable)) return null;
  const nextSeen = new Set(seen);
  nextSeen.add(variable);
  const initializer = variableValueAtUse(variable, nodeStart(target));
  if (initializer === null) return null;
  return jsonValidatorCallForArgument(sourceCode, initializer, nextSeen);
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
    const initializer = variableValueAtUse(variable, nodeStart(target));
    return initializer === null ? false : isHonoExpression(sourceCode, initializer, nextSeen);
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
        "Require bodyLimit middleware from hono/body-limit on Hono route handlers that parse JSON request bodies with c.req.json(), c.req.valid('json'), zodJsonValidator(...), or validator('json', ...).",
    },
    messages: {
      requireBodyLimit:
        'Register hono/body-limit bodyLimit(...) middleware on this route before parsing its JSON request body.',
    },
  },
  createOnce(context) {
    const reported = new Set<ESTree.CallExpression>();
    return {
      Program() {
        reported.clear();
      },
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
          const validatorCall = jsonValidatorCallForArgument(
            context.sourceCode,
            argument,
            new Set()
          );
          if (validatorCall !== null) {
            if (!reported.has(validatorCall)) {
              reported.add(validatorCall);
              matches.push(validatorCall);
            }
            continue;
          }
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
