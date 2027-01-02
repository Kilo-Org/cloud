import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type SignalStatus = 'deadline' | 'other';
type OptionsStatus = 'deadline' | 'forward' | 'absent' | 'invalid';

const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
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

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function propertyKeyName(property: ESTree.Property): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    if (key.type === 'Identifier') return key.name;
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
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

function isBoundParameter(variable: Variable): boolean {
  return variable.defs.some(definition => (definition as { type: string }).type === 'Parameter');
}

function variableInitializers(variable: Variable): ESTree.Expression[] {
  const initializers: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      initializers.push(definition.node.init);
    }
  }
  return initializers;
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

function isAbortSignalObject(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  if (isGlobalIdentifier(sourceCode, expression, 'AbortSignal')) return true;
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'AbortSignal') return false;
  return isGlobalIdentifier(sourceCode, target.object as ESTree.Expression, 'globalThis');
}

function isAbortSignalMethodCall(
  sourceCode: SourceCode,
  call: ESTree.CallExpression,
  method: 'timeout' | 'any'
): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== method) return false;
  return isAbortSignalObject(sourceCode, callee.object as ESTree.Expression);
}

function arrayHasDeadline(
  sourceCode: SourceCode,
  expression: ESTree.Expression | ESTree.SpreadElement,
  seen: Set<Variable>
): boolean {
  if (expression.type === 'SpreadElement') {
    return false;
  }
  const target = unwrap(expression);
  if (target.type === 'ArrayExpression') {
    for (const element of target.elements) {
      if (element === null) continue;
      if (element.type === 'SpreadElement') {
        if (arrayHasDeadline(sourceCode, element.argument, new Set(seen))) return true;
        continue;
      }
      if (signalHasDeadline(sourceCode, element, new Set(seen)) === 'deadline') return true;
    }
    return false;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || isBoundParameter(variable) || seen.has(variable)) return false;
    const initializers = variableInitializers(variable);
    if (initializers.length === 0) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(variable);
    return initializers.some(initializer => arrayHasDeadline(sourceCode, initializer, nextSeen));
  }
  return false;
}

function signalHasDeadline(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): SignalStatus {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      if (target.name === 'undefined') return 'other';
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || isBoundParameter(variable) || seen.has(variable)) return 'other';
      const initializers = variableInitializers(variable);
      if (initializers.length === 0) return 'other';
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      const allHaveDeadline = initializers.every(
        initializer => signalHasDeadline(sourceCode, initializer, nextSeen) === 'deadline'
      );
      return allHaveDeadline ? 'deadline' : 'other';
    }
    case 'CallExpression': {
      if (isAbortSignalMethodCall(sourceCode, target, 'timeout')) return 'deadline';
      if (isAbortSignalMethodCall(sourceCode, target, 'any')) {
        const argument = target.arguments[0];
        if (argument === undefined) return 'other';
        return arrayHasDeadline(sourceCode, argument, seen) ? 'deadline' : 'other';
      }
      return 'other';
    }
    case 'LogicalExpression': {
      if (target.operator === '&&') return 'other';
      if (target.operator === '??' || target.operator === '||') {
        const leftHasDeadline =
          signalHasDeadline(sourceCode, target.left, new Set(seen)) === 'deadline';
        const rightHasDeadline =
          signalHasDeadline(sourceCode, target.right, new Set(seen)) === 'deadline';
        return leftHasDeadline || rightHasDeadline ? 'deadline' : 'other';
      }
      return 'other';
    }
    case 'ConditionalExpression': {
      const consequentHasDeadline =
        signalHasDeadline(sourceCode, target.consequent, new Set(seen)) === 'deadline';
      const alternateHasDeadline =
        signalHasDeadline(sourceCode, target.alternate, new Set(seen)) === 'deadline';
      return consequentHasDeadline && alternateHasDeadline ? 'deadline' : 'other';
    }
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last === undefined ? 'other' : signalHasDeadline(sourceCode, last, seen);
    }
    case 'AwaitExpression':
      return signalHasDeadline(sourceCode, target.argument, seen);
    case 'AssignmentExpression':
      return signalHasDeadline(sourceCode, target.right, seen);
    default:
      return 'other';
  }
}

function combineAlternatives(statuses: readonly OptionsStatus[]): OptionsStatus {
  if (statuses.some(status => status === 'invalid')) return 'invalid';
  if (statuses.every(status => status === 'deadline')) return 'deadline';
  if (statuses.every(status => status === 'forward')) return 'forward';
  if (statuses.every(status => status === 'deadline' || status === 'forward')) {
    return 'forward';
  }
  if (statuses.every(status => status === 'absent')) return 'absent';
  return 'invalid';
}

function analyzeObjectExpression(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<Variable>
): OptionsStatus {
  let status: OptionsStatus = 'absent';
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      const spread = analyzeOptionsExpression(sourceCode, property.argument, seen);
      if (spread === 'absent') continue;
      if (spread === 'deadline') {
        status = 'deadline';
        continue;
      }
      if (spread === 'forward') {
        if (status === 'deadline' || status === 'invalid') {
          status = 'invalid';
        } else {
          status = 'forward';
        }
        continue;
      }
      status = 'invalid';
      continue;
    }
    if (property.type !== 'Property') continue;
    if (propertyKeyName(property) !== 'signal') continue;
    if (property.kind !== 'init') {
      status = 'invalid';
      continue;
    }
    const value = property.value;
    if (
      value.type === 'AssignmentPattern' ||
      value.type === 'ArrayPattern' ||
      value.type === 'ObjectPattern' ||
      value.type === 'RestElement'
    ) {
      status = 'invalid';
      continue;
    }
    const hasDeadline = signalHasDeadline(sourceCode, value, new Set(seen)) === 'deadline';
    status = hasDeadline ? 'deadline' : 'invalid';
  }
  return status;
}

function analyzeOptionsExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): OptionsStatus {
  const target = unwrap(expression);
  switch (target.type) {
    case 'ObjectExpression':
      return analyzeObjectExpression(sourceCode, target, seen);
    case 'Identifier': {
      if (target.name === 'undefined') return 'invalid';
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null) return 'invalid';
      if (isBoundParameter(variable)) return 'forward';
      if (seen.has(variable)) return 'invalid';
      const initializers = variableInitializers(variable);
      if (initializers.length === 0) return 'invalid';
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      const statuses = initializers.map(initializer =>
        analyzeOptionsExpression(sourceCode, initializer, nextSeen)
      );
      return combineAlternatives(statuses);
    }
    case 'ConditionalExpression': {
      const consequent = analyzeOptionsExpression(sourceCode, target.consequent, new Set(seen));
      const alternate = analyzeOptionsExpression(sourceCode, target.alternate, new Set(seen));
      return combineAlternatives([consequent, alternate]);
    }
    case 'LogicalExpression': {
      if (target.operator === '&&') {
        const right = analyzeOptionsExpression(sourceCode, target.right, new Set(seen));
        return right === 'absent' ? 'absent' : 'invalid';
      }
      const left = analyzeOptionsExpression(sourceCode, target.left, new Set(seen));
      const right = analyzeOptionsExpression(sourceCode, target.right, new Set(seen));
      return combineAlternatives([left, right]);
    }
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last === undefined ? 'invalid' : analyzeOptionsExpression(sourceCode, last, seen);
    }
    case 'AwaitExpression':
      return analyzeOptionsExpression(sourceCode, target.argument, seen);
    case 'AssignmentExpression':
      return analyzeOptionsExpression(sourceCode, target.right, seen);
    default:
      return 'invalid';
  }
}

const INJECTED_FETCH_NAMES = new Set(['fetch', 'fetchImpl', 'fetchFn']);
const INBOUND_HANDLER_NAMES = new Set(['app', 'router', 'hono', 'worker', 'handler']);

function calleeIsInjectedFetch(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || !INJECTED_FETCH_NAMES.has(target.name)) return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  return variable !== null && isBoundParameter(variable);
}

function calleeIsFetch(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return (
        isGlobalIdentifier(sourceCode, target, 'fetch') || calleeIsInjectedFetch(sourceCode, target)
      );
    case 'MemberExpression': {
      if (memberPropertyName(target) !== 'fetch') return false;
      const object = unwrap(target.object as ESTree.Expression);
      if (isGlobalIdentifier(sourceCode, object, 'globalThis')) return true;
      if (object.type === 'Identifier' && INBOUND_HANDLER_NAMES.has(object.name)) {
        return false;
      }
      return true;
    }
    case 'LogicalExpression':
      return calleeIsFetch(sourceCode, target.left) || calleeIsFetch(sourceCode, target.right);
    case 'ConditionalExpression':
      return (
        calleeIsFetch(sourceCode, target.consequent) || calleeIsFetch(sourceCode, target.alternate)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && calleeIsFetch(sourceCode, last);
    }
    default:
      return false;
  }
}

function expandArraySpreadArguments(
  expression: ESTree.Expression,
  collected: (ESTree.Expression | null)[]
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'ArrayExpression') return false;
  for (const element of target.elements) {
    if (collected.length >= 2) return true;
    if (element === null) {
      collected.push(null);
      continue;
    }
    if (element.type === 'SpreadElement') {
      if (!expandArraySpreadArguments(element.argument, collected)) return false;
      continue;
    }
    collected.push(element);
  }
  return true;
}

function callMissingDeadline(
  sourceCode: SourceCode,
  arguments_: readonly (ESTree.Expression | ESTree.SpreadElement)[]
): boolean {
  const collected: (ESTree.Expression | null)[] = [];
  for (const argument of arguments_) {
    if (collected.length >= 2) break;
    if (argument.type === 'SpreadElement') {
      if (!expandArraySpreadArguments(argument.argument, collected)) return true;
      continue;
    }
    collected.push(argument);
  }
  const options = collected[1];
  if (options === undefined || options === null) return true;
  const status = analyzeOptionsExpression(sourceCode, options, new Set());
  return status !== 'deadline' && status !== 'forward';
}

/**
 * Require outbound fetch calls to carry an unconditional abort deadline signal
 * (`AbortSignal.timeout` directly, through a local alias, inside
 * `AbortSignal.any` with a timeout, or as a fallback for a caller signal).
 * Wrapper functions that forward a caller's `RequestInit` are accepted.
 */
export const requireAbortDeadlineRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require outbound fetch calls to pass an unconditional abort deadline signal so an unresponsive upstream cannot hang the request.',
    },
    messages: {
      requireAbortDeadline:
        'Add an unconditional abort deadline signal such as `signal: AbortSignal.timeout(timeoutMs)` to this fetch request so it cannot hang indefinitely.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!calleeIsFetch(context.sourceCode, node.callee)) return;
        const callee = unwrap(node.callee);
        if (
          callee.type === 'MemberExpression' &&
          memberPropertyName(callee) === 'fetch' &&
          !isGlobalIdentifier(
            context.sourceCode,
            callee.object as ESTree.Expression,
            'globalThis'
          ) &&
          node.arguments.length > 2
        ) {
          return;
        }
        if (!callMissingDeadline(context.sourceCode, node.arguments)) return;
        context.report({ node, messageId: 'requireAbortDeadline' });
      },
    };
  },
});
