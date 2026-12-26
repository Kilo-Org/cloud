import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type SignalState = 'bounded' | 'missing' | 'unbounded';
type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

const FETCH_HELPER_NAME = /^fetch[A-Z]/;
const INIT_PARAMETER_NAME = /^(?:init|options|requestInit)$/;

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
    'type' in value &&
    typeof (value as { type: unknown }).type === 'string'
  );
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

function variableIsReassigned(variable: Variable): boolean {
  return !variable.references.every(reference => reference.init || !reference.isWrite());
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

function variableHasInitLikeName(variable: Variable): boolean {
  const record = variable as unknown as {
    readonly name?: unknown;
    readonly identifiers?: unknown;
  };
  if (typeof record.name === 'string' && INIT_PARAMETER_NAME.test(record.name)) return true;
  if (!Array.isArray(record.identifiers)) return false;
  return record.identifiers.some(
    identifier =>
      isNode(identifier) &&
      identifier.type === 'Identifier' &&
      INIT_PARAMETER_NAME.test(identifier.name)
  );
}

function definitionFunctionNode(definition: unknown): FunctionNode | null {
  if (typeof definition !== 'object' || definition === null) return null;
  const record = definition as { readonly type?: unknown; readonly node?: unknown };
  if (record.type !== 'Parameter') return null;
  const node = record.node;
  if (!isNode(node)) return null;
  if (isFunctionNode(node)) return node;
  const parent = node.parent;
  if (parent != null && isFunctionNode(parent)) return parent;
  return null;
}

function parameterIsInitLike(parameter: unknown): boolean {
  if (!isNode(parameter)) return false;
  if (parameter.type === 'Identifier') return INIT_PARAMETER_NAME.test(parameter.name);
  if (parameter.type === 'AssignmentPattern') return parameterIsInitLike(parameter.left);
  return false;
}

function isForwardingInitParameter(variable: Variable): boolean {
  const isParameter = variable.defs.some(definition => {
    const record = definition as unknown as { readonly type?: unknown };
    return record.type === 'Parameter';
  });
  return isParameter && variableHasInitLikeName(variable);
}

function isWithTimeoutSignalCallback(fn: FunctionNode): boolean {
  const parent = fn.parent;
  if (parent == null || parent.type !== 'CallExpression') return false;
  if (parent.arguments[1] !== fn) return false;
  const callee = unwrap(parent.callee);
  if (callee.type === 'Identifier') return callee.name === 'withTimeoutSignal';
  if (callee.type === 'MemberExpression') {
    return memberPropertyName(callee) === 'withTimeoutSignal';
  }
  return false;
}

function isWithTimeoutSignalParameter(variable: Variable): boolean {
  return variable.defs.some(definition => {
    const fn = definitionFunctionNode(definition);
    return fn !== null && isWithTimeoutSignalCallback(fn);
  });
}

function localFunctionTakesInit(node: ESTree.Node): boolean {
  if (!isFunctionNode(node)) return false;
  return parameterIsInitLike(node.params[1]);
}

function localVariableIsFetchHelper(variable: Variable): boolean {
  return variable.defs.some(definition => {
    if (definition.type === 'FunctionName' && isNode(definition.node)) {
      return localFunctionTakesInit(definition.node);
    }
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      const init = definition.node.init;
      return (
        (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') &&
        parameterIsInitLike(init.params[1])
      );
    }
    return false;
  });
}

function isFetchHelperIdentifier(sourceCode: SourceCode, identifier: ESTree.IdentifierReference) {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null || variable.defs.length === 0) return true;
  if (variable.defs.every(definition => definition.type === 'ImportBinding')) return true;
  return localVariableIsFetchHelper(variable);
}

function isGlobalThisFetchCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'fetch') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === 'globalThis';
}

function isCheckedFetchCallee(sourceCode: SourceCode, callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'LogicalExpression') {
    if (target.operator === '??' || target.operator === '||') {
      return (
        isCheckedFetchCallee(sourceCode, target.left) ||
        isCheckedFetchCallee(sourceCode, target.right)
      );
    }
    return false;
  }
  if (target.type === 'ConditionalExpression') {
    return (
      isCheckedFetchCallee(sourceCode, target.consequent) ||
      isCheckedFetchCallee(sourceCode, target.alternate)
    );
  }
  if (target.type === 'Identifier') {
    if (target.name === 'fetch') {
      const variable = resolveVariable(sourceCode, target);
      return variable === null || variable.defs.length === 0;
    }
    if (FETCH_HELPER_NAME.test(target.name)) {
      return isFetchHelperIdentifier(sourceCode, target);
    }
    return false;
  }
  return isGlobalThisFetchCallee(target);
}

function isStaticallyNullish(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'UnaryExpression' && target.operator === 'void') return true;
  if (target.type === 'Literal') return target.value === null;
  if (target.type !== 'Identifier' || target.name !== 'undefined') return false;
  const variable = resolveVariable(sourceCode, target);
  return variable === null || variable.defs.length === 0;
}

function isStaticallyFalsy(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  if (isStaticallyNullish(sourceCode, expression)) return true;
  const target = unwrap(expression);
  if (target.type !== 'Literal') return false;
  return target.value === false || target.value === 0 || target.value === 0n || target.value === '';
}

function isDeadlineSignal(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type !== 'MemberExpression') return false;
      const object = unwrap(callee.object as ESTree.Expression);
      if (object.type !== 'Identifier' || object.name !== 'AbortSignal') return false;
      const property = memberPropertyName(callee);
      if (property === 'timeout') return true;
      if (property !== 'any') return false;
      const argument = target.arguments[0];
      if (argument === undefined || argument.type === 'SpreadElement') return false;
      const list = unwrap(argument);
      if (list.type !== 'ArrayExpression') return false;
      return list.elements.some(
        element =>
          element !== null &&
          element !== undefined &&
          element.type !== 'SpreadElement' &&
          isDeadlineSignal(sourceCode, element, new Set(seen))
      );
    }
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null) return false;
      if (isWithTimeoutSignalParameter(variable)) return true;
      if (variableIsReassigned(variable)) return false;
      if (seen.has(variable)) return false;
      const initializers = variableInitializers(variable);
      if (initializers.length === 0) return false;
      const next = new Set(seen);
      next.add(variable);
      return initializers.every(initializer => isDeadlineSignal(sourceCode, initializer, next));
    }
    case 'LogicalExpression': {
      const operator = target.operator;
      if (operator !== '??' && operator !== '||') return false;
      // A bounded deadline signal is always a non-nullish, truthy object, so
      // the left operand wins and the right operand is never evaluated. A
      // statically nullish/falsy left operand evaluates the right operand.
      // Otherwise the left operand could be a live unbounded signal.
      if (isDeadlineSignal(sourceCode, target.left, new Set(seen))) return true;
      const leftFallsThrough =
        operator === '??'
          ? isStaticallyNullish(sourceCode, target.left)
          : isStaticallyFalsy(sourceCode, target.left);
      return leftFallsThrough && isDeadlineSignal(sourceCode, target.right, new Set(seen));
    }
    case 'ConditionalExpression':
      return (
        isDeadlineSignal(sourceCode, target.consequent, new Set(seen)) &&
        isDeadlineSignal(sourceCode, target.alternate, new Set(seen))
      );
    default:
      return false;
  }
}

function combineStates(left: SignalState, right: SignalState): SignalState {
  if (left === 'bounded' && right === 'bounded') return 'bounded';
  if (left === 'unbounded' || right === 'unbounded') return 'unbounded';
  return 'missing';
}

function optionsState(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): SignalState {
  const target = unwrap(expression);
  switch (target.type) {
    case 'ObjectExpression':
      return objectState(sourceCode, target, seen);
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable === null) return 'missing';
      if (isForwardingInitParameter(variable)) return 'bounded';
      if (variableIsReassigned(variable)) return 'missing';
      if (seen.has(variable)) return 'missing';
      const initializers = variableInitializers(variable);
      if (initializers.length === 0) return 'missing';
      const next = new Set(seen);
      next.add(variable);
      let state: SignalState = 'bounded';
      for (const initializer of initializers) {
        const status = optionsState(sourceCode, initializer, next);
        if (status === 'unbounded') return 'unbounded';
        if (status === 'missing') state = 'missing';
      }
      return state;
    }
    case 'ConditionalExpression':
      return combineStates(
        optionsState(sourceCode, target.consequent, new Set(seen)),
        optionsState(sourceCode, target.alternate, new Set(seen))
      );
    case 'LogicalExpression': {
      const operator = target.operator;
      if (operator === '??' || operator === '||' || operator === '&&') {
        return combineStates(
          optionsState(sourceCode, target.left, new Set(seen)),
          optionsState(sourceCode, target.right, new Set(seen))
        );
      }
      return 'missing';
    }
    default:
      return 'missing';
  }
}

function spreadState(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): SignalState {
  const target = unwrap(expression);
  switch (target.type) {
    case 'ObjectExpression':
      return objectState(sourceCode, target, seen);
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target);
      if (variable !== null && isForwardingInitParameter(variable)) return 'bounded';
      // A spread can override an earlier signal property, so only an explicit
      // forwarding init parameter is known to preserve a bounded deadline.
      return 'unbounded';
    }
    case 'ConditionalExpression':
      return combineStates(
        spreadState(sourceCode, target.consequent, new Set(seen)),
        spreadState(sourceCode, target.alternate, new Set(seen))
      );
    case 'LogicalExpression': {
      const operator = target.operator;
      if (operator === '&&') {
        // The left operand only decides whether the right object is spread; a
        // falsy condition spreads nothing, so a bounded right object is only a
        // conditional override and cannot establish an unconditional deadline.
        return spreadState(sourceCode, target.right, new Set(seen)) === 'unbounded'
          ? 'unbounded'
          : 'missing';
      }
      if (operator === '??' || operator === '||') {
        return combineStates(
          spreadState(sourceCode, target.left, new Set(seen)),
          spreadState(sourceCode, target.right, new Set(seen))
        );
      }
      return 'unbounded';
    }
    default:
      return 'unbounded';
  }
}

function objectState(
  sourceCode: SourceCode,
  object: ESTree.ObjectExpression,
  seen: Set<Variable>
): SignalState {
  let state: SignalState = 'missing';
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      const status = spreadState(sourceCode, property.argument, new Set(seen));
      if (status === 'unbounded') state = 'unbounded';
      else if (status === 'bounded') state = 'bounded';
      continue;
    }
    if (property.type !== 'Property') continue;
    if (propertyKeyName(property) !== 'signal') continue;
    state = isDeadlineSignal(sourceCode, property.value as ESTree.Expression, new Set(seen))
      ? 'bounded'
      : 'unbounded';
  }
  return state;
}

function optionsHaveDeadline(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  return optionsState(sourceCode, expression, new Set()) === 'bounded';
}

/**
 * Require outbound fetch and fetch-helper calls to set an unconditional abort
 * deadline signal so a stalled upstream cannot hold a request open.
 */
export const requireAbortDeadlineRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require outbound fetch and fetch-helper calls to set an unconditional deadline signal, such as AbortSignal.timeout(...).',
    },
    messages: {
      requireAbortDeadline:
        'Add an unconditional deadline signal (for example signal: AbortSignal.timeout(...)) to this outbound fetch call so a stalled upstream cannot hold the request open.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isCheckedFetchCallee(context.sourceCode, node.callee)) return;
        const options = node.arguments[1];
        if (
          options !== undefined &&
          options.type !== 'SpreadElement' &&
          optionsHaveDeadline(context.sourceCode, options)
        ) {
          return;
        }
        context.report({ node, messageId: 'requireAbortDeadline' });
      },
    };
  },
});
