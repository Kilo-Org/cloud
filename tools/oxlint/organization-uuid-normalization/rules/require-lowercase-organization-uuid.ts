import { readFileSync } from 'node:fs';

import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Expression = ESTree.Expression;
type FunctionNode =
  | ESTree.ArrowFunctionExpression
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression;
type IdentifierNode = ESTree.Identifier | ESTree.IdentifierReference;
type Locals = ReadonlyMap<Variable, Expression>;

const CANONICAL_SCHEMA_IDENTIFIERS = new Set([
  'OrganizationIdInputSchema',
  'canonicalOrganizationUuidSchema',
  'canonicalOrganizationIdSchema',
  'lowercaseUuidSchema',
]);

const TRANSFORM_METHODS = new Set(['transform', 'overwrite']);

const OBJECT_CONSTRUCTOR_METHODS = new Set([
  'object',
  'strictObject',
  'looseObject',
  'objectStrict',
  'objectLoose',
]);

type BaselineCounts = Readonly<Record<string, number>>;

type InspectionState = {
  readonly sourceCode: SourceCode;
  readonly violations: ESTree.Node[];
  readonly seenViolations: Set<ESTree.Node>;
};

const baseline = JSON.parse(
  readFileSync(new URL('../baseline.json', import.meta.url), 'utf8')
) as BaselineCounts;

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression'
  );
}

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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function propertyKeyName(property: ESTree.Property): string | null {
  if (property.key.type === 'Identifier') {
    return property.computed ? null : property.key.name;
  }
  if (property.key.type === 'Literal' && typeof property.key.value === 'string') {
    return property.key.value;
  }
  return null;
}

function isOrganizationKey(name: string): boolean {
  return (
    name === 'organizationId' ||
    name === 'organizationIds' ||
    name === 'kilocodeOrganizationId' ||
    name === 'kilocodeOrganizationIds' ||
    name.endsWith('OrganizationId') ||
    name.endsWith('OrganizationIds') ||
    name.endsWith('organization_id') ||
    name.endsWith('organization_ids')
  );
}

function isZodRoot(expression: Expression): boolean {
  const target = unwrap(expression);
  return target.type === 'Identifier' && (target.name === 'z' || target.name === 'zod');
}

function referencesCanonicalSchema(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return CANONICAL_SCHEMA_IDENTIFIERS.has(target.name);
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property !== null && CANONICAL_SCHEMA_IDENTIFIERS.has(property)) {
      return true;
    }
    return referencesCanonicalSchema(target.object as Expression);
  }
  return false;
}

function isZodStringCall(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'string') {
    return false;
  }
  return isZodRoot(callee.object as Expression);
}

function isUuidCalleeObject(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'z' || target.name === 'zod';
  }
  return isZodStringCall(target);
}

function resolveVariable(sourceCode: SourceCode, identifier: IdentifierNode): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier as ESTree.IdentifierReference);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) {
      return variable;
    }
    scope = scope.upper;
  }
  return null;
}

function lookupLocalBinding(
  sourceCode: SourceCode,
  identifier: IdentifierNode,
  locals: Locals | undefined
): Expression | null {
  if (locals === undefined) {
    return null;
  }
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) {
    return null;
  }
  return locals.get(variable) ?? null;
}

function variableInitializer(variable: Variable): Expression | null {
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null &&
      definition.node.init !== undefined
    ) {
      return unwrap(definition.node.init as Expression);
    }
  }
  return null;
}

function resolveFunction(
  sourceCode: SourceCode,
  expression: Expression,
  locals: Locals | undefined,
  seen: Set<object>
): FunctionNode | null {
  const target = unwrap(expression);
  if (isFunctionNode(target)) {
    return target;
  }
  if (target.type !== 'Identifier') {
    return null;
  }
  const local = lookupLocalBinding(sourceCode, target, locals);
  if (local !== null) {
    if (seen.has(target)) {
      return null;
    }
    seen.add(target);
    const resolved = resolveFunction(sourceCode, local, locals, seen);
    seen.delete(target);
    return resolved;
  }
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || seen.has(variable)) {
    return null;
  }
  seen.add(variable);
  for (const definition of variable.defs) {
    if (definition.type === 'FunctionName' && isFunctionNode(definition.node)) {
      return definition.node;
    }
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null &&
      definition.node.init !== undefined
    ) {
      const resolved = resolveFunction(
        sourceCode,
        definition.node.init as Expression,
        locals,
        seen
      );
      if (resolved !== null) {
        return resolved;
      }
    }
  }
  return null;
}

function collectReturns(node: ESTree.Node, returns: Expression[]): void {
  if (node.type === 'ReturnStatement') {
    if (node.argument !== null && node.argument !== undefined) {
      returns.push(unwrap(node.argument as Expression));
    }
    return;
  }
  if (isFunctionNode(node)) {
    return;
  }
  const record = node as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === 'parent') {
      continue;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        if (isNode(child) && !isFunctionNode(child)) {
          collectReturns(child, returns);
        }
      }
    } else if (isNode(value) && !isFunctionNode(value)) {
      collectReturns(value, returns);
    }
  }
}

function functionReturns(fn: FunctionNode): Expression[] {
  if (!fn.body) {
    return [];
  }
  if (fn.body.type !== 'BlockStatement') {
    return [unwrap(fn.body as Expression)];
  }
  const returns: Expression[] = [];
  collectReturns(fn.body, returns);
  return returns;
}

function bindCallParameters(
  sourceCode: SourceCode,
  fn: FunctionNode,
  call: ESTree.CallExpression,
  outerLocals: Locals | undefined
): Map<Variable, Expression> {
  const bindings = new Map<Variable, Expression>(outerLocals ?? []);
  const parameterVariables = sourceCode.getDeclaredVariables(fn);
  for (let index = 0; index < fn.params.length; index += 1) {
    const param = fn.params[index];
    const argument = call.arguments[index];
    if (param === undefined || argument === undefined || argument.type === 'SpreadElement') {
      continue;
    }
    let identifier: ESTree.Identifier | null = null;
    if (param.type === 'Identifier') {
      identifier = param;
    } else if (param.type === 'AssignmentPattern' && param.left.type === 'Identifier') {
      identifier = param.left;
    }
    if (identifier === null) {
      continue;
    }
    const variable = parameterVariables.find(candidate =>
      candidate.defs.some(
        definition => definition.type === 'Parameter' && definition.name === identifier
      )
    );
    if (variable !== undefined) {
      bindings.set(variable, unwrap(argument));
    }
  }
  return bindings;
}

function callbackOperations(
  expression: Expression,
  state: InspectionState,
  locals: Locals | undefined,
  seen: Set<object>
): { lowercase: boolean; uppercase: boolean } | null {
  const fn = resolveFunction(state.sourceCode, expression, locals, new Set(seen));
  if (fn === null || !fn.body) {
    return null;
  }
  const calls = { lowercase: false, uppercase: false };
  collectCanonicalizationCalls(fn.body, calls);
  return calls;
}

function callbackCanonicalizes(
  expression: Expression,
  state: InspectionState,
  locals: Locals | undefined,
  seen: Set<object>
): boolean {
  const operations = callbackOperations(expression, state, locals, seen);
  return operations !== null && operations.lowercase && !operations.uppercase;
}

function collectCanonicalizationCalls(
  node: ESTree.Node,
  calls: { lowercase: boolean; uppercase: boolean }
): void {
  if (node.type === 'CallExpression') {
    const callee = unwrap(node.callee);
    if (callee.type === 'MemberExpression') {
      const method = memberPropertyName(callee);
      if (method === 'toLowerCase') {
        calls.lowercase = true;
      } else if (method === 'toUpperCase' || method === 'toLocaleUpperCase') {
        calls.uppercase = true;
      }
    }
  }
  if (isFunctionNode(node)) {
    return;
  }
  const record = node as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === 'parent') {
      continue;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        if (isNode(child) && !isFunctionNode(child)) {
          collectCanonicalizationCalls(child, calls);
        }
      }
    } else if (isNode(value) && !isFunctionNode(value)) {
      collectCanonicalizationCalls(value, calls);
    }
  }
}

function isCanonicalizingSchema(
  expression: Expression,
  state: InspectionState,
  locals: Locals | undefined,
  seen: Set<object>
): boolean {
  const target = unwrap(expression);
  if (referencesCanonicalSchema(target)) {
    return true;
  }
  if (target.type === 'Identifier') {
    const local = lookupLocalBinding(state.sourceCode, target, locals);
    if (local !== null) {
      if (seen.has(target)) {
        return false;
      }
      seen.add(target);
      const result = isCanonicalizingSchema(local, state, locals, seen);
      seen.delete(target);
      return result;
    }
    const variable = resolveVariable(state.sourceCode, target);
    if (variable === null || seen.has(variable)) {
      return false;
    }
    seen.add(variable);
    const initializer = variableInitializer(variable);
    const result = initializer !== null && isCanonicalizingSchema(initializer, state, locals, seen);
    seen.delete(variable);
    return result;
  }
  if (target.type === 'MemberExpression') {
    return false;
  }
  if (target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrap(target.callee);
  if (callee.type === 'Identifier') {
    const fn = resolveFunction(state.sourceCode, callee, locals, new Set());
    if (fn === null || seen.has(fn)) {
      return false;
    }
    seen.add(fn);
    const callLocals = bindCallParameters(state.sourceCode, fn, target, locals);
    const returns = functionReturns(fn);
    const result =
      returns.length > 0 &&
      returns.every(returned => isCanonicalizingSchema(returned, state, callLocals, seen));
    seen.delete(fn);
    return result;
  }
  if (callee.type !== 'MemberExpression') {
    return false;
  }
  const method = memberPropertyName(callee);
  if (method === null) {
    return false;
  }
  if (method === 'toLowerCase') {
    return true;
  }
  if (TRANSFORM_METHODS.has(method)) {
    const callback = target.arguments[0];
    if (callback === undefined || callback.type === 'SpreadElement') {
      return false;
    }
    return callbackCanonicalizes(callback, state, locals, seen);
  }
  if (method === 'pipe') {
    const destination = target.arguments[0];
    if (destination === undefined || destination.type === 'SpreadElement') {
      return false;
    }
    return isCanonicalizingSchema(destination, state, locals, seen);
  }
  const object = unwrap(callee.object as Expression);
  if (isZodRoot(object)) {
    return false;
  }
  return isCanonicalizingSchema(callee.object as Expression, state, locals, seen);
}

function isUnnormalizedUuidSchema(
  expression: Expression,
  state: InspectionState,
  locals: Locals | undefined,
  seen: Set<object>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (referencesCanonicalSchema(target)) {
      return false;
    }
    const local = lookupLocalBinding(state.sourceCode, target, locals);
    if (local !== null) {
      if (seen.has(target)) {
        return false;
      }
      seen.add(target);
      const result = isUnnormalizedUuidSchema(local, state, locals, seen);
      seen.delete(target);
      return result;
    }
    const variable = resolveVariable(state.sourceCode, target);
    if (variable === null || seen.has(variable)) {
      return false;
    }
    seen.add(variable);
    const initializer = variableInitializer(variable);
    const result =
      initializer !== null && isUnnormalizedUuidSchema(initializer, state, locals, seen);
    seen.delete(variable);
    return result;
  }
  if (target.type === 'MemberExpression') {
    return false;
  }
  if (target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrap(target.callee);
  if (callee.type === 'Identifier') {
    const fn = resolveFunction(state.sourceCode, callee, locals, new Set());
    if (fn === null || seen.has(fn)) {
      return false;
    }
    seen.add(fn);
    const callLocals = bindCallParameters(state.sourceCode, fn, target, locals);
    const result = functionReturns(fn).some(returned =>
      isUnnormalizedUuidSchema(returned, state, callLocals, seen)
    );
    seen.delete(fn);
    return result;
  }
  if (callee.type !== 'MemberExpression') {
    return false;
  }
  const method = memberPropertyName(callee);
  if (method === null) {
    return false;
  }
  if (method === 'uuid') {
    return isUuidCalleeObject(callee.object as Expression);
  }
  if (method === 'toLowerCase') {
    return false;
  }
  if (TRANSFORM_METHODS.has(method)) {
    const callback = target.arguments[0];
    const operations =
      callback !== undefined && callback.type !== 'SpreadElement'
        ? callbackOperations(callback, state, locals, seen)
        : null;
    if (operations !== null && operations.lowercase && !operations.uppercase) {
      return false;
    }
    const source = callee.object as Expression;
    if (isCanonicalizingSchema(source, state, locals, new Set(seen))) {
      return operations !== null && operations.uppercase;
    }
    return isUnnormalizedUuidSchema(source, state, locals, new Set(seen));
  }
  if (method === 'pipe') {
    const destination = target.arguments[0];
    if (
      destination !== undefined &&
      destination.type !== 'SpreadElement' &&
      isCanonicalizingSchema(destination, state, locals, new Set(seen))
    ) {
      return false;
    }
    const source = callee.object as Expression;
    if (isCanonicalizingSchema(source, state, locals, new Set(seen))) {
      return false;
    }
    if (isUnnormalizedUuidSchema(source, state, locals, new Set(seen))) {
      return true;
    }
    return (
      destination !== undefined &&
      destination.type !== 'SpreadElement' &&
      isUnnormalizedUuidSchema(destination, state, locals, new Set(seen))
    );
  }
  if (method === 'array' && isZodRoot(unwrap(callee.object as Expression))) {
    const element = target.arguments[0];
    if (element === undefined || element.type === 'SpreadElement') {
      return false;
    }
    return isUnnormalizedUuidSchema(element, state, locals, seen);
  }
  return isUnnormalizedUuidSchema(callee.object as Expression, state, locals, seen);
}

function recordViolation(node: ESTree.Node, state: InspectionState): void {
  if (!state.seenViolations.has(node)) {
    state.seenViolations.add(node);
    state.violations.push(node);
  }
}

function inspectShape(
  shape: ESTree.ObjectExpression,
  state: InspectionState,
  locals: Locals | undefined,
  seen: Set<object>
): void {
  for (const element of shape.properties) {
    if (element.type === 'SpreadElement') {
      inspectShapeArgument(element.argument as Expression, state, locals, seen);
      continue;
    }
    if (element.type !== 'Property') {
      continue;
    }
    const name = propertyKeyName(element);
    const value = element.value;
    if (
      value.type === 'AssignmentPattern' ||
      value.type === 'ArrayPattern' ||
      value.type === 'ObjectPattern' ||
      value.type === 'RestElement'
    ) {
      continue;
    }
    const valueExpression = value as Expression;
    if (name !== null && isOrganizationKey(name)) {
      if (isUnnormalizedUuidSchema(valueExpression, state, locals, new Set())) {
        recordViolation(valueExpression, state);
      }
      continue;
    }
    inspectSchemaExpression(valueExpression, state, locals, seen);
  }
}

function inspectShapeArgument(
  expression: Expression,
  state: InspectionState,
  locals: Locals | undefined,
  seen: Set<object>
): void {
  const target = unwrap(expression);
  if (target.type === 'ObjectExpression') {
    inspectShape(target, state, locals, seen);
    return;
  }
  if (target.type === 'Identifier') {
    const local = lookupLocalBinding(state.sourceCode, target, locals);
    if (local !== null) {
      if (seen.has(target)) {
        return;
      }
      seen.add(target);
      inspectShapeArgument(local, state, locals, seen);
      seen.delete(target);
      return;
    }
    const variable = resolveVariable(state.sourceCode, target);
    if (variable === null || seen.has(variable)) {
      return;
    }
    seen.add(variable);
    for (const definition of variable.defs) {
      if (
        definition.type === 'Variable' &&
        definition.node.type === 'VariableDeclarator' &&
        definition.node.init !== null &&
        definition.node.init !== undefined
      ) {
        inspectShapeArgument(definition.node.init as Expression, state, locals, seen);
      }
    }
    seen.delete(variable);
    return;
  }
  if (target.type === 'MemberExpression') {
    if (memberPropertyName(target) === 'shape') {
      inspectSchemaExpression(target.object as Expression, state, locals, seen);
    }
    return;
  }
  inspectSchemaExpression(expression, state, locals, seen);
}

function inspectSchemaExpression(
  expression: Expression,
  state: InspectionState,
  locals: Locals | undefined,
  seen: Set<object>
): void {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (referencesCanonicalSchema(target)) {
      return;
    }
    const local = lookupLocalBinding(state.sourceCode, target, locals);
    if (local !== null) {
      if (seen.has(target)) {
        return;
      }
      seen.add(target);
      inspectSchemaExpression(local, state, locals, seen);
      seen.delete(target);
      return;
    }
    const variable = resolveVariable(state.sourceCode, target);
    if (variable === null || seen.has(variable)) {
      return;
    }
    seen.add(variable);
    const initializer = variableInitializer(variable);
    if (initializer !== null) {
      inspectSchemaExpression(initializer, state, locals, seen);
    }
    seen.delete(variable);
    return;
  }
  if (target.type === 'MemberExpression') {
    return;
  }
  if (target.type !== 'CallExpression') {
    return;
  }
  const callee = unwrap(target.callee);
  if (callee.type === 'Identifier') {
    const fn = resolveFunction(state.sourceCode, callee, locals, new Set());
    if (fn === null || seen.has(fn)) {
      return;
    }
    seen.add(fn);
    const callLocals = bindCallParameters(state.sourceCode, fn, target, locals);
    for (const returned of functionReturns(fn)) {
      inspectSchemaExpression(returned, state, callLocals, seen);
    }
    seen.delete(fn);
    return;
  }
  if (callee.type !== 'MemberExpression') {
    return;
  }
  const method = memberPropertyName(callee);
  if (method === null) {
    return;
  }
  const object = unwrap(callee.object as Expression);

  if (OBJECT_CONSTRUCTOR_METHODS.has(method) && isZodRoot(object)) {
    const shape = target.arguments[0];
    if (shape !== undefined && shape.type !== 'SpreadElement') {
      inspectShapeArgument(shape, state, locals, seen);
    }
    return;
  }

  if (method === 'intersection' && isZodRoot(object)) {
    for (const argument of target.arguments) {
      if (argument.type !== 'SpreadElement') {
        inspectSchemaExpression(argument, state, locals, seen);
      }
    }
    return;
  }

  if ((method === 'union' || method === 'discriminatedUnion') && isZodRoot(object)) {
    for (const argument of target.arguments) {
      if (argument.type === 'SpreadElement') {
        continue;
      }
      if (argument.type === 'ArrayExpression') {
        for (const element of argument.elements) {
          if (element !== null && element.type !== 'SpreadElement') {
            inspectSchemaExpression(element, state, locals, seen);
          }
        }
      } else {
        inspectSchemaExpression(argument, state, locals, seen);
      }
    }
    return;
  }

  if (method === 'array' && isZodRoot(object)) {
    const argument = target.arguments[0];
    if (argument !== undefined && argument.type !== 'SpreadElement') {
      inspectSchemaExpression(argument, state, locals, seen);
    }
    return;
  }

  if (method === 'extend' || method === 'safeExtend') {
    inspectSchemaExpression(callee.object as Expression, state, locals, seen);
    const shape = target.arguments[0];
    if (shape !== undefined && shape.type !== 'SpreadElement') {
      inspectShapeArgument(shape, state, locals, seen);
    }
    return;
  }

  if (method === 'and' || method === 'merge') {
    inspectSchemaExpression(callee.object as Expression, state, locals, seen);
    const argument = target.arguments[0];
    if (argument !== undefined && argument.type !== 'SpreadElement') {
      inspectShapeArgument(argument, state, locals, seen);
    }
    return;
  }

  if (!isZodRoot(object)) {
    inspectSchemaExpression(callee.object as Expression, state, locals, seen);
  }
}

function normalizeRepositoryPath(filename: string): string {
  const normalized = filename.replace(/\\/gu, '/');
  const marker = '/apps/web/src/routers/';
  const index = normalized.lastIndexOf(marker);
  if (index >= 0) {
    return normalized.slice(index + 1);
  }
  const relative = normalized.startsWith('apps/web/src/routers/')
    ? normalized
    : `apps/web/src/routers/${normalized}`;
  return relative;
}

function baselineLimit(filename: string): number {
  const normalized = filename.replace(/\\/gu, '/');
  if (!normalized.includes('apps/web/src/routers/')) {
    return 0;
  }
  return baseline[normalizeRepositoryPath(filename)] ?? 0;
}

/**
 * Require organization UUID input schemas in tRPC routers to canonicalize to
 * lowercase before values reach handlers. Pre-existing violations are ratcheted
 * per file through baseline.json: only occurrences beyond a file's recorded
 * count are reported.
 */
export const requireLowercaseOrganizationUuidRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow raw z.uuid() / z.string().uuid() organizationId schemas at tRPC input boundaries; canonicalize to lowercase with .toLowerCase(), .transform(), .overwrite(), .pipe(), or the shared OrganizationIdInputSchema helpers.',
    },
    messages: {
      unnormalizedOrganizationId:
        'Organization UUID inputs must be canonicalized to lowercase with .toLowerCase(), .transform(), .overwrite(), .pipe(), or a shared OrganizationIdInputSchema helper.',
    },
  },
  createOnce(context) {
    let state: InspectionState | null = null;
    return {
      Program() {
        state = {
          sourceCode: context.sourceCode,
          violations: [],
          seenViolations: new Set(),
        };
      },
      CallExpression(node) {
        if (state === null) {
          return;
        }
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'input') {
          return;
        }
        const argument = node.arguments[0];
        if (argument === undefined || argument.type === 'SpreadElement') {
          return;
        }
        inspectSchemaExpression(argument, state, undefined, new Set());
      },
      'Program:exit'() {
        if (state === null) {
          return;
        }
        const limit = baselineLimit(context.filename);
        for (let index = limit; index < state.violations.length; index += 1) {
          const violation = state.violations[index];
          if (violation !== undefined) {
            context.report({ node: violation, messageId: 'unnormalizedOrganizationId' });
          }
        }
        state = null;
      },
    };
  },
});
